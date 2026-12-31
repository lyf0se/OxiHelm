//! 基于 `reqwest` + 系统 `native-tls` 的 HTTPS 客户端 TLS 接线（ClickHouse 等 HTTP 驱动共用）。
//!
//! 读取连接级自定义 PEM：
//! - `ssl_ca_pem` → 追加为根证书（支持多证书 bundle）；
//! - `ssl_cert_pem` + `ssl_key_pem`（PKCS#8）→ 作为 mTLS 客户端身份；
//! - 配置自定义 CA 时不再跳过证书校验；`Disabled` / 明文 HTTP 忽略 PEM。

use std::time::Duration;

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// 构造带自定义 PEM 证书能力的 `reqwest::Client`。
pub(crate) fn build_reqwest_tls_client(
    conn_info: &ConnectionSummary,
    is_https: bool,
    ssl_mode: DbSslMode,
) -> OxiResult<reqwest::Client> {
    let custom_ca = conn_info
        .ssl_ca_pem
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .no_proxy();
    let tls_active = is_https && ssl_mode != DbSslMode::Disabled;
    if tls_active
        && matches!(ssl_mode, DbSslMode::Required | DbSslMode::Preferred)
        && custom_ca.is_none()
    {
        builder = builder.danger_accept_invalid_certs(true);
    }
    if tls_active {
        if let Some(ca_pem) = custom_ca {
            let certs = reqwest::Certificate::from_pem_bundle(ca_pem.as_bytes())
                .map_err(|e| OxiError::Execution(format!("解析自定义 CA 证书失败: {e}")))?;
            if certs.is_empty() {
                return Err(OxiError::Execution(
                    "解析自定义 CA 证书失败: 未找到有效的 PEM 证书块".into(),
                ));
            }
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
        if let (Some(cert_pem), Some(key_pem)) = (
            conn_info
                .ssl_cert_pem
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            conn_info
                .ssl_key_pem
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            let identity =
                reqwest::Identity::from_pkcs8_pem(cert_pem.as_bytes(), key_pem.as_bytes())
                    .map_err(|e| {
                        OxiError::Execution(format!(
                            "解析客户端 PKCS#8 证书/私钥失败（需 PEM 格式）: {e}"
                        ))
                    })?;
            builder = builder.identity(identity);
        }
    }
    builder
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 HTTPS 客户端失败: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn sample_conn(mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "ch-tls".into(),
            name: "ch-tls".into(),
            kind: ConnectionKind::Clickhouse,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 8443,
            username: Some("default".into()),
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
    fn test_pem_wiring_and_plaintext_modes() {
        // 明文 HTTP 或 Disabled 模式忽略 PEM，客户端可正常构建
        let mut plain = sample_conn(DbSslMode::Disabled);
        plain.ssl_ca_pem = Some("not-a-cert".into());
        assert!(build_reqwest_tls_client(&plain, true, DbSslMode::Disabled).is_ok());
        assert!(build_reqwest_tls_client(
            &sample_conn(DbSslMode::VerifyCa),
            false,
            DbSslMode::VerifyCa
        )
        .is_ok());

        // HTTPS 且启用 TLS 时非法 CA 必须报错（证明 PEM 被读取）
        let mut bad_ca = sample_conn(DbSslMode::VerifyCa);
        bad_ca.ssl_ca_pem = Some("not-a-cert".into());
        let err = match build_reqwest_tls_client(&bad_ca, true, DbSslMode::VerifyCa) {
            Err(e) => e,
            Ok(_) => panic!("非法 CA PEM 必须报错"),
        };
        assert!(err.to_string().contains("CA 证书"));

        // 合法自签 CA + 非法客户端私钥 → 明确报 PKCS#8 解析错误
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let ca_pem = certified.cert.pem();
        let mut good_ca = sample_conn(DbSslMode::VerifyCa);
        good_ca.ssl_ca_pem = Some(ca_pem.clone());
        assert!(build_reqwest_tls_client(&good_ca, true, DbSslMode::VerifyCa).is_ok());

        let mut bad_key = sample_conn(DbSslMode::Required);
        bad_key.ssl_cert_pem = Some(ca_pem);
        bad_key.ssl_key_pem = Some("not-a-key".into());
        let err = match build_reqwest_tls_client(&bad_key, true, DbSslMode::Required) {
            Err(e) => e,
            Ok(_) => panic!("非法客户端私钥必须报错"),
        };
        assert!(err.to_string().contains("PKCS#8"));
    }
}

#[cfg(test)]
mod clickhouse_url_tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn ch_conn(host: &str, mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "ch-url".into(),
            name: "ch-url".into(),
            kind: ConnectionKind::Clickhouse,
            env: EnvironmentTag::Dev,
            host: host.into(),
            port: 0,
            username: Some("default".into()),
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
    fn test_required_and_verify_ca_reject_plaintext_http_url() {
        for mode in [DbSslMode::Required, DbSslMode::VerifyCa] {
            for host in ["http://10.0.0.1:8123", "HTTP://ch.internal:8123"] {
                let err = crate::clickhouse::build_client_and_url(&ch_conn(host, mode))
                    .expect_err("强制 TLS 模式不得接受明文 http:// 地址");
                assert!(err.to_string().contains("http://"), "{}", err);
            }
            // https:// 与无协议前缀按 TLS 构造
            let (_, https_url) =
                crate::clickhouse::build_client_and_url(&ch_conn("https://ch.internal:8443", mode))
                    .unwrap();
            assert!(https_url.starts_with("https://"));
            let (_, bare_url) =
                crate::clickhouse::build_client_and_url(&ch_conn("ch.internal", mode)).unwrap();
            assert!(bare_url.starts_with("https://"));
        }
        // Preferred 模式允许显式 http://（按设计允许降级明文）
        let (_, pref_url) = crate::clickhouse::build_client_and_url(&ch_conn(
            "http://10.0.0.1:8123",
            DbSslMode::Preferred,
        ))
        .unwrap();
        assert!(pref_url.starts_with("http://"));
    }
}
