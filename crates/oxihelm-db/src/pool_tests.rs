//! 连接池指纹与 TLS 策略矩阵回归测试。

use crate::pool::{compute_conn_fingerprint, effective_ssl_plan, mysql_ssl_opts, SslPlan};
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
    assert!(mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Disabled), true),
        Some(ca)
    )
    .is_none());
    assert!(mysql_ssl_opts(effective_ssl_plan(Some(DbSslMode::Preferred), false), None).is_some());
    assert!(mysql_ssl_opts(
        effective_ssl_plan(Some(DbSslMode::Required), true),
        Some(ca)
    )
    .is_some());
    assert!(mysql_ssl_opts(effective_ssl_plan(Some(DbSslMode::VerifyCa), false), None).is_some());
}
