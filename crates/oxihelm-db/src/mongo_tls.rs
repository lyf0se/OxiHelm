//! MongoDB TLS 配置接线：自定义 CA PEM 与 mTLS 客户端证书/私钥。
//!
//! `mongodb 3.x` 的 `TlsOptions` 仅接受文件路径（`ca_file_path` / `cert_key_file_path`），
//! 因此把连接级 PEM 写入进程私有临时目录（Unix 0600 权限、Windows 用户级临时目录），
//! 并按连接 ID 登记以便连接失效/锁定保险库时立即清理；连接指纹变化重写时先删旧文件。
//! 禁止把证书/私钥内容写入任何日志或错误消息。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mongodb::options::{ClientOptions, Tls, TlsOptions};
use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};

use crate::tls_pem;

static TLS_FILES: OnceLock<Mutex<HashMap<String, Vec<PathBuf>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Vec<PathBuf>>> {
    TLS_FILES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn temp_dir() -> PathBuf {
    std::env::temp_dir().join(format!("oxihelm-tls-{}", std::process::id()))
}

fn ensure_private_dir() -> OxiResult<PathBuf> {
    let dir = temp_dir();
    fs::create_dir_all(&dir)
        .map_err(|e| OxiError::Execution(format!("创建 MongoDB TLS 临时目录失败: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

fn write_private_file(path: &Path, content: &[u8]) -> OxiResult<()> {
    fs::write(path, content)
        .map_err(|e| OxiError::Execution(format!("写入 MongoDB TLS 临时文件失败: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn remove_files(paths: &[PathBuf]) {
    for p in paths {
        let _ = fs::remove_file(p);
    }
}

/// 清理指定连接的 TLS 临时文件（编辑/删除连接、连接失效时调用）。
pub(crate) fn cleanup_mongo_tls(conn_id: &str) {
    let removed = registry().lock().ok().and_then(|mut m| m.remove(conn_id));
    if let Some(paths) = removed {
        remove_files(&paths);
    }
}

/// 清空全部 MongoDB TLS 临时文件（锁定保险库、退出应用、detach 后调用）。
pub(crate) fn cleanup_all_mongo_tls() {
    let drained: Vec<PathBuf> = registry()
        .lock()
        .ok()
        .map(|mut m| m.drain().flat_map(|(_, v)| v).collect())
        .unwrap_or_default();
    remove_files(&drained);
}

fn validate_ca_pem(ca_pem: &str) -> OxiResult<()> {
    let blocks = tls_pem::split_pem_certificate_blocks(ca_pem);
    if blocks.is_empty() {
        return Err(OxiError::Execution(
            "解析 MongoDB 自定义 CA 证书失败: 未找到有效的 PEM 证书块".into(),
        ));
    }
    for block in blocks {
        native_tls::Certificate::from_pem(block.as_bytes())
            .map_err(|e| OxiError::Execution(format!("解析 MongoDB 自定义 CA 证书失败: {e}")))?;
    }
    Ok(())
}

fn validate_client_identity(cert_pem: &str, key_pem: &str) -> OxiResult<()> {
    native_tls::Identity::from_pkcs8(cert_pem.as_bytes(), key_pem.as_bytes()).map_err(|e| {
        OxiError::Execution(format!(
            "解析 MongoDB 客户端 PKCS#8 证书/私钥失败（需 PEM 格式）: {e}"
        ))
    })?;
    Ok(())
}

/// 将连接级 PEM 写入临时文件并登记清理；同一连接重写时先删除旧文件。
fn write_tls_files(
    conn_id: &str,
    ca_pem: Option<&str>,
    identity: Option<(&str, &str)>,
) -> OxiResult<(Option<PathBuf>, Option<PathBuf>)> {
    cleanup_mongo_tls(conn_id);
    let dir = ensure_private_dir()?;
    let token = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut written: Vec<PathBuf> = Vec::new();
    let mut ca_path = None;
    let mut cert_key_path = None;
    if let Some(ca) = ca_pem {
        let path = dir.join(format!("mongo-ca-{}-{token}.pem", safe_id(conn_id)));
        if let Err(e) = write_private_file(&path, ca.as_bytes()) {
            remove_files(&written);
            return Err(e);
        }
        written.push(path.clone());
        ca_path = Some(path);
    }
    if let Some((cert, key)) = identity {
        let path = dir.join(format!("mongo-client-{}-{token}.pem", safe_id(conn_id)));
        let combined = format!("{}\n{}\n", cert.trim_end(), key.trim_end());
        if let Err(e) = write_private_file(&path, combined.as_bytes()) {
            remove_files(&written);
            return Err(e);
        }
        written.push(path.clone());
        cert_key_path = Some(path);
    }
    if let Ok(mut reg) = registry().lock() {
        reg.insert(conn_id.to_string(), written);
    }
    Ok((ca_path, cert_key_path))
}

/// 文件名仅保留安全字符，避免连接 ID 中的路径分隔符影响临时文件路径。
fn safe_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    if cleaned.is_empty() {
        "conn".into()
    } else {
        cleaned
    }
}

/// 依据连接配置设置 MongoDB `ClientOptions.tls`（自定义 CA/mTLS 文件路径 + 校验策略）。
pub(crate) fn apply_mongo_tls(
    conn: &ConnectionSummary,
    opts: &mut ClientOptions,
    uri: &str,
) -> OxiResult<()> {
    let mode = conn.ssl_mode.unwrap_or(DbSslMode::Disabled);
    if mode == DbSslMode::Disabled {
        if !uri.starts_with("mongodb+srv://") {
            opts.tls = Some(Tls::Disabled);
        }
        cleanup_mongo_tls(&conn.id);
        return Ok(());
    }
    let ca = tls_pem::ca_pem(conn);
    let identity = tls_pem::client_identity_pems(conn)?;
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
        return Ok(());
    }
    if let Some(ca_pem) = ca {
        validate_ca_pem(ca_pem)?;
    }
    if let Some((cert_pem, key_pem)) = identity {
        validate_client_identity(cert_pem, key_pem)?;
    }
    let (ca_path, cert_key_path) = write_tls_files(&conn.id, ca, identity)?;
    let mut tls_options = TlsOptions::default();
    tls_options.ca_file_path = ca_path;
    tls_options.cert_key_file_path = cert_key_path;
    // 配置了自定义 CA 时按 CA 严格校验（Required 也不再跳过校验）；仅 Required 且无 CA 时保持兼容
    if mode == DbSslMode::Required && ca.is_none() {
        tls_options.allow_invalid_certificates = Some(true);
    }
    opts.tls = Some(Tls::Enabled(tls_options));
    Ok(())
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
    fn custom_ca_and_mtls_write_private_files_and_cleanup() {
        let client_cert = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let client_key = include_str!("tests/fixtures/test-client-key.pem.txt");
        cleanup_mongo_tls("mongo-tls-test");
        let mut c = conn(DbSslMode::VerifyCa);
        c.ssl_ca_pem = Some(client_cert.to_string());
        c.ssl_cert_pem = Some(client_cert.to_string());
        c.ssl_key_pem = Some(client_key.to_string());
        let mut opts = ClientOptions::default();
        apply_mongo_tls(&c, &mut opts, "mongodb://127.0.0.1:27017").unwrap();
        match opts.tls {
            Some(Tls::Enabled(ref tls)) => {
                let ca = tls.ca_file_path.clone().expect("应写入 CA 文件路径");
                let ck = tls
                    .cert_key_file_path
                    .clone()
                    .expect("应写入客户端证书/私钥文件路径");
                assert!(ca.is_file() && ck.is_file());
                assert!(fs::read_to_string(&ck).unwrap().contains("PRIVATE KEY"));
            }
            _ => panic!("应启用 TLS"),
        }
        let recorded = registry()
            .lock()
            .unwrap()
            .get("mongo-tls-test")
            .cloned()
            .unwrap();
        assert_eq!(recorded.len(), 2);
        cleanup_mongo_tls("mongo-tls-test");
        for p in recorded {
            assert!(!p.exists(), "清理后临时文件应被删除: {}", p.display());
        }
    }

    #[test]
    fn invalid_pem_and_unpaired_identity_are_rejected_without_files() {
        let mut bad_ca = conn(DbSslMode::VerifyCa);
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let mut opts = ClientOptions::default();
        let err = apply_mongo_tls(&bad_ca, &mut opts, "mongodb://127.0.0.1").unwrap_err();
        assert!(err.to_string().contains("CA 证书"), "{err}");
        assert!(registry().lock().unwrap().get("mongo-tls-test").is_none());

        let mut half = conn(DbSslMode::Required);
        half.ssl_cert_pem = Some("CERT".into());
        let err = apply_mongo_tls(&half, &mut ClientOptions::default(), "mongodb://127.0.0.1")
            .unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");

        // Disabled 忽略 PEM 且保持明文语义
        let mut plain = conn(DbSslMode::Disabled);
        plain.ssl_ca_pem = Some("not-a-cert".into());
        let mut opts = ClientOptions::default();
        apply_mongo_tls(&plain, &mut opts, "mongodb://127.0.0.1").unwrap();
        assert!(matches!(opts.tls, Some(Tls::Disabled)));
    }
}
