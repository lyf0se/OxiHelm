//! Oracle TCPS 配置构建与 TLS 模式对齐：自定义 CA PEM、mTLS 客户端证书/私钥（内存解析，不落盘）。
//!
//! 语义与其他引擎对齐：
//! - `Disabled`：始终明文并忽略 PEM；
//! - `Preferred`：显式配置自定义 CA 或 mTLS PEM 时启用 TLS（按 CA / 系统根证书校验），否则保持既有明文行为；
//! - `Required`：启用 TLS；未配置自定义 CA 时允许自签证书（`verify_server=false`），配置 CA 时按 CA 校验；
//! - `VerifyCa`：启用 TLS 并始终校验（自定义 CA 或系统根证书）。

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};

use crate::tls_pem;

/// 依据连接配置与 SSL 模式构造 Oracle TCPS 配置；返回 `None` 表示保持明文连接。
pub(crate) fn build_oracle_tls_config(
    conn_info: &ConnectionSummary,
) -> OxiResult<Option<oracle_rs::TlsConfig>> {
    let mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    if mode == DbSslMode::Disabled {
        return Ok(None);
    }
    let ca = tls_pem::ca_pem(conn_info);
    let identity = tls_pem::client_identity_pems(conn_info)?;
    // Preferred 仅在显式配置自定义 PEM 时启用 TLS，否则保持既有明文行为（不得静默忽略已填 PEM）
    if mode == DbSslMode::Preferred && ca.is_none() && identity.is_none() {
        return Ok(None);
    }
    let mut tls = oracle_rs::TlsConfig::new();
    if let Some(ca_pem) = ca {
        tls = tls.with_ca_cert_pem(ca_pem.as_bytes().to_vec());
    } else if mode == DbSslMode::Required {
        // 未配置自定义 CA 的 Required：对齐 PG/Redis/SQL Server 语义，允许自签 TCPS 证书
        tls = tls.danger_accept_invalid_certs();
    }
    if let Some((cert_pem, key_pem)) = identity {
        tls = tls.with_client_cert_pem(cert_pem.as_bytes().to_vec(), key_pem.as_bytes().to_vec());
    }
    // 立即构建一次 rustls 配置，保证非法 PEM/私钥在连接前即报错
    tls.build_client_config().map_err(|e| {
        OxiError::Execution(format!(
            "解析 Oracle 自定义 TLS 证书/私钥失败（需 PEM 格式，客户端私钥需 PKCS#8）: {e}"
        ))
    })?;
    Ok(Some(tls))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn(mode: Option<DbSslMode>) -> ConnectionSummary {
        ConnectionSummary {
            id: "ora-tls".into(),
            name: "oracle".into(),
            kind: ConnectionKind::Oracle,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 1521,
            username: Some("scott".into()),
            database: Some("ORCL".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: mode,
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
    fn tls_mode_matrix_aligns_with_other_engines() {
        let cert = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let key = include_str!("tests/fixtures/test-client-key.pem.txt");

        // 默认 Preferred 且无自定义 PEM：保持明文（None）
        assert!(build_oracle_tls_config(&conn(None)).unwrap().is_none());
        // Preferred + 自定义 CA / mTLS：启用 TLS 且校验
        let mut pref_ca = conn(Some(DbSslMode::Preferred));
        pref_ca.ssl_ca_pem = Some(cert.to_owned());
        let cfg = build_oracle_tls_config(&pref_ca)
            .unwrap()
            .expect("Preferred + CA 应启用 TLS");
        assert!(cfg.verify_server && cfg.ca_cert_pem.is_some());

        let mut pref_mtls = conn(Some(DbSslMode::Preferred));
        pref_mtls.ssl_cert_pem = Some(cert.to_owned());
        pref_mtls.ssl_key_pem = Some(key.to_owned());
        let cfg = build_oracle_tls_config(&pref_mtls)
            .unwrap()
            .expect("Preferred + mTLS 应启用 TLS");
        assert!(cfg.verify_server && cfg.client_cert_pem.is_some());

        // Required 无自定义 CA：放行自签（verify_server=false）
        let required = build_oracle_tls_config(&conn(Some(DbSslMode::Required)))
            .unwrap()
            .expect("Required 应启用 TLS");
        assert!(!required.verify_server);
        // Required + 自定义 CA：按 CA 校验
        let mut req_ca = conn(Some(DbSslMode::Required));
        req_ca.ssl_ca_pem = Some(cert.to_owned());
        let cfg = build_oracle_tls_config(&req_ca).unwrap().unwrap();
        assert!(cfg.verify_server && cfg.ca_cert_pem.is_some());
        // VerifyCa 无 CA：校验系统根证书
        let verify = build_oracle_tls_config(&conn(Some(DbSslMode::VerifyCa)))
            .unwrap()
            .expect("VerifyCa 应启用 TLS");
        assert!(verify.verify_server);
        // Disabled 忽略 PEM，保持明文
        let mut disabled = conn(Some(DbSslMode::Disabled));
        disabled.ssl_ca_pem = Some(cert.to_owned());
        assert!(build_oracle_tls_config(&disabled).unwrap().is_none());
    }

    #[test]
    fn custom_ca_and_mtls_pem_are_parsed_in_memory() {
        let cert = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let key = include_str!("tests/fixtures/test-client-key.pem.txt");
        let mut with_mtls = conn(Some(DbSslMode::VerifyCa));
        with_mtls.ssl_ca_pem = Some(cert.to_owned());
        with_mtls.ssl_cert_pem = Some(cert.to_owned());
        with_mtls.ssl_key_pem = Some(key.to_owned());
        let cfg = build_oracle_tls_config(&with_mtls).unwrap().unwrap();
        assert!(cfg.ca_cert_pem.is_some() && cfg.client_cert_pem.is_some());

        let mut bad_ca = conn(Some(DbSslMode::VerifyCa));
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let err = build_oracle_tls_config(&bad_ca).unwrap_err();
        assert!(err.to_string().contains("TLS 证书"), "{err}");

        let mut bad_key = conn(Some(DbSslMode::Required));
        bad_key.ssl_cert_pem = Some(cert.to_owned());
        bad_key.ssl_key_pem = Some("not-a-key".into());
        let err = build_oracle_tls_config(&bad_key).unwrap_err();
        assert!(err.to_string().contains("PKCS#8"), "{err}");

        let mut half = conn(Some(DbSslMode::Required));
        half.ssl_cert_pem = Some(cert.to_owned());
        let err = build_oracle_tls_config(&half).unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");
    }
}
