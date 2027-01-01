//! MongoDB TLS 配置接线：自定义 CA PEM 与 mTLS 客户端证书/私钥。
//!
//! `mongodb 3.x` 的 `TlsOptions` 仅接受文件路径（`ca_file_path` / `cert_key_file_path`）。
//! 源码核实：`Client::with_options` → `Topology::new` → `ConnectionEstablisher::new` →
//! `TlsConfig::new` → `make_rustls_config` 在**构造期同步**读取 PEM 文件并构建
//! `rustls::ClientConfig`（后续重连复用内存配置，不再读盘）。因此这里使用 RAII 守卫
//! [`MongoTlsFiles`]：临时文件仅存活至 `Client::with_options` 返回即被删除（连同本次专属目录），
//! 不依赖进程退出/锁库清理；Unix 下目录 0700、文件 0600 由创建选项原子生效（无先写后 chmod 竞态）。
//!
//! 预校验与驱动真实后端（`rustls-pemfile` + rustls）一致：不限制客户端私钥算法
//! （ECDSA/RSA PKCS#8 均可），不会出现 Windows SChannel 只认 RSA 的误拒。

use std::fs::{self, OpenOptions};
use std::io::{BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use mongodb::options::{ClientOptions, Tls, TlsOptions};
use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};

use crate::tls_policy::TlsMaterial;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 持有 MongoDB TLS 临时文件；`Drop` 时删除全部文件并移除本次专属临时目录。
#[derive(Debug)]
pub(crate) struct MongoTlsFiles {
    dir: PathBuf,
    files: Vec<PathBuf>,
}

impl Drop for MongoTlsFiles {
    fn drop(&mut self) {
        for file in &self.files {
            let _ = fs::remove_file(file);
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

fn create_private_dir() -> OxiResult<PathBuf> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "oxihelm-mongo-tls-{}-{nanos:x}-{seq}",
        std::process::id()
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| OxiError::Execution(format!("创建 MongoDB TLS 临时目录失败: {e}")))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(&dir)
            .map_err(|e| OxiError::Execution(format!("创建 MongoDB TLS 临时目录失败: {e}")))?;
    }
    Ok(dir)
}

fn write_private_file(path: &Path, content: &[u8]) -> OxiResult<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| OxiError::Execution(format!("写入 MongoDB TLS 临时文件失败: {e}")))?;
    file.write_all(content)
        .map_err(|e| OxiError::Execution(format!("写入 MongoDB TLS 临时文件失败: {e}")))?;
    file.flush()
        .map_err(|e| OxiError::Execution(format!("写入 MongoDB TLS 临时文件失败: {e}")))?;
    Ok(())
}

fn parse_pem_certs(pem: &str, label: &str) -> OxiResult<Vec<Vec<u8>>> {
    let mut reader = BufReader::new(pem.as_bytes());
    let certs = rustls_pemfile::certs(&mut reader)
        .map_err(|e| OxiError::Execution(format!("解析 MongoDB {label}失败: {e}")))?;
    if certs.is_empty() {
        return Err(OxiError::Execution(format!(
            "解析 MongoDB {label}失败: 未找到有效的 PEM 证书块"
        )));
    }
    Ok(certs)
}

fn validate_ca_pem(ca_pem: &str) -> OxiResult<()> {
    parse_pem_certs(ca_pem, "自定义 CA 证书").map(|_| ())
}

fn validate_client_identity(cert_pem: &str, key_pem: &str) -> OxiResult<()> {
    parse_pem_certs(cert_pem, "客户端证书")?;
    let mut reader = BufReader::new(key_pem.as_bytes());
    loop {
        match rustls_pemfile::read_one(&mut reader) {
            Ok(Some(rustls_pemfile::Item::PKCS8Key(_)))
            | Ok(Some(rustls_pemfile::Item::RSAKey(_))) => return Ok(()),
            Ok(Some(_)) => continue,
            Ok(None) => {
                return Err(OxiError::Execution(
                    "解析 MongoDB 客户端私钥失败：未找到 PKCS#8 或 RSA PEM 私钥（需 PEM 格式）"
                        .into(),
                ))
            }
            Err(e) => {
                return Err(OxiError::Execution(format!(
                    "解析 MongoDB 客户端私钥失败: {e}"
                )))
            }
        }
    }
}

fn write_tls_files(
    ca_pem: Option<&str>,
    identity: Option<(&str, &str)>,
) -> OxiResult<(MongoTlsFiles, Option<PathBuf>, Option<PathBuf>)> {
    let dir = create_private_dir()?;
    let mut guard = MongoTlsFiles {
        dir: dir.clone(),
        files: Vec::new(),
    };
    let mut ca_path = None;
    let mut cert_key_path = None;
    if let Some(ca) = ca_pem {
        let path = dir.join("ca.pem");
        if let Err(e) = write_private_file(&path, ca.as_bytes()) {
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        guard.files.push(path.clone());
        ca_path = Some(path);
    }
    if let Some((cert, key)) = identity {
        let path = dir.join("client-key.pem");
        let combined = format!("{}\n{}\n", cert.trim_end(), key.trim_end());
        if let Err(e) = write_private_file(&path, combined.as_bytes()) {
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        guard.files.push(path.clone());
        cert_key_path = Some(path);
    }
    Ok((guard, ca_path, cert_key_path))
}

/// 依据连接配置设置 MongoDB `ClientOptions.tls`；返回的 RAII 守卫必须在
/// `mongodb::Client::with_options(opts)` 构造完成后再释放（正常路径下由调用方作用域自动 Drop）。
pub(crate) fn apply_mongo_tls(
    conn: &ConnectionSummary,
    opts: &mut ClientOptions,
    uri: &str,
) -> OxiResult<Option<MongoTlsFiles>> {
    let mode = conn.ssl_mode.unwrap_or(DbSslMode::Disabled);
    if mode == DbSslMode::Disabled {
        if !uri.starts_with("mongodb+srv://") {
            opts.tls = Some(Tls::Disabled);
        }
        return Ok(None);
    }
    let material = TlsMaterial::load(conn)?;
    let ca = material.ca;
    let identity = material.identity;
    if ca.is_none() && identity.is_none() {
        // 未配置自定义 PEM 时保持既有语义
        match mode {
            DbSslMode::Preferred => {}
            DbSslMode::Required => {
                opts.tls = Some(Tls::Enabled(
                    TlsOptions::builder()
                        .allow_invalid_certificates(Some(true))
                        .build(),
                ));
            }
            DbSslMode::VerifyCa => {
                opts.tls = Some(Tls::Enabled(TlsOptions::default()));
            }
            DbSslMode::Disabled => unreachable!("已在上面返回"),
        }
        return Ok(None);
    }
    if let Some(ca_pem) = ca {
        validate_ca_pem(ca_pem)?;
    }
    if let Some((cert_pem, key_pem)) = identity {
        validate_client_identity(cert_pem, key_pem)?;
    }
    let (guard, ca_path, cert_key_path) = write_tls_files(ca, identity)?;
    let mut tls_options = TlsOptions::default();
    tls_options.ca_file_path = ca_path;
    tls_options.cert_key_file_path = cert_key_path;
    // 配置了自定义 CA 时按 CA 严格校验（Required 也不再跳过校验）；仅 Required 且无 CA 时保持兼容
    if mode == DbSslMode::Required && ca.is_none() {
        tls_options.allow_invalid_certificates = Some(true);
    }
    opts.tls = Some(Tls::Enabled(tls_options));
    Ok(Some(guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn(mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "mongo-tls-test".into(),
            name: "mongo".into(),
            kind: ConnectionKind::Mongodb,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 27017,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(mode),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn ecdsa_pkcs8_identity_and_custom_ca_are_accepted_and_cleaned_up() {
        // rcgen 默认生成 ECDSA P-256 + PKCS#8 私钥：旧 native_tls/SChannel 预校验在 Windows 会误拒
        let ca = rcgen::generate_simple_self_signed(vec!["mongo.test".into()]).unwrap();
        let client = rcgen::generate_simple_self_signed(vec!["client.test".into()]).unwrap();
        let mut c = conn(DbSslMode::VerifyCa);
        c.ssl_ca_pem = Some(ca.cert.pem());
        c.ssl_cert_pem = Some(client.cert.pem());
        c.ssl_key_pem = Some(client.signing_key.serialize_pem());
        let mut opts = ClientOptions::default();
        let guard = apply_mongo_tls(&c, &mut opts, "mongodb://127.0.0.1:27017")
            .unwrap()
            .expect("自定义 PEM 应写入临时文件并返回守卫");
        let paths: Vec<PathBuf> = match opts.tls {
            Some(Tls::Enabled(ref tls)) => vec![
                tls.ca_file_path.clone().expect("应写入 CA 文件路径"),
                tls.cert_key_file_path
                    .clone()
                    .expect("应写入客户端证书/私钥文件路径"),
            ],
            _ => panic!("应启用 TLS"),
        };
        assert!(paths.iter().all(|p| p.is_file()));
        assert!(fs::read_to_string(&paths[1])
            .unwrap()
            .contains("PRIVATE KEY"));
        let dir = guard.dir.clone();
        assert!(dir.is_dir());
        drop(guard);
        assert!(paths.iter().all(|p| !p.exists()), "Drop 后临时文件必须删除");
        assert!(!dir.exists(), "Drop 后临时目录必须移除");
    }

    #[tokio::test]
    async fn client_with_options_reads_files_synchronously_before_guard_drop() {
        let ca = rcgen::generate_simple_self_signed(vec!["mongo.test".into()]).unwrap();
        let client_cert = rcgen::generate_simple_self_signed(vec!["client.test".into()]).unwrap();
        let mut c = conn(DbSslMode::VerifyCa);
        c.ssl_ca_pem = Some(ca.cert.pem());
        c.ssl_cert_pem = Some(client_cert.cert.pem());
        c.ssl_key_pem = Some(client_cert.signing_key.serialize_pem());
        let mut opts = ClientOptions::parse("mongodb://127.0.0.1:27017")
            .await
            .unwrap();
        let guard = apply_mongo_tls(&c, &mut opts, "mongodb://127.0.0.1:27017")
            .unwrap()
            .expect("应返回守卫");
        let dir = guard.dir.clone();
        // 构造期同步读取 PEM 文件并生成 rustls ClientConfig
        let built = mongodb::Client::with_options(opts);
        assert!(built.is_ok(), "构造期应成功读取临时 PEM: {:?}", built.err());
        drop(guard);
        assert!(!dir.exists(), "守卫释放后临时目录应被删除");
        drop(built);
    }

    #[test]
    fn invalid_pem_and_unpaired_identity_are_rejected_without_files() {
        let mut bad_ca = conn(DbSslMode::VerifyCa);
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let mut opts = ClientOptions::default();
        let err = apply_mongo_tls(&bad_ca, &mut opts, "mongodb://127.0.0.1").unwrap_err();
        assert!(err.to_string().contains("CA 证书"), "{err}");
        assert!(opts.tls.is_none());

        let mut half = conn(DbSslMode::Required);
        half.ssl_cert_pem = Some("CERT".into());
        let err = apply_mongo_tls(&half, &mut ClientOptions::default(), "mongodb://127.0.0.1")
            .unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");

        let mut bad_key = conn(DbSslMode::Required);
        bad_key.ssl_cert_pem = Some(
            rcgen::generate_simple_self_signed(vec!["x.test".into()])
                .unwrap()
                .cert
                .pem(),
        );
        bad_key.ssl_key_pem = Some("not-a-key".into());
        let err = apply_mongo_tls(
            &bad_key,
            &mut ClientOptions::default(),
            "mongodb://127.0.0.1",
        )
        .unwrap_err();
        assert!(err.to_string().contains("私钥"), "{err}");

        // Disabled 忽略 PEM 且保持明文语义
        let mut plain = conn(DbSslMode::Disabled);
        plain.ssl_ca_pem = Some("not-a-cert".into());
        let mut opts = ClientOptions::default();
        assert!(apply_mongo_tls(&plain, &mut opts, "mongodb://127.0.0.1")
            .unwrap()
            .is_none());
        assert!(matches!(opts.tls, Some(Tls::Disabled)));
    }
}
