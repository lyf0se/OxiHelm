//! 连接级自定义 PEM 证书/私钥的统一读取、配对校验与证书块拆分。
//!
//! PostgreSQL / ClickHouse（HTTP）/ MySQL·Redis（连接池）/ MongoDB / SQL Server / Oracle
//! 的 TLS 构建统一经本模块读取 `ssl_ca_pem` / `ssl_cert_pem` / `ssl_key_pem`：
//! - 空白与空串一律视为「未配置」；
//! - 客户端证书与私钥必须成对配置，只填一半时返回明确校验错误而非静默忽略；
//! - 证书 bundle 拆分为独立 PEM 块，兼容只接受单证书的 `native-tls` 解析器。

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};

/// 归一化单个 PEM 字段（去首尾空白，空串视为 `None`）。
pub(crate) fn trimmed_pem(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

/// 读取自定义根 CA PEM（空串视为未配置）。
pub(crate) fn ca_pem(conn: &ConnectionSummary) -> Option<&str> {
    trimmed_pem(conn.ssl_ca_pem.as_deref())
}

/// 读取 mTLS 客户端证书与 PKCS#8 私钥：必须成对配置。
pub(crate) fn client_identity_pems(conn: &ConnectionSummary) -> OxiResult<Option<(&str, &str)>> {
    match (
        trimmed_pem(conn.ssl_cert_pem.as_deref()),
        trimmed_pem(conn.ssl_key_pem.as_deref()),
    ) {
        (None, None) => Ok(None),
        (Some(cert), Some(key)) => Ok(Some((cert, key))),
        (Some(_), None) => Err(OxiError::Validation(
            "已配置 mTLS 客户端证书（sslCertPem），但缺少对应的 PKCS#8 私钥（sslKeyPem）".into(),
        )),
        (None, Some(_)) => Err(OxiError::Validation(
            "已配置 mTLS 客户端私钥（sslKeyPem），但缺少对应的客户端证书（sslCertPem）".into(),
        )),
    }
}

/// 将 PEM 证书 bundle 拆分为独立 `-----BEGIN CERTIFICATE-----` 块。
pub(crate) fn split_pem_certificate_blocks(pem: &str) -> Vec<&str> {
    const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const END: &str = "-----END CERTIFICATE-----";
    let mut out = Vec::new();
    let mut rest = pem;
    while let Some(end_pos) = rest.find(END) {
        let block = &rest[..end_pos + END.len()];
        if let Some(start_pos) = block.find(BEGIN) {
            let cert = block[start_pos..].trim();
            if !cert.is_empty() {
                out.push(cert);
            }
        }
        rest = &rest[end_pos + END.len()..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn() -> ConnectionSummary {
        ConnectionSummary {
            id: "pem-1".into(),
            name: "pem".into(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 5432,
            username: None,
            database: None,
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
    fn pem_fields_are_trimmed_and_identity_must_be_paired() {
        let mut c = conn();
        assert!(ca_pem(&c).is_none());
        assert!(client_identity_pems(&c).unwrap().is_none());
        c.ssl_ca_pem = Some("   ".into());
        assert!(ca_pem(&c).is_none());
        c.ssl_ca_pem = Some("  CERT  ".into());
        assert_eq!(ca_pem(&c), Some("CERT"));

        c.ssl_cert_pem = Some("CERT".into());
        let err = client_identity_pems(&c).unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");
        c.ssl_cert_pem = None;
        c.ssl_key_pem = Some("KEY".into());
        let err = client_identity_pems(&c).unwrap_err();
        assert!(err.to_string().contains("sslCertPem"), "{err}");
        c.ssl_cert_pem = Some(" C ".into());
        assert_eq!(client_identity_pems(&c).unwrap(), Some(("C", "KEY")));
    }

    #[test]
    fn split_pem_bundle_returns_each_certificate_block() {
        let a = rcgen::generate_simple_self_signed(vec!["a.test".into()]).unwrap();
        let b = rcgen::generate_simple_self_signed(vec!["b.test".into()]).unwrap();
        let bundle = format!("# comment\n{}\n\n{}", a.cert.pem(), b.cert.pem());
        let blocks = split_pem_certificate_blocks(&bundle);
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0].starts_with("-----BEGIN CERTIFICATE-----"));
        assert!(blocks[1].ends_with("-----END CERTIFICATE-----"));
        assert!(split_pem_certificate_blocks("not a cert").is_empty());
    }
}
