//! 连接池指纹与 TLS 策略矩阵回归测试。

use crate::pool::{compute_conn_fingerprint, mysql_ssl_opts, should_fallback_to_plaintext};
use crate::tls_policy::{effective_ssl_plan, SslPlan};
use chrono::Utc;
use oxihelm_types::{ConnectionKind, ConnectionSummary, DbSslMode, EnvironmentTag};

fn sample_conn(host: &str) -> ConnectionSummary {
    ConnectionSummary {
        id: "c-1".to_string(),
        name: "测试库".to_string(),
        kind: ConnectionKind::Mysql,
        env: EnvironmentTag::Dev,
        host: host.to_string(),
        port: 3306,
        username: Some("root".to_string()),
        database: Some("app".to_string()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: true,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    }
}

#[test]
fn test_fingerprint_changes_on_secret_or_host_or_db() {
    let c1 = sample_conn("127.0.0.1");
    let c2 = sample_conn("10.0.0.2");
    let f1 = compute_conn_fingerprint(&c1, Some("pass1"), "app");
    let f2 = compute_conn_fingerprint(&c1, Some("pass2"), "app");
    let f3 = compute_conn_fingerprint(&c2, Some("pass1"), "app");
    let f4 = compute_conn_fingerprint(&c1, Some("pass1"), "other");
    let f1_again = compute_conn_fingerprint(&c1, Some("pass1"), "app");

    assert_eq!(f1, f1_again);
    assert_ne!(f1, f2);
    assert_ne!(f1, f3);
    assert_ne!(f1, f4);
    assert!(!f1.contains("pass1"));

    let mut with_ca = sample_conn("127.0.0.1");
    with_ca.ssl_ca_pem =
        Some("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----".to_string());
    assert_ne!(f1, compute_conn_fingerprint(&with_ca, Some("pass1"), "app"));
    with_ca.ssl_ca_pem = None;
    with_ca.read_only = true;
    assert_eq!(f1, compute_conn_fingerprint(&with_ca, Some("pass1"), "app"));
}

#[test]
fn test_effective_ssl_plan_covers_all_modes_and_ca_combinations() {
    for has_ca in [false, true] {
        // Disabled 永远明文（即使配置了 CA 也不得反强开 TLS）
        assert_eq!(
            effective_ssl_plan(Some(DbSslMode::Disabled), has_ca),
            SslPlan::Plaintext
        );
        // None 等价于默认 Preferred
        let preferred = effective_ssl_plan(Some(DbSslMode::Preferred), has_ca);
        assert_eq!(effective_ssl_plan(None, has_ca), preferred);
        assert_eq!(
            preferred,
            SslPlan::Opportunistic {
                use_custom_ca: has_ca
            }
        );
        assert_ne!(
            preferred,
            SslPlan::Plaintext,
            "Preferred 不得退化为 Disabled"
        );
        // Required：无 CA 允许自签；有 CA 则按 CA 校验链
        assert_eq!(
            effective_ssl_plan(Some(DbSslMode::Required), has_ca),
            SslPlan::Required {
                verify_chain: has_ca,
                use_custom_ca: has_ca,
            }
        );
        // VerifyCa：始终严格校验
        assert_eq!(
            effective_ssl_plan(Some(DbSslMode::VerifyCa), has_ca),
            SslPlan::Required {
                verify_chain: true,
                use_custom_ca: has_ca,
            }
        );
    }
}

#[test]
fn test_mysql_ssl_opts_respects_plan() {
    let ca = "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----";

    // Disabled 即使配置 CA 也不得启用 TLS（也不挂载 mTLS 身份）
    assert!(mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Disabled), true),
        Some(ca),
        Some(("CERT", "KEY")),
    )
    .is_none());

    // Preferred + 自定义 CA：必须严格校验证书链与域名（不得禁用校验），并挂载 CA 根证书
    let preferred_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Preferred), true),
        Some(ca),
        None,
    )
    .unwrap();
    assert!(!preferred_ca.accept_invalid_certs());
    assert!(!preferred_ca.skip_domain_validation());
    assert_eq!(preferred_ca.root_certs().len(), 1);
    assert!(preferred_ca.client_identity().is_none());

    // Preferred 无 CA：允许自签名（保持自动兼容），且不挂载自定义根证书
    let preferred_no_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Preferred), false),
        None,
        None,
    )
    .unwrap();
    assert!(preferred_no_ca.accept_invalid_certs());
    assert!(preferred_no_ca.skip_domain_validation());
    assert!(preferred_no_ca.root_certs().is_empty());

    // Required + CA：严格校验；Required 无 CA：允许自签
    let required_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Required), true),
        Some(ca),
        None,
    )
    .unwrap();
    assert!(!required_ca.accept_invalid_certs());
    assert_eq!(required_ca.root_certs().len(), 1);
    let required_no_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Required), false),
        None,
        None,
    )
    .unwrap();
    assert!(required_no_ca.accept_invalid_certs());

    // VerifyCa：始终严格校验，配置 CA 时使用自定义根证书
    let verify_no_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::VerifyCa), false),
        None,
        None,
    )
    .unwrap();
    assert!(!verify_no_ca.accept_invalid_certs());
    assert!(!verify_no_ca.skip_domain_validation());
    let verify_ca = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::VerifyCa), true),
        Some(ca),
        None,
    )
    .unwrap();
    assert!(!verify_ca.accept_invalid_certs());
    assert_eq!(verify_ca.root_certs().len(), 1);

    // mTLS 客户端身份（rustls 直接接受 PEM）：启用 TLS 时挂载，明文模式忽略
    let mtls = mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Required), false),
        None,
        Some(("CERT", "KEY")),
    )
    .unwrap();
    assert!(mtls.client_identity().is_some());
}

#[test]
fn test_mysql_preferred_fallback_only_on_tls_unsupported_without_ca() {
    let no_ca = effective_ssl_plan(Some(DbSslMode::Preferred), false);
    let with_ca = effective_ssl_plan(Some(DbSslMode::Preferred), true);
    // 服务端明确不支持 SSL 且未配置 CA：允许降级明文
    assert!(should_fallback_to_plaintext(
        no_ca,
        false,
        "Client asked for SSL but server does not have this capability"
    ));
    assert!(should_fallback_to_plaintext(
        no_ca,
        false,
        "Server does not support TLS"
    ));
    // 仅配置 mTLS 客户端证书（无自定义 CA）也不得降级明文
    assert!(!should_fallback_to_plaintext(
        no_ca,
        true,
        "Client asked for SSL but server does not have this capability"
    ));
    // 证书/主机名/认证/握手/超时类错误绝不降级明文重发密码
    for err in [
        "certificate verify failed",
        "certificate has expired",
        "hostname mismatch",
        "Access denied for user 'root'@'%' (using password: YES)",
        "TLS handshake failed: certificate signature failure",
        "server does not support ssl: certificate verify error",
        "error communicating with server: timed out",
    ] {
        assert!(
            !should_fallback_to_plaintext(no_ca, false, err),
            "不得降级: {err}"
        );
    }
    // 配置自定义 CA：即便服务端不支持 SSL 也不得降级（避免绕过严格 CA 校验）
    assert!(!should_fallback_to_plaintext(
        with_ca,
        true,
        "Client asked for SSL but server does not have this capability"
    ));
    // 强制 TLS 模式永不降级
    assert!(!should_fallback_to_plaintext(
        effective_ssl_plan(Some(DbSslMode::Required), false),
        false,
        "server does not support tls"
    ));
    assert!(!should_fallback_to_plaintext(
        effective_ssl_plan(Some(DbSslMode::VerifyCa), false),
        false,
        "server does not support tls"
    ));
}
