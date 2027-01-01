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
    let rows = [vec![json!(1), json!("Alice")], vec![json!(2), json!(null)]];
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
fn oracle_batch_insert_uses_single_row_statements_for_11g_to_21c() {
    let metas = vec![
        col("ID", "NUMBER(19)", false, true),
        col("NAME", "VARCHAR2(255)", true, false),
    ];
    let cols = vec!["ID".to_owned(), "NAME".to_owned()];
    let rows = [vec![json!(1), json!("Alice")], vec![json!(2), json!(null)]];
    let spec = InsertSqlSpec {
        kind: ConnectionKind::Oracle,
        database: None,
        table: "USERS",
        target_cols: &cols,
        target_metas: &metas,
        pk_cols: &["ID".to_owned()],
        mode: TransferMode::Append,
    };
    let cells: Vec<Vec<oxihelm_db::query_export::ExportCell>> = rows
        .iter()
        .map(|row| {
            row.iter()
                .cloned()
                .map(oxihelm_db::query_export::ExportCell::Json)
                .collect()
        })
        .collect();
    let statements = build_single_row_insert_cells_sql(&spec, &cells).unwrap();
    assert_eq!(statements.len(), 2, "{statements:?}");
    assert_eq!(
        statements[0],
        "INSERT INTO \"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Alice');"
    );
    assert_eq!(
        statements[1],
        "INSERT INTO \"USERS\" (\"ID\", \"NAME\") VALUES (2, NULL);"
    );
    // 每条语句只含一个元组，不出现 Oracle 11g-21c 不支持的多行 VALUES (...), (...)
    for stmt in &statements {
        assert_eq!(stmt.matches("VALUES (").count(), 1, "{stmt}");
        assert!(!stmt.contains("), ("), "{stmt}");
    }
}

#[test]
fn unsupported_target_and_upsert_combinations_fail_explicitly() {
    assert!(ensure_supported_target_kind(ConnectionKind::Sqlserver, TransferMode::Upsert).is_err());
    assert!(
        ensure_supported_target_kind(ConnectionKind::Clickhouse, TransferMode::Upsert).is_err()
    );
    assert!(ensure_supported_target_kind(ConnectionKind::Oracle, TransferMode::Append).is_ok());
    assert!(ensure_supported_target_kind(ConnectionKind::Oracle, TransferMode::Replace).is_ok());
    assert!(ensure_supported_target_kind(ConnectionKind::Oracle, TransferMode::Upsert).is_err());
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

#[test]
fn column_mapping_resolves_case_insensitive_names_and_rejects_missing_or_duplicate() {
    let target = vec![
        col("id", "INTEGER", false, true),
        col("name", "TEXT", true, false),
        col("extra_target_only", "TEXT", true, false),
    ];
    let mappings = resolve_column_mapping(&["ID".into(), "Name".into()], &target).unwrap();
    assert_eq!(mappings.len(), 2);
    assert_eq!(mappings[0].source_index, 0);
    assert_eq!(mappings[0].source_name, "ID");
    assert_eq!(mappings[0].target_name, "id");
    assert_eq!(mappings[0].target_meta.data_type, "INTEGER");
    assert_eq!(mappings[1].source_index, 1);
    assert_eq!(mappings[1].source_name, "Name");
    assert_eq!(mappings[1].target_name, "name");
    // 目标表多余列不影响映射（INSERT 仅写入源列）
    assert!(mappings
        .iter()
        .all(|m| m.target_name != "extra_target_only"));

    let missing = resolve_column_mapping(&["id".into(), "missing".into()], &target).unwrap_err();
    assert!(missing.to_string().contains("missing"));

    let duplicate = resolve_column_mapping(&["id".into(), "ID".into()], &target).unwrap_err();
    assert!(duplicate.to_string().contains("同时映射"), "{duplicate}");

    let empty = resolve_column_mapping(&[], &target).unwrap_err();
    assert!(empty.to_string().contains("没有可写入的列"));
}

#[test]
fn sqlserver_auto_create_uses_object_id_guard_and_bounded_string_primary_key() {
    let src = DbTableStructure {
        database: "main".into(),
        table: "codes".into(),
        columns: vec![
            col("code", "VARCHAR(64)", false, true),
            col("label", "TEXT", true, false),
        ],
        indexes: vec![],
        foreign_keys: vec![],
        ddl: None,
    };
    let mapped = map_structure_for_target(ConnectionKind::Sqlserver, &src).unwrap();
    let ddl =
        build_create_table_sql(ConnectionKind::Sqlserver, None, "codes_copy", &mapped).unwrap();
    assert!(
        ddl.starts_with(
            "IF OBJECT_ID(N'[codes_copy]', N'U') IS NULL BEGIN CREATE TABLE [codes_copy] ("
        ),
        "{ddl}"
    );
    assert!(ddl.ends_with("); END;"), "{ddl}");
    assert!(
        !ddl.to_ascii_uppercase()
            .contains("CREATE TABLE IF NOT EXISTS"),
        "{ddl}"
    );
    // 字符串主键必须是有界可索引类型，不能是 NVARCHAR(MAX)
    assert!(ddl.contains("[code] NVARCHAR(450) NOT NULL"), "{ddl}");
    assert!(!ddl.contains("[code] NVARCHAR(MAX)"), "{ddl}");
    // 非主键文本列仍可按原映射使用 NVARCHAR(MAX)
    assert!(ddl.contains("[label] NVARCHAR(MAX)"), "{ddl}");
    assert!(ddl.contains("PRIMARY KEY ([code])"), "{ddl}");

    // 带 schema 的限定表名进入 OBJECT_ID 名称
    let qualified =
        build_create_table_sql(ConnectionKind::Sqlserver, None, "dbo.codes_copy", &mapped).unwrap();
    assert!(
        qualified.starts_with("IF OBJECT_ID(N'[dbo].[codes_copy]', N'U') IS NULL BEGIN CREATE TABLE [dbo].[codes_copy] ("),
        "{qualified}"
    );
    assert!(
        qualified.contains("[code] NVARCHAR(450) NOT NULL"),
        "{qualified}"
    );

    // 二进制主键降级为 VARBINARY(450)
    let bin_src = DbTableStructure {
        columns: vec![col("key", "VARBINARY(MAX)", false, true)],
        ..src.clone()
    };
    let bin_mapped = map_structure_for_target(ConnectionKind::Sqlserver, &bin_src).unwrap();
    let bin_ddl =
        build_create_table_sql(ConnectionKind::Sqlserver, None, "bin_pk", &bin_mapped).unwrap();
    assert!(
        bin_ddl.contains("[key] VARBINARY(450) NOT NULL"),
        "{bin_ddl}"
    );
}

#[test]
fn mysql_text_primary_key_uses_bounded_varchar_and_other_engines_stay_valid() {
    let src = DbTableStructure {
        database: "main".into(),
        table: "docs".into(),
        columns: vec![
            col("slug", "TEXT", false, true),
            col("body", "LONGTEXT", true, false),
        ],
        indexes: vec![],
        foreign_keys: vec![],
        ddl: None,
    };
    for kind in [ConnectionKind::Mysql, ConnectionKind::Mariadb] {
        let mapped = map_structure_for_target(kind, &src).unwrap();
        let ddl = build_create_table_sql(kind, Some("app"), "docs_copy", &mapped).unwrap();
        assert!(
            ddl.starts_with("CREATE TABLE IF NOT EXISTS `app`.`docs_copy`"),
            "{ddl}"
        );
        assert!(ddl.contains("`slug` VARCHAR(255) NOT NULL"), "{ddl}");
        // 非主键文本列保留原映射
        assert!(ddl.contains("`body` LONGTEXT"), "{ddl}");
        assert!(ddl.contains("PRIMARY KEY (`slug`)"), "{ddl}");
    }

    // PostgreSQL：普通文本主键合法保留；JSON 主键无 btree 操作符类，降级为 TEXT
    let pg_src = DbTableStructure {
        columns: vec![
            col("slug", "TEXT", false, true),
            col("payload", "JSONB", true, false),
        ],
        ..src.clone()
    };
    let pg_mapped = map_structure_for_target(ConnectionKind::Postgres, &pg_src).unwrap();
    let pg_ddl =
        build_create_table_sql(ConnectionKind::Postgres, None, "docs_copy", &pg_mapped).unwrap();
    assert!(pg_ddl.contains("\"slug\" TEXT NOT NULL"), "{pg_ddl}");
    assert!(pg_ddl.contains("\"payload\" JSONB"), "{pg_ddl}");

    let pg_json_pk_src = DbTableStructure {
        columns: vec![col("payload", "JSONB", false, true)],
        ..src.clone()
    };
    let pg_json_pk = map_structure_for_target(ConnectionKind::Postgres, &pg_json_pk_src).unwrap();
    let pg_json_ddl =
        build_create_table_sql(ConnectionKind::Postgres, None, "json_pk", &pg_json_pk).unwrap();
    assert!(
        pg_json_ddl.contains("\"payload\" TEXT NOT NULL"),
        "{pg_json_ddl}"
    );
    assert!(!pg_json_ddl.contains("JSONB"), "{pg_json_ddl}");

    // SQLite 维持 IF NOT EXISTS 文本主键
    let sqlite_mapped = map_structure_for_target(ConnectionKind::Sqlite, &src).unwrap();
    let sqlite_ddl =
        build_create_table_sql(ConnectionKind::Sqlite, None, "docs_copy", &sqlite_mapped).unwrap();
    assert_eq!(
        sqlite_ddl,
        "CREATE TABLE IF NOT EXISTS \"docs_copy\" (\"slug\" TEXT NOT NULL, \"body\" TEXT, PRIMARY KEY (\"slug\"));"
    );

    // ClickHouse 主键列不使用 Nullable 类型
    let ch_mapped = map_structure_for_target(ConnectionKind::Clickhouse, &src).unwrap();
    let ch_ddl =
        build_create_table_sql(ConnectionKind::Clickhouse, None, "docs_copy", &ch_mapped).unwrap();
    assert!(ch_ddl.contains("ENGINE = MergeTree"), "{ch_ddl}");
    assert!(!ch_ddl.contains("Nullable"), "{ch_ddl}");
}

#[path = "sql_build_auto_create_tests.rs"]
mod auto_create_tests;
