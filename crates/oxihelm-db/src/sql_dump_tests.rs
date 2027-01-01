//! SQL 转储格式化 / 方言分页 / SQLite BLOB 往返回归测试。

use crate::sql_dump::{
    build_order_by, build_page_select, dump_sql_file, format_dump_value, quote_ident, quote_table,
    snapshot_begin_sql, snapshot_end_sql, snapshot_supported, table_uses_identity_insert, DumpCell,
};
use chrono::Utc;
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbDumpSqlInput, DbImportSqlInput, EnvironmentTag,
};
use serde_json::Value as JsonValue;
use std::fs;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

#[test]
fn test_binary_hex_literals_and_placeholder_not_null() {
    let bytes = DumpCell::Bytes(vec![0x00, 0xff, 0x10, 0xde, 0xad, 0xbe, 0xef]);
    assert_eq!(
        format_dump_value(ConnectionKind::Sqlite, &bytes),
        "X'00ff10deadbeef'"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Mysql, &bytes),
        "X'00ff10deadbeef'"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Postgres, &bytes),
        "'\\x00ff10deadbeef'::bytea"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Sqlserver, &bytes),
        "0x00ff10deadbeef"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Clickhouse, &bytes),
        "unhex('00ff10deadbeef')"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Oracle, &bytes),
        "HEXTORAW('00ff10deadbeef')"
    );
    // 历史缺陷回归：展示占位符文本绝不能被静默写成 NULL
    let placeholder = DumpCell::Text("<BINARY 4 bytes>".into());
    assert_eq!(
        format_dump_value(ConnectionKind::Sqlite, &placeholder),
        "'<BINARY 4 bytes>'"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Sqlite, &DumpCell::Null),
        "NULL"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Sqlserver, &DumpCell::Bool(true)),
        "1"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Postgres, &DumpCell::Bool(false)),
        "FALSE"
    );
    assert_eq!(
        format_dump_value(ConnectionKind::Mysql, &DumpCell::Text("O'Reilly".into())),
        "'O''Reilly'"
    );
}

#[test]
fn test_dialect_pagination_and_snapshot_sql() {
    // 所有方言分页必须携带稳定 ORDER BY（不得再用无法区分行的 ORDER BY (SELECT NULL)）
    let mssql = build_page_select(
        ConnectionKind::Sqlserver,
        "[dbo].[orders]",
        "[id]",
        500,
        500,
    );
    assert!(mssql.contains("ORDER BY [id] OFFSET 500 ROWS FETCH NEXT 500 ROWS ONLY"));
    assert!(!mssql.contains("(SELECT NULL)"));
    assert!(!mssql.contains("LIMIT"));
    let oracle = build_page_select(ConnectionKind::Oracle, "\"ORDERS\"", "\"ID\"", 0, 500);
    assert_eq!(
        oracle,
        "SELECT * FROM \"ORDERS\" ORDER BY \"ID\" OFFSET 0 ROWS FETCH NEXT 500 ROWS ONLY"
    );
    for kind in [
        ConnectionKind::Mysql,
        ConnectionKind::Postgres,
        ConnectionKind::Sqlite,
        ConnectionKind::Clickhouse,
    ] {
        let sql = build_page_select(kind, "\"t\"", "\"id\"", 500, 500);
        assert!(
            sql.contains("ORDER BY \"id\"") && sql.contains("LIMIT 500 OFFSET 500"),
            "{kind:?} -> {sql}"
        );
    }
    // 快照事务能力矩阵：除 ClickHouse（无事务）外全部引擎开启一致性快照，单一真相 snapshot_supported
    assert!(snapshot_begin_sql(ConnectionKind::Mysql)
        .unwrap()
        .contains("WITH CONSISTENT SNAPSHOT"));
    assert!(snapshot_begin_sql(ConnectionKind::Mariadb)
        .unwrap()
        .contains("WITH CONSISTENT SNAPSHOT"));
    assert!(snapshot_begin_sql(ConnectionKind::Postgres)
        .unwrap()
        .contains("REPEATABLE READ READ ONLY"));
    assert_eq!(
        snapshot_begin_sql(ConnectionKind::Sqlite),
        Some("BEGIN DEFERRED")
    );
    assert!(snapshot_begin_sql(ConnectionKind::Sqlserver)
        .unwrap()
        .contains("REPEATABLE READ"));
    assert!(snapshot_begin_sql(ConnectionKind::Oracle)
        .unwrap()
        .contains("READ ONLY"));
    assert_eq!(snapshot_begin_sql(ConnectionKind::Clickhouse), None);
    for kind in [
        ConnectionKind::Mysql,
        ConnectionKind::Mariadb,
        ConnectionKind::Postgres,
        ConnectionKind::Sqlite,
        ConnectionKind::Sqlserver,
        ConnectionKind::Oracle,
    ] {
        assert!(snapshot_supported(kind), "{kind:?} 应支持快照");
        assert_eq!(snapshot_end_sql(kind), "COMMIT");
    }
    assert!(!snapshot_supported(ConnectionKind::Clickhouse));
    assert_eq!(snapshot_end_sql(ConnectionKind::Clickhouse), "ROLLBACK");
}

#[test]
fn test_order_by_prefers_primary_key_and_identity_detection() {
    let col =
        |name: &str, data_type: &str, pk: bool, extra: Option<&str>| oxihelm_types::DbColumnMeta {
            name: name.into(),
            data_type: data_type.into(),
            nullable: false,
            is_primary_key: pk,
            default_value: None,
            extra: extra.map(str::to_string),
            comment: None,
        };
    let pk_cols = vec![
        col("id", "BIGINT", true, None),
        col("tenant_id", "BIGINT", true, None),
        col("name", "TEXT", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Postgres, &pk_cols),
        "\"id\", \"tenant_id\""
    );
    assert_eq!(
        build_order_by(ConnectionKind::Sqlserver, &pk_cols),
        "[id], [tenant_id]"
    );
    let no_pk = vec![
        col("id", "INT", false, None),
        col("tenant_id", "INT", false, None),
        col("name", "VARCHAR(50)", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Mysql, &no_pk),
        "`id`, `tenant_id`, `name`"
    );
    assert_eq!(build_order_by(ConnectionKind::Sqlite, &[]), "rowid");

    // 不可排序类型（JSON/XML/LOB/text/geometry 等）必须从天然排序键中剔除
    let pg_mixed = vec![
        col("payload", "json", false, None),
        col("id", "integer", false, None),
        col("doc", "xml", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Postgres, &pg_mixed),
        "\"id\""
    );
    let oracle_mixed = vec![
        col("body", "CLOB", false, None),
        col("rawdoc", "BLOB", false, None),
        col("id", "NUMBER(10)", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Oracle, &oracle_mixed),
        "\"id\""
    );
    let mssql_mixed = vec![
        col("note", "ntext", false, None),
        col("doc", "xml", false, None),
        col("shape", "geometry", false, None),
        col("area", "geography", false, None),
        col("id", "int", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Sqlserver, &mssql_mixed),
        "[id]"
    );

    // 全部不可排序：必须生成合法且有序的替代排序键，绝不能省略 ORDER BY 或退回无序分页
    let only_unsortable = vec![
        col("payload", "json", false, None),
        col("doc", "xml", false, None),
    ];
    let pg_order = build_order_by(ConnectionKind::Postgres, &only_unsortable);
    assert_eq!(pg_order, "CAST(\"payload\" AS text), CAST(\"doc\" AS text)");
    let pg_sql = build_page_select(ConnectionKind::Postgres, "\"t\"", &pg_order, 0, 500);
    assert!(pg_sql.contains("ORDER BY CAST(\"payload\" AS text)"));
    assert!(pg_sql.contains("LIMIT 500 OFFSET 0"));

    // Oracle 全 LOB 表使用 ROWID 物理行号兜底
    let oracle_lobs = vec![
        col("body", "CLOB", false, None),
        col("rawdoc", "BLOB", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Oracle, &oracle_lobs),
        "ROWID"
    );
    let oracle_sql = build_page_select(ConnectionKind::Oracle, "\"T\"", "ROWID", 0, 500);
    assert!(oracle_sql.contains("ORDER BY ROWID OFFSET 0 ROWS FETCH NEXT 500 ROWS ONLY"));

    // SQL Server 全不可排序列：使用可排序表达式，OFFSET/FETCH 语法始终带 ORDER BY
    let mssql_unsortable = vec![
        col("shape", "geometry", false, None),
        col("area", "geography", false, None),
        col("doc", "xml", false, None),
        col("note", "ntext", false, None),
    ];
    let mssql_order = build_order_by(ConnectionKind::Sqlserver, &mssql_unsortable);
    assert!(mssql_order.contains("[shape].STAsBinary()"));
    assert!(mssql_order.contains("[area].STAsBinary()"));
    assert!(mssql_order.contains("CAST([doc] AS nvarchar(max))"));
    assert!(mssql_order.contains("CAST([note] AS varbinary(max))"));
    let mssql_sql = build_page_select(
        ConnectionKind::Sqlserver,
        "[dbo].[t]",
        &mssql_order,
        500,
        500,
    );
    assert!(mssql_sql.contains("ORDER BY [shape].STAsBinary()"));
    assert!(mssql_sql.contains("OFFSET 500 ROWS FETCH NEXT 500 ROWS ONLY"));
    // 即使调用方传入空排序键，SQL Server 也绝不能生成缺 ORDER BY 的非法 OFFSET 语句
    let defensive_sql = build_page_select(ConnectionKind::Sqlserver, "[dbo].[t]", "", 0, 500);
    assert!(defensive_sql.contains("ORDER BY (SELECT NULL) OFFSET 0 ROWS"));

    // MySQL 全 JSON/几何表使用 CAST/ST_AsBinary 表达式
    let mysql_unsortable = vec![
        col("payload", "json", false, None),
        col("shape", "geometry", false, None),
    ];
    assert_eq!(
        build_order_by(ConnectionKind::Mysql, &mysql_unsortable),
        "CAST(`payload` AS CHAR), ST_AsBinary(`shape`)"
    );

    assert!(table_uses_identity_insert(
        ConnectionKind::Sqlserver,
        &[col("id", "BIGINT", true, Some("IDENTITY"))]
    ));
    assert!(!table_uses_identity_insert(
        ConnectionKind::Sqlserver,
        &[col("id", "BIGINT", true, None)]
    ));
    assert!(!table_uses_identity_insert(
        ConnectionKind::Postgres,
        &[col("id", "BIGINT", true, Some("IDENTITY"))]
    ));
}

#[test]
fn test_identifier_quoting_by_dialect() {
    assert_eq!(quote_ident(ConnectionKind::Mysql, "a`b"), "`a``b`");
    assert_eq!(quote_ident(ConnectionKind::Sqlserver, "a]b"), "[a]]b]");
    assert_eq!(
        quote_table(ConnectionKind::Mysql, Some("shop"), "orders"),
        "`shop`.`orders`"
    );
    assert_eq!(
        quote_table(ConnectionKind::Sqlserver, None, "dbo.orders"),
        "[dbo].[orders]"
    );
    assert_eq!(
        quote_table(ConnectionKind::Postgres, None, "public.orders"),
        "\"public\".\"orders\""
    );
    assert_eq!(
        quote_table(ConnectionKind::Oracle, None, "ORDERS"),
        "\"ORDERS\""
    );
    let _ = EnvironmentTag::Dev;
    let _ = JsonValue::Null;
}

#[tokio::test]
async fn test_sqlite_blob_dump_and_import_roundtrip_bytes_exact() {
    let _serial = crate::multi_query::SESSION_TEST_SERIAL.lock().await;
    let base = std::env::temp_dir().join(format!(
        "oxihelm_sql_dump_blob_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let src_db = base.with_extension("src.db");
    let dst_db = base.with_extension("dst.db");
    let dump_file = base.with_extension("sql");

    let mk_conn = |p: &std::path::Path| ConnectionSummary {
        id: "dump-sqlite".into(),
        name: "test".into(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: p.to_string_lossy().to_string(),
        port: 0,
        username: None,
        database: Some("main".into()),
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
    };

    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB, note TEXT);
                 INSERT INTO blobs VALUES (1, X'00ff10deadbeef', 'a''b\nline2');
                 INSERT INTO blobs VALUES (2, X'', NULL);",
        )
        .unwrap();
    }

    let src_conn = mk_conn(&src_db);
    let cancel = Arc::new(AtomicBool::new(false));
    let res = dump_sql_file(
        &src_conn,
        None,
        &DbDumpSqlInput {
            connection_id: src_conn.id.clone(),
            database: Some("main".into()),
            tables: vec![],
            output_path: dump_file.to_string_lossy().to_string(),
            include_schema: true,
            include_data: true,
            drop_if_exists: true,
        },
        "dump-blob",
        cancel.clone(),
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(res.tables_exported, 1);
    assert_eq!(res.rows_exported, 2);
    let sql_text = std::fs::read_to_string(&dump_file).unwrap();
    assert!(
        sql_text.contains("X'00ff10deadbeef'"),
        "转储必须输出真实 BLOB 十六进制字面量，而不是 NULL:\n{sql_text}"
    );
    assert!(!sql_text.contains("<BLOB"));
    assert!(!sql_text.contains("<BINARY"));

    let dst_conn = mk_conn(&dst_db);
    let import = crate::sql_io::import_sql_file(
        &dst_conn,
        None,
        &oxihelm_types::DbImportSqlInput {
            connection_id: dst_conn.id.clone(),
            database: Some("main".into()),
            file_path: dump_file.to_string_lossy().to_string(),
            continue_on_error: false,
            confirmed: true,
            confirm_phrase: None,
        },
        "imp-blob",
        cancel,
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(import.failed_count, 0);

    let conn = rusqlite::Connection::open(&dst_db).unwrap();
    let payload: Vec<u8> = conn
        .query_row("SELECT payload FROM blobs WHERE id = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(payload, vec![0x00, 0xff, 0x10, 0xde, 0xad, 0xbe, 0xef]);
    let note: String = conn
        .query_row("SELECT note FROM blobs WHERE id = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(note, "a'b\nline2");
    let empty_payload: Vec<u8> = conn
        .query_row("SELECT payload FROM blobs WHERE id = 2", [], |r| r.get(0))
        .unwrap();
    assert!(empty_payload.is_empty());
    let null_note: Option<String> = conn
        .query_row("SELECT note FROM blobs WHERE id = 2", [], |r| r.get(0))
        .unwrap();
    assert!(null_note.is_none());

    let _ = fs::remove_file(src_db);
    let _ = fs::remove_file(dst_db);
    let _ = fs::remove_file(dump_file);
}

#[tokio::test]
async fn test_multi_page_dump_over_500_rows_stable_no_duplicate_or_missing() {
    let _serial = crate::multi_query::SESSION_TEST_SERIAL.lock().await;
    let base = std::env::temp_dir().join(format!(
        "oxihelm_sql_dump_pages_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let src_db = base.with_extension("src.db");
    let dst_db = base.with_extension("dst.db");
    let dump_file = base.with_extension("sql");

    // 故意乱序写入 1200 行（跨 3 个 500 行分页）
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE big (id INTEGER PRIMARY KEY, val TEXT);
             WITH RECURSIVE cnt(x) AS (SELECT 1200 UNION ALL SELECT x - 1 FROM cnt WHERE x > 1)
             INSERT INTO big SELECT x, 'row-' || x FROM cnt;",
        )
        .unwrap();
    }
    let mk_conn = |p: &std::path::Path| ConnectionSummary {
        id: "dump-pages".into(),
        name: "pages".into(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: p.to_string_lossy().to_string(),
        port: 0,
        username: None,
        database: Some("main".into()),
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
    };
    let src_conn = mk_conn(&src_db);
    let cancel = Arc::new(AtomicBool::new(false));
    let res = dump_sql_file(
        &src_conn,
        None,
        &DbDumpSqlInput {
            connection_id: src_conn.id.clone(),
            database: Some("main".into()),
            tables: vec![],
            output_path: dump_file.to_string_lossy().to_string(),
            include_schema: true,
            include_data: true,
            drop_if_exists: true,
        },
        "dump-pages",
        cancel.clone(),
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(res.rows_exported, 1200);
    let sql_text = std::fs::read_to_string(&dump_file).unwrap();
    assert!(sql_text.contains("CREATE TABLE"), "应包含建表 DDL");
    assert!(sql_text.contains("row-1") && sql_text.contains("row-1200"));

    let dst_conn = mk_conn(&dst_db);
    let imp = crate::sql_io::import_sql_file(
        &dst_conn,
        None,
        &DbImportSqlInput {
            connection_id: dst_conn.id.clone(),
            database: Some("main".into()),
            file_path: dump_file.to_string_lossy().to_string(),
            continue_on_error: false,
            confirmed: true,
            confirm_phrase: None,
        },
        "imp-pages",
        cancel,
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(imp.failed_count, 0);
    let conn = rusqlite::Connection::open(&dst_db).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM big", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1200, "跨页转储不得重复或漏行");
    let distinct: i64 = conn
        .query_row("SELECT COUNT(DISTINCT id) FROM big", [], |r| r.get(0))
        .unwrap();
    assert_eq!(distinct, 1200);
    let min: i64 = conn
        .query_row("SELECT MIN(id) FROM big", [], |r| r.get(0))
        .unwrap();
    let max: i64 = conn
        .query_row("SELECT MAX(id) FROM big", [], |r| r.get(0))
        .unwrap();
    assert_eq!((min, max), (1, 1200));
    let sample: String = conn
        .query_row("SELECT val FROM big WHERE id = 777", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sample, "row-777");

    let _ = fs::remove_file(src_db);
    let _ = fs::remove_file(dst_db);
    let _ = fs::remove_file(dump_file);
}
