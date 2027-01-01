//! Oracle TCPS 配置构建：自定义 CA PEM 与 mTLS 客户端证书/私钥（内存解析，不落盘）。

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};

use crate::tls_pem;

/// 构造 Oracle TCPS 配置；非法 PEM/私钥在连接前即报错。
pub(crate) fn build_oracle_tls_config(
    conn_info: &ConnectionSummary,
) -> OxiResult<oracle_rs::TlsConfig> {
    let mut tls = oracle_rs::TlsConfig::new();
    if let Some(ca_pem) = tls_pem::ca_pem(conn_info) {
        tls = tls.with_ca_cert_pem(ca_pem.as_bytes().to_vec());
    }
    if let Some((cert_pem, key_pem)) = tls_pem::client_identity_pems(conn_info)? {
        tls = tls.with_client_cert_pem(cert_pem.as_bytes().to_vec(), key_pem.as_bytes().to_vec());
    }
    // 立即构建一次 rustls 配置，保证非法 PEM/私钥在连接前即报错
    tls.build_client_config().map_err(|e| {
        OxiError::Execution(format!(
            "解析 Oracle 自定义 TLS 证书/私钥失败（需 PEM 格式，客户端私钥需 PKCS#8）: {e}"
        ))
    })?;
    Ok(tls)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn() -> ConnectionSummary {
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
            ssl_mode: None,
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
    fn custom_ca_and_mtls_pem_are_parsed_in_memory() {
        let cert = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let key = include_str!("tests/fixtures/test-client-key.pem.txt");
        // 无自定义 PEM：使用系统/内置根证书
        assert!(build_oracle_tls_config(&conn()).is_ok());

        let mut with_ca = conn();
        with_ca.ssl_ca_pem = Some(cert.to_owned());
        assert!(build_oracle_tls_config(&with_ca).is_ok());

        let mut with_mtls = conn();
        with_mtls.ssl_ca_pem = Some(cert.to_owned());
        with_mtls.ssl_cert_pem = Some(cert.to_owned());
        with_mtls.ssl_key_pem = Some(key.to_owned());
        let cfg = build_oracle_tls_config(&with_mtls).unwrap();
        assert!(cfg.ca_cert_pem.is_some() && cfg.client_cert_pem.is_some());

        let mut bad_ca = conn();
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let err = build_oracle_tls_config(&bad_ca).unwrap_err();
        assert!(err.to_string().contains("TLS 证书"), "{err}");

        let mut bad_key = conn();
        bad_key.ssl_cert_pem = Some(cert.to_owned());
        bad_key.ssl_key_pem = Some("not-a-key".into());
        let err = build_oracle_tls_config(&bad_key).unwrap_err();
        assert!(err.to_string().contains("PKCS#8"), "{err}");

        let mut half = conn();
        half.ssl_cert_pem = Some(cert.to_owned());
        let err = build_oracle_tls_config(&half).unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");
    }
}
