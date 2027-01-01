//! `sql_build` 与 `sql_ddl` 的纯函数单元测试。

use super::*;
use oxihelm_types::{ConnectionKind, DbColumnMeta, DbTableStructure};
use serde_json::json;

/// 测试用宏：以位置参数构造 `InsertSqlSpec` / `RiskCommandSpec`（避免测试辅助函数多参数告警）。
macro_rules! insert_sql {
    ($kind:expr, $db:expr, $table:expr, $cols:expr, $metas:expr, $pk:expr, $mode:expr, $rows:expr $(,)?) => {
        build_batch_insert_sql(
            &InsertSqlSpec {
                kind: $kind,
                database: $db,
                table: $table,
                target_cols: $cols,
                target_metas: $metas,
                pk_cols: $pk,
                mode: $mode,
            },
            $rows,
        )
    };
}
macro_rules! risk_sql {
    ($kind:expr, $db:expr, $table:expr, $cols:expr, $pk:expr, $mode:expr, $clear:expr, $create:expr $(,)?) => {
        build_risk_command(&RiskCommandSpec {
            kind: $kind,
            database: $db,
            table: $table,
            insert_cols: $cols,
            pk_cols: $pk,
            mode: $mode,
            will_clear: $clear,
            create_sql: $create,
        })
    };
}

fn col(name: &str, data_type: &str, nullable: bool, pk: bool) -> DbColumnMeta {
    DbColumnMeta {
        name: name.to_string(),
        data_type: data_type.to_string(),
        nullable,
        is_primary_key: pk,
        default_value: None,
        extra: None,
        comment: None,
    }
}

#[test]
fn value_literals_respect_dialect_and_types() {
    let num_meta = col("amount", "DECIMAL(10,2)", true, false);
    let bool_meta = col("active", "BOOLEAN", false, false);
    let text_meta = col("name", "VARCHAR(64)", false, false);
    assert_eq!(
        format_value_literal(ConnectionKind::Sqlite, &json!(null), Some(&text_meta)).unwrap(),
        "NULL"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Sqlite, &json!(true), Some(&bool_meta)).unwrap(),
        "1"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Postgres, &json!(true), Some(&bool_meta)).unwrap(),
        "TRUE"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Sqlserver, &json!(false), Some(&bool_meta)).unwrap(),
        "0"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Mysql, &json!(9.5), Some(&num_meta)).unwrap(),
        "9.5"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Mysql, &json!("12.30"), Some(&num_meta)).unwrap(),
        "12.30"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Mysql, &json!("O'Neil\\x"), Some(&text_meta)).unwrap(),
        "'O''Neil\\\\x'"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Postgres, &json!("a\\b'c"), Some(&text_meta)).unwrap(),
        "E'a\\\\b''c'"
    );
    assert_eq!(
        format_value_literal(
            ConnectionKind::Sqlserver,
            &json!("中文'x"),
            Some(&text_meta)
        )
        .unwrap(),
        "N'中文''x'"
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Sqlite, &json!(i64::MAX), Some(&num_meta)).unwrap(),
        i64::MAX.to_string()
    );
    assert_eq!(
        format_value_literal(ConnectionKind::Postgres, &json!({"a":1}), Some(&text_meta)).unwrap(),
        "'{\"a\":1}'"
    );
}

#[test]
fn lossy_placeholders_are_rejected_fail_closed() {
    for raw in [
        "<BINARY 12 bytes>",
        "<BLOB 8 bytes>",
        "<NUMERIC 16 bytes>",
        "<BINARY 4 B>",
        "0xDEADBEEF (4 B)",
    ] {
        let err = format_value_literal(ConnectionKind::Sqlite, &json!(raw), None).unwrap_err();
        assert!(err.to_string().contains("占位文本"), "raw={raw} err={err}");
    }
    // 正常文本不误伤
    assert!(format_value_literal(ConnectionKind::Sqlite, &json!("<BINARY>"), None).is_ok());
    assert!(format_value_literal(ConnectionKind::Sqlite, &json!("0xZZ (x B)"), None).is_ok());
}

#[test]
fn batch_insert_builders_cover_append_replace_upsert_dialects() {
    let metas = vec![
        col("id", "BIGINT", false, true),
        col("name", "TEXT", true, false),
    ];
    let cols = vec!["id".to_string(), "name".to_string()];
    let rows = vec![vec![json!(1), json!("Alice")], vec![json!(2), json!(null)]];
    let append = insert_sql!(
        ConnectionKind::Postgres,
        Some("app"),
        "users_archive",
        &cols,
        &metas,
        &["id".to_string()],
        TransferMode::Append,
        &rows,
    )
    .unwrap();
    assert_eq!(
        append,
        "INSERT INTO \"users_archive\" (\"id\", \"name\") VALUES (1, 'Alice'), (2, NULL);"
    );

    let upsert_pg = insert_sql!(
        ConnectionKind::Postgres,
        None,
        "users_archive",
        &cols,
        &metas,
        &["id".to_string()],
        TransferMode::Upsert,
        &rows,
    )
    .unwrap();
    assert!(
        upsert_pg.ends_with(" ON CONFLICT (\"id\") DO UPDATE SET \"name\" = EXCLUDED.\"name\";")
    );

    let upsert_mysql = insert_sql!(
        ConnectionKind::Mysql,
        Some("app"),
        "users_archive",
        &cols,
        &metas,
        &["id".to_string()],
        TransferMode::Upsert,
        &rows,
    )
    .unwrap();
    assert!(upsert_mysql.contains("INSERT INTO `app`.`users_archive` (`id`, `name`) VALUES"));
    assert!(upsert_mysql.ends_with(" ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);"));

    let upsert_sqlite = insert_sql!(
        ConnectionKind::Sqlite,
        None,
        "users_archive",
        &cols,
        &metas,
        &["id".to_string()],
        TransferMode::Upsert,
        &rows,
    )
    .unwrap();
    assert!(upsert_sqlite
        .ends_with(" ON CONFLICT (\"id\") DO UPDATE SET \"name\" = EXCLUDED.\"name\";"));

    let no_pk_err = insert_sql!(
        ConnectionKind::Sqlite,
        None,
        "t",
        &cols,
        &metas,
        &[],
        TransferMode::Upsert,
        &rows,
    )
    .unwrap_err();
    assert!(no_pk_err.to_string().contains("需要目标表具有主键"));
}

#[test]
fn unsupported_target_and_upsert_combinations_fail_explicitly() {
    assert!(ensure_supported_target_kind(ConnectionKind::Sqlserver, TransferMode::Upsert).is_err());
    assert!(
        ensure_supported_target_kind(ConnectionKind::Clickhouse, TransferMode::Upsert).is_err()
    );
    assert!(ensure_supported_target_kind(ConnectionKind::Oracle, TransferMode::Append).is_err());
    assert!(ensure_supported_target_kind(ConnectionKind::Sqlserver, TransferMode::Append).is_ok());
    assert!(ensure_supported_target_kind(ConnectionKind::Sqlite, TransferMode::Upsert).is_ok());
    assert!(ensure_supported_source_kind(ConnectionKind::Redis).is_err());
    assert!(TransferMode::parse("bogus").is_err());
    assert_eq!(
        TransferMode::parse("REPLACE").unwrap(),
        TransferMode::Replace
    );
}

#[test]
fn clear_statement_uses_delete_for_sqlite() {
    assert_eq!(
        build_clear_target_sql(ConnectionKind::Sqlite, None, "t"),
        "DELETE FROM \"t\";"
    );
    assert_eq!(
        build_clear_target_sql(ConnectionKind::Mysql, Some("db"), "t"),
        "TRUNCATE TABLE `db`.`t`;"
    );
    assert_eq!(
        build_clear_target_sql(ConnectionKind::Sqlserver, None, "dbo.t"),
        "TRUNCATE TABLE [dbo].[t];"
    );
}

#[test]
fn target_column_resolution_matches_case_insensitively_and_reports_missing() {
    let target = vec![
        col("ID", "int", false, true),
        col("Name", "text", true, false),
    ];
    let (names, metas) =
        resolve_target_columns(&["id".to_string(), "name".to_string()], &target).unwrap();
    assert_eq!(names, vec!["ID".to_string(), "Name".to_string()]);
    assert_eq!(metas[0].data_type, "int");
    let err =
        resolve_target_columns(&["id".to_string(), "missing".to_string()], &target).unwrap_err();
    assert!(err.to_string().contains("missing"));
}

#[test]
fn auto_create_ddl_maps_common_types_per_dialect() {
    let src = DbTableStructure {
        database: "main".into(),
        table: "users".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("name", "VARCHAR(64)", true, false),
            col("score", "REAL", true, false),
            col("payload", "JSONB", true, false),
            col("created_at", "TIMESTAMP WITHOUT TIME ZONE", true, false),
        ],
        indexes: vec![],
        foreign_keys: vec![],
        ddl: None,
    };
    let sqlite = map_structure_for_target(ConnectionKind::Sqlite, &src).unwrap();
    let ddl = build_create_table_sql(ConnectionKind::Sqlite, None, "users_copy", &sqlite).unwrap();
    assert_eq!(
            ddl,
            "CREATE TABLE IF NOT EXISTS \"users_copy\" (\"id\" INTEGER NOT NULL, \"name\" TEXT, \"score\" REAL, \"payload\" TEXT, \"created_at\" TEXT, PRIMARY KEY (\"id\"));"
        );
    let pg = map_structure_for_target(ConnectionKind::Postgres, &src).unwrap();
    let ddl_pg =
        build_create_table_sql(ConnectionKind::Postgres, None, "public.users_copy", &pg).unwrap();
    assert!(ddl_pg.contains("\"id\" BIGINT NOT NULL"));
    assert!(ddl_pg.contains("\"payload\" JSONB"));
    assert!(ddl_pg.contains("PRIMARY KEY (\"id\")"));
    let ch = map_structure_for_target(ConnectionKind::Clickhouse, &src).unwrap();
    let ddl_ch = build_create_table_sql(
        ConnectionKind::Clickhouse,
        Some("analytics"),
        "users_copy",
        &ch,
    )
    .unwrap();
    assert!(ddl_ch.contains("ENGINE = MergeTree ORDER BY tuple()"));
    assert!(ddl_ch.contains("`id` Int64 NOT NULL"));

    let bad = DbTableStructure {
        columns: vec![col("x", "GEOMETRY(Point)", true, false)],
        ..src.clone()
    };
    let err = map_structure_for_target(ConnectionKind::Sqlite, &bad).unwrap_err();
    assert!(err.to_string().contains("无法映射"));
}

#[test]
fn risk_command_includes_create_clear_and_write_semantics() {
    let cols = vec!["id".to_string(), "name".to_string()];
    let cmd = risk_sql!(
        ConnectionKind::Mysql,
        Some("app"),
        "users_new",
        &cols,
        &["id".to_string()],
        TransferMode::Replace,
        true,
        Some("CREATE TABLE IF NOT EXISTS `app`.`users_new` (`id` BIGINT NOT NULL);"),
    )
    .unwrap();
    assert!(cmd.contains("CREATE TABLE IF NOT EXISTS"));
    assert!(cmd.contains("TRUNCATE TABLE `app`.`users_new`;"));
    assert!(cmd.contains("INSERT INTO `app`.`users_new` (`id`, `name`) VALUES (NULL, NULL);"));

    let upsert_cmd = risk_sql!(
        ConnectionKind::Postgres,
        None,
        "users_archive",
        &cols,
        &["id".to_string()],
        TransferMode::Upsert,
        false,
        None,
    )
    .unwrap();
    assert!(upsert_cmd.contains("ON CONFLICT (\"id\") DO UPDATE SET \"name\" = EXCLUDED.\"name\";"));
}
