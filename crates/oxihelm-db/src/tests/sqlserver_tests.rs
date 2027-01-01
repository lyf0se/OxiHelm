//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;
use oxihelm_types::{ConnectionKind, DbSslMode, EnvironmentTag};

#[test]
fn test_split_schema_table_and_ddl_synthesis() {
    assert_eq!(split_mssql_schema_table("users"), ("dbo", "users"));
    assert_eq!(
        split_mssql_schema_table("[sales].[orders]"),
        ("sales", "orders")
    );

    let cols = vec![
        DbColumnMeta {
            name: "id".to_string(),
            data_type: "bigint".to_string(),
            nullable: false,
            is_primary_key: true,
            default_value: None,
            extra: Some("IDENTITY".to_string()),
            comment: None,
        },
        DbColumnMeta {
            name: "title".to_string(),
            data_type: "nvarchar(200)".to_string(),
            nullable: false,
            is_primary_key: false,
            default_value: Some("('')".to_string()),
            extra: None,
            comment: None,
        },
    ];
    let ddl = synthesize_mssql_ddl("dbo", "articles", &cols, &["id".to_string()]);
    assert!(ddl.contains("CREATE TABLE [dbo].[articles]"));
    assert!(ddl.contains("[id] bigint IDENTITY(1,1) NOT NULL"));
    assert!(ddl.contains("PRIMARY KEY ([id])"));
}

#[test]
fn test_build_tds_config_validation() {
    let conn = ConnectionSummary {
        id: "ms-1".to_string(),
        name: "local_mssql".to_string(),
        kind: ConnectionKind::Sqlserver,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".to_string(),
        port: 1433,
        username: Some("sa".to_string()),
        database: Some("app_db".to_string()),
        color: None,
        notes: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: true,
        ssh_tunnel_connection_id: None,
        ssl_mode: Some(DbSslMode::Preferred),
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    let cfg = build_tds_config(&conn, Some("Secret!123"), None).unwrap();
    assert_eq!(cfg.get_addr(), "127.0.0.1:1433");

    let mut empty_host = conn.clone();
    empty_host.host = "   ".to_string();
    assert!(build_tds_config(&empty_host, None, None).is_err());
}
