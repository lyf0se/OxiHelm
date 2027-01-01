//! SQL Server TDS TLS 配置接线：自定义 CA PEM 与 mTLS 客户端证书/私钥（内存解析，不落盘）。
//!
//! `Disabled` 忽略 PEM；配置自定义 CA 时按 CA 校验（不再 `trust_cert` 跳过校验）；
//! 未配置 CA 时保持既有语义：`Preferred` / `Required` 接受自签证书，`VerifyCa` 走系统信任库。

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};
use tiberius::{Config, EncryptionLevel};

use crate::tls_pem;

fn validate_ca_pem(ca_pem: &str) -> OxiResult<()> {
    let blocks = tls_pem::split_pem_certificate_blocks(ca_pem);
    if blocks.is_empty() {
        return Err(OxiError::Execution(
            "解析 SQL Server 自定义 CA 证书失败: 未找到有效的 PEM 证书块".into(),
        ));
    }
    for block in blocks {
        native_tls::Certificate::from_pem(block.as_bytes())
            .map_err(|e| OxiError::Execution(format!("解析 SQL Server 自定义 CA 证书失败: {e}")))?;
    }
    Ok(())
}

/// 依据连接配置设置 `tiberius::Config` 的加密等级、CA 校验与 mTLS 身份。
pub(crate) fn apply_tds_tls(conn_info: &ConnectionSummary, config: &mut Config) -> OxiResult<()> {
    let ssl_mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    let ca = tls_pem::ca_pem(conn_info);
    let identity = tls_pem::client_identity_pems(conn_info)?;
    if ssl_mode == DbSslMode::Disabled {
        config.encryption(EncryptionLevel::NotSupported);
        return Ok(());
    }
    if let Some(ca_pem) = ca {
        validate_ca_pem(ca_pem)?;
    }
    if let Some((cert_pem, key_pem)) = identity {
        native_tls::Identity::from_pkcs8(cert_pem.as_bytes(), key_pem.as_bytes()).map_err(|e| {
            OxiError::Execution(format!(
                "解析 SQL Server 客户端 PKCS#8 证书/私钥失败（需 PEM 格式）: {e}"
            ))
        })?;
    }
    match ssl_mode {
        DbSslMode::Disabled => unreachable!("已在上面返回"),
        DbSslMode::Preferred => {
            config.encryption(EncryptionLevel::On);
            if let Some(ca_pem) = ca {
                config.trust_cert_ca_pem(ca_pem);
            } else {
                config.trust_cert();
            }
        }
        DbSslMode::Required => {
            config.encryption(EncryptionLevel::Required);
            if let Some(ca_pem) = ca {
                config.trust_cert_ca_pem(ca_pem);
            } else {
                config.trust_cert();
            }
        }
        DbSslMode::VerifyCa => {
            config.encryption(EncryptionLevel::Required);
            if let Some(ca_pem) = ca {
                config.trust_cert_ca_pem(ca_pem);
            }
        }
    }
    if let Some((cert_pem, key_pem)) = identity {
        config.client_identity_pem(cert_pem.as_bytes().to_vec(), key_pem.as_bytes().to_vec());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn(mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "ms-tls".into(),
            name: "mssql".into(),
            kind: ConnectionKind::Sqlserver,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 1433,
            username: Some("sa".into()),
            database: Some("master".into()),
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
    fn custom_ca_and_mtls_pem_are_wired_into_tds_config() {
        let cert = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let key = include_str!("tests/fixtures/test-client-key.pem.txt");
        for mode in [
            DbSslMode::Preferred,
            DbSslMode::Required,
            DbSslMode::VerifyCa,
        ] {
            let mut cfg = Config::new();
            apply_tds_tls(&conn(mode), &mut cfg).unwrap();
        }
        let mut with_ca = conn(DbSslMode::VerifyCa);
        with_ca.ssl_ca_pem = Some(cert.to_owned());
        let mut cfg = Config::new();
        apply_tds_tls(&with_ca, &mut cfg).unwrap();

        let mut with_mtls = conn(DbSslMode::Required);
        with_mtls.ssl_ca_pem = Some(cert.to_owned());
        with_mtls.ssl_cert_pem = Some(cert.to_owned());
        with_mtls.ssl_key_pem = Some(key.to_owned());
        let mut cfg = Config::new();
        apply_tds_tls(&with_mtls, &mut cfg).unwrap();

        let mut bad_ca = conn(DbSslMode::VerifyCa);
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let err = apply_tds_tls(&bad_ca, &mut Config::new()).unwrap_err();
        assert!(err.to_string().contains("CA 证书"), "{err}");

        let mut bad_key = conn(DbSslMode::Required);
        bad_key.ssl_cert_pem = Some(cert.to_owned());
        bad_key.ssl_key_pem = Some("not-a-key".into());
        let err = apply_tds_tls(&bad_key, &mut Config::new()).unwrap_err();
        assert!(err.to_string().contains("PKCS#8"), "{err}");

        let mut half = conn(DbSslMode::Required);
        half.ssl_cert_pem = Some(cert.to_owned());
        let err = apply_tds_tls(&half, &mut Config::new()).unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");

        // Disabled 忽略非法 PEM（不解析、不启用 TLS）
        let mut disabled = conn(DbSslMode::Disabled);
        disabled.ssl_ca_pem = Some("not-a-cert".into());
        apply_tds_tls(&disabled, &mut Config::new()).unwrap();
    }
}
