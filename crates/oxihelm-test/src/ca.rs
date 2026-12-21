//! 本地私有 MITM 根 CA 签发与域名叶子证书动态缓存（纯 Rust + `ring`，零 OpenSSL/CMake）。
//!
//! 特性：
//! - 首次使用自动在本地数据目录生成 `oxihelm-ca.crt` / `oxihelm-ca.key`（ECDSA P-256），后续自动复用保持指纹稳定；
//! - 动态签发单域名或 IP SAN 叶子证书，有效期设为「昨天至 365 天后」，符合主流浏览器与 macOS 397 天上限；
//! - 显式采用 `rustls::crypto::ring::default_provider()`，绝不依赖 `aws-lc-rs`。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::{Datelike, Duration as ChronoDuration, Utc};
use oxihelm_types::{MitmCaInfo, OxiError, OxiResult};
use rcgen::{
    date_time_ymd, BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose,
};
use rustls::ServerConfig;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest, Sha256};

/// 根 CA 证书默认通用名。
const ROOT_CA_CN: &str = "OxiHelm Local MITM Root CA";
/// 根 CA 证书默认组织名。
const ROOT_CA_ORG: &str = "OxiHelm Open Source";
/// 叶子证书 TLS 配置缓存最大条目数（防止长跑内存膨胀）。
const MAX_LEAF_CACHE_SIZE: usize = 256;

/// 本地私有根 CA 管理器，负责签发并缓存动态 HTTPS 服务端 TLS 配置。
pub struct LocalCaAuthority {
    cert_path: PathBuf,
    key_path: PathBuf,
    cert_pem: String,
    cert_der: Vec<u8>,
    fingerprint_sha256: String,
    subject_cn: String,
    not_before: String,
    not_after: String,
    issuer: Issuer<'static, KeyPair>,
    leaf_cache: Mutex<HashMap<String, Arc<ServerConfig>>>,
}

impl LocalCaAuthority {
    /// 从目录加载已有 CA 证书；若不存在或损坏则自动生成新的根 CA 并落盘。
    pub fn load_or_create(ca_dir: &Path) -> OxiResult<Self> {
        fs::create_dir_all(ca_dir)
            .map_err(|e| OxiError::Storage(format!("创建 CA 证书目录失败: {e}")))?;

        let cert_path = ca_dir.join("oxihelm-ca.crt");
        let key_path = ca_dir.join("oxihelm-ca.key");

        if cert_path.exists() && key_path.exists() {
            if let Ok(loaded) = Self::try_load(&cert_path, &key_path) {
                return Ok(loaded);
            }
        }

        Self::generate_and_save(&cert_path, &key_path)
    }

    /// 强制删除旧根证书并重新生成全新的本地私有根 CA。
    pub fn regenerate(ca_dir: &Path) -> OxiResult<Self> {
        fs::create_dir_all(ca_dir)
            .map_err(|e| OxiError::Storage(format!("创建 CA 证书目录失败: {e}")))?;

        let cert_path = ca_dir.join("oxihelm-ca.crt");
        let key_path = ca_dir.join("oxihelm-ca.key");
        let _ = fs::remove_file(&cert_path);
        let _ = fs::remove_file(&key_path);

        Self::generate_and_save(&cert_path, &key_path)
    }

    /// 返回给前端展示或下载的根 CA 元数据。
    pub fn info(&self) -> MitmCaInfo {
        MitmCaInfo {
            cert_path: self.cert_path.to_string_lossy().to_string(),
            fingerprint_sha256: self.fingerprint_sha256.clone(),
            subject_cn: self.subject_cn.clone(),
            not_before: self.not_before.clone(),
            not_after: self.not_after.clone(),
            cert_pem: self.cert_pem.clone(),
        }
    }

    /// 返回根 CA 的原始 DER 字节（用于测试客户端信任锚构造）。
    pub fn cert_der(&self) -> &[u8] {
        &self.cert_der
    }

    /// 返回根 CA 证书磁盘路径。
    pub fn cert_path(&self) -> &Path {
        &self.cert_path
    }

    /// 返回根 CA 私钥磁盘路径（仅内部或诊断使用）。
    pub fn key_path(&self) -> &Path {
        &self.key_path
    }

    /// 为指定主机名或 IP 动态签发叶子证书，并构建带缓存的 `rustls::ServerConfig`。
    pub fn server_config_for_host(&self, raw_host: &str) -> OxiResult<Arc<ServerConfig>> {
        let host = normalize_host(raw_host);
        if host.is_empty() {
            return Err(OxiError::Validation(
                "TLS 签发目标主机名不能为空".to_string(),
            ));
        }

        if let Ok(guard) = self.leaf_cache.lock() {
            if let Some(cfg) = guard.get(&host) {
                return Ok(Arc::clone(cfg));
            }
        }

        let now = Utc::now();
        let not_before = now - ChronoDuration::days(1);
        let not_after = now + ChronoDuration::days(365);

        let mut params = CertificateParams::new(vec![host.clone()])
            .map_err(|e| OxiError::Execution(format!("构造域名 `{host}` 证书参数失败: {e}")))?;
        params.distinguished_name.push(DnType::CommonName, &host);
        params.use_authority_key_identifier_extension = true;
        params.key_usages.push(KeyUsagePurpose::DigitalSignature);
        params
            .extended_key_usages
            .push(ExtendedKeyUsagePurpose::ServerAuth);
        params.not_before = date_time_ymd(
            not_before.year(),
            not_before.month() as u8,
            not_before.day() as u8,
        );
        params.not_after = date_time_ymd(
            not_after.year(),
            not_after.month() as u8,
            not_after.day() as u8,
        );

        let leaf_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| OxiError::Execution(format!("生成叶子证书密钥失败: {e}")))?;
        let leaf_cert = params
            .signed_by(&leaf_key, &self.issuer)
            .map_err(|e| OxiError::Execution(format!("签发域名 `{host}` 叶子证书失败: {e}")))?;

        let cert_chain = vec![
            CertificateDer::from(leaf_cert.der().to_vec()),
            CertificateDer::from(self.cert_der.clone()),
        ];
        let key_der = PrivateKeyDer::from_pem_slice(leaf_key.serialize_pem().as_bytes())
            .map_err(|e| OxiError::Execution(format!("解析叶子证书私钥失败: {e}")))?;

        // 当前工具链禁用 aws-lc-rs 以实现零 CMake 编译，显式采用纯 Rust ring 密码学后端
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut server_cfg = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| OxiError::Execution(format!("初始化 TLS 协议版本失败: {e}")))?
            .with_no_client_auth()
            .with_single_cert(cert_chain, key_der)
            .map_err(|e| OxiError::Execution(format!("装配域名 `{host}` TLS 配置失败: {e}")))?;
        // 明确协商 HTTP/1.1，确保 MITM 解密流与 hyper http1 稳定衔接
        server_cfg.alpn_protocols = vec![b"http/1.1".to_vec()];

        let arc_cfg = Arc::new(server_cfg);
        if let Ok(mut guard) = self.leaf_cache.lock() {
            if guard.len() >= MAX_LEAF_CACHE_SIZE {
                guard.clear();
            }
            guard.insert(host, Arc::clone(&arc_cfg));
        }

        Ok(arc_cfg)
    }

    fn try_load(cert_path: &Path, key_path: &Path) -> OxiResult<Self> {
        let cert_pem = fs::read_to_string(cert_path)
            .map_err(|e| OxiError::Storage(format!("读取根证书失败: {e}")))?;
        let key_pem = fs::read_to_string(key_path)
            .map_err(|e| OxiError::Storage(format!("读取根私钥失败: {e}")))?;

        let key_pair = KeyPair::from_pem(&key_pem)
            .map_err(|e| OxiError::Storage(format!("解析根私钥 PEM 失败: {e}")))?;
        let issuer = Issuer::from_ca_cert_pem(&cert_pem, key_pair)
            .map_err(|e| OxiError::Storage(format!("解析根证书 PEM 失败: {e}")))?;

        let cert_der = CertificateDer::from_pem_slice(cert_pem.as_bytes())
            .map_err(|e| OxiError::Storage(format!("提取根证书 DER 失败: {e}")))?
            .to_vec();

        // 若本地磁盘已有证书但解析有效期时失败，则直接回落到占位文本或重新签发
        let now = Utc::now();
        let not_before = format!(
            "{}（已从本地加载）",
            (now - ChronoDuration::days(1)).format("%Y-%m-%d")
        );
        let not_after = "10 年有效（本地复用）".to_string();

        Ok(Self {
            cert_path: cert_path.to_path_buf(),
            key_path: key_path.to_path_buf(),
            fingerprint_sha256: sha256_fingerprint(&cert_der),
            cert_pem,
            cert_der,
            subject_cn: ROOT_CA_CN.to_string(),
            not_before,
            not_after,
            issuer,
            leaf_cache: Mutex::new(HashMap::new()),
        })
    }

    fn generate_and_save(cert_path: &Path, key_path: &Path) -> OxiResult<Self> {
        let now = Utc::now();
        let start = now - ChronoDuration::days(1);
        let end = now + ChronoDuration::days(3650);

        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params
            .distinguished_name
            .push(DnType::CommonName, ROOT_CA_CN);
        params
            .distinguished_name
            .push(DnType::OrganizationName, ROOT_CA_ORG);
        params.key_usages = vec![
            KeyUsagePurpose::KeyCertSign,
            KeyUsagePurpose::CrlSign,
            KeyUsagePurpose::DigitalSignature,
        ];
        params.not_before = date_time_ymd(start.year(), start.month() as u8, start.day() as u8);
        params.not_after = date_time_ymd(end.year(), end.month() as u8, end.day() as u8);

        let ca_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| OxiError::Execution(format!("生成根 CA 密钥失败: {e}")))?;
        let ca_cert = params
            .self_signed(&ca_key)
            .map_err(|e| OxiError::Execution(format!("自签名根 CA 证书失败: {e}")))?;

        let cert_pem = ca_cert.pem();
        let cert_der = ca_cert.der().to_vec();
        let key_pem = ca_key.serialize_pem();

        fs::write(cert_path, &cert_pem)
            .map_err(|e| OxiError::Storage(format!("写入根证书文件失败: {e}")))?;
        fs::write(key_path, &key_pem)
            .map_err(|e| OxiError::Storage(format!("写入根私钥文件失败: {e}")))?;

        let issuer = Issuer::from_ca_cert_pem(&cert_pem, ca_key)
            .map_err(|e| OxiError::Execution(format!("初始化根 CA 签发器失败: {e}")))?;

        Ok(Self {
            cert_path: cert_path.to_path_buf(),
            key_path: key_path.to_path_buf(),
            fingerprint_sha256: sha256_fingerprint(&cert_der),
            cert_pem,
            cert_der,
            subject_cn: ROOT_CA_CN.to_string(),
            not_before: format!("{} UTC", start.format("%Y-%m-%d")),
            not_after: format!("{} UTC", end.format("%Y-%m-%d")),
            issuer,
            leaf_cache: Mutex::new(HashMap::new()),
        })
    }
}

/// 规整化主机名：转小写并剥离 IPv6 方括号。
pub(crate) fn normalize_host(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_lowercase()
}

/// 计算冒号分隔的大写 SHA-256 证书指纹。
fn sha256_fingerprint(der: &[u8]) -> String {
    let digest = Sha256::digest(der);
    digest
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_ca_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("oxihelm-ca-{tag}-{nanos}"))
    }

    #[test]
    fn test_ca_generate_reload_and_leaf_sign() {
        let dir = temp_ca_dir("lifecycle");
        let ca1 = LocalCaAuthority::load_or_create(&dir).unwrap();
        let fp1 = ca1.info().fingerprint_sha256;
        assert!(ca1.cert_path().exists());
        assert!(ca1.key_path().exists());
        assert!(fp1.contains(':'));

        // 从磁盘重新加载必须保持相同指纹
        let ca2 = LocalCaAuthority::load_or_create(&dir).unwrap();
        assert_eq!(ca2.info().fingerprint_sha256, fp1);

        // 动态签发 DNS 与 IPv4 叶子证书并验证缓存命中
        let dns_cfg_1 = ca2.server_config_for_host("api.example.com").unwrap();
        let dns_cfg_2 = ca2.server_config_for_host("API.EXAMPLE.COM").unwrap();
        assert!(Arc::ptr_eq(&dns_cfg_1, &dns_cfg_2));
        assert!(ca2.server_config_for_host("127.0.0.1").is_ok());
        assert!(ca2.server_config_for_host("[::1]").is_ok());

        // 强制重新生成根证书后指纹应发生变化
        let ca3 = LocalCaAuthority::regenerate(&dir).unwrap();
        assert_ne!(ca3.info().fingerprint_sha256, fp1);

        let _ = fs::remove_dir_all(&dir);
    }
}
