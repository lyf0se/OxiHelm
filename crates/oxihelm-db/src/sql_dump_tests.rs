//! SQL 转储格式化 / 方言分页 / SQLite BLOB 往返回归测试。

use crate::sql_dump::{
    build_page_select, dump_sql_file, format_dump_value, quote_ident, quote_table,
    snapshot_begin_sql, snapshot_end_sql, DumpCell,
};
use chrono::Utc;
use oxihelm_types::{ConnectionKind, ConnectionSummary, DbDumpSqlInput, EnvironmentTag};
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
    let mssql = build_page_select(ConnectionKind::Sqlserver, "[dbo].[orders]", 500, 500);
    assert!(mssql.contains("ORDER BY (SELECT NULL) OFFSET 500 ROWS FETCH NEXT 500 ROWS ONLY"));
    assert!(!mssql.contains("LIMIT"));
    let oracle = build_page_select(ConnectionKind::Oracle, "\"ORDERS\"", 0, 500);
    assert_eq!(
        oracle,
        "SELECT * FROM \"ORDERS\" OFFSET 0 ROWS FETCH NEXT 500 ROWS ONLY"
    );
    for kind in [
        ConnectionKind::Mysql,
        ConnectionKind::Postgres,
        ConnectionKind::Sqlite,
        ConnectionKind::Clickhouse,
    ] {
        let sql = build_page_select(kind, "\"t\"", 500, 500);
        assert!(sql.contains("LIMIT 500 OFFSET 500"), "{kind:?} -> {sql}");
    }
    assert!(snapshot_begin_sql(ConnectionKind::Mysql)
        .unwrap()
        .contains("WITH CONSISTENT SNAPSHOT"));
    assert!(snapshot_begin_sql(ConnectionKind::Postgres)
        .unwrap()
        .contains("REPEATABLE READ READ ONLY"));
    assert!(snapshot_begin_sql(ConnectionKind::Sqlserver).is_none());
    assert_eq!(snapshot_end_sql(ConnectionKind::Postgres), "COMMIT");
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
