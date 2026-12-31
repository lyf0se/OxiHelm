//! 流式导出通道回归测试（批次回调、截断标记、ClickHouse 分块解析）。

use crate::query_export::{
    build_oracle_export_page_sql, stream_query_export, ChStreamEvent, ClickHouseLineStream,
    ExportSink,
};
use chrono::Utc;
use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiResult};
use serde_json::Value as JsonValue;

fn sqlite_conn(path: &str) -> ConnectionSummary {
    ConnectionSummary {
        id: "export-test".into(),
        name: "export-test".into(),
        kind: ConnectionKind::Sqlite,
        env: oxihelm_types::EnvironmentTag::Dev,
        host: path.into(),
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
    }
}

#[derive(Default)]
struct CollectSink {
    columns: Vec<String>,
    batches: Vec<usize>,
    rows: Vec<Vec<JsonValue>>,
}

impl ExportSink for CollectSink {
    fn on_columns(&mut self, columns: &[String]) -> OxiResult<()> {
        self.columns = columns.to_vec();
        Ok(())
    }
    fn on_rows(&mut self, rows: &[Vec<JsonValue>]) -> OxiResult<()> {
        self.batches.push(rows.len());
        self.rows.extend(rows.iter().cloned());
        Ok(())
    }
}

#[tokio::test]
async fn test_sqlite_stream_export_batches_and_reports_truncation() {
    let path = std::env::temp_dir().join(format!(
        "oxihelm_stream_export_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);
                 WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1200)
                 INSERT INTO t SELECT x, 'v' || x FROM c;",
        )
        .unwrap();
    }
    let conn_info = sqlite_conn(&path.to_string_lossy());

    // 全量流式：1200 行分 3 批（512 + 512 + 176）
    let mut sink = CollectSink::default();
    let summary = stream_query_export(
        &conn_info,
        None,
        None,
        "SELECT id, name FROM t ORDER BY id",
        10_000,
        &mut sink,
    )
    .await
    .unwrap();
    assert_eq!(summary.row_count, 1200);
    assert!(!summary.truncated);
    assert_eq!(sink.columns, vec!["id", "name"]);
    assert_eq!(sink.rows.len(), 1200);
    assert_eq!(sink.batches, vec![512, 512, 176]);

    // 超过 max_rows 上限：截断标记必须透传
    let mut clipped = CollectSink::default();
    let summary = stream_query_export(
        &conn_info,
        None,
        None,
        "SELECT id FROM t ORDER BY id",
        3,
        &mut clipped,
    )
    .await
    .unwrap();
    assert_eq!(summary.row_count, 3);
    assert!(summary.truncated);
    assert_eq!(clipped.rows.len(), 3);

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_clickhouse_line_stream_handles_chunk_boundaries_and_utf8() {
    let payload = "[\"id\",\"name\"]\n[1,\"张三\"]\n[2,\"李四\"]\n";
    let bytes = payload.as_bytes();
    let mut parser = ClickHouseLineStream::new();
    let mut events = Vec::new();
    // 故意按 3 字节切块，跨越 UTF-8 多字节字符与行边界
    for chunk in bytes.chunks(3) {
        events.extend(parser.feed(chunk).unwrap());
    }
    events.extend(parser.finish().unwrap());
    assert_eq!(
        events[0],
        ChStreamEvent::Columns(vec!["id".into(), "name".into()])
    );
    assert_eq!(
        events[1],
        ChStreamEvent::Row(vec![serde_json::json!(1), serde_json::json!("张三")])
    );
    assert_eq!(
        events[2],
        ChStreamEvent::Row(vec![serde_json::json!(2), serde_json::json!("李四")])
    );
    assert_eq!(events.len(), 3);
}

#[test]
fn test_clickhouse_line_stream_nested_arrays_and_bracket_strings_across_chunks() {
    // 复现：分块恰好落在嵌套数组/含 ] 字符串的 `]` 后，旧实现会提前解析未完成行
    let payload = "[\"id\",\"meta\"]\n[1,[2,3],{\"k\":[4]}]\n[2,\"a]b\"]\n";
    let mut parser = ClickHouseLineStream::new();
    let mut events = Vec::new();
    // 逐字节喂入，覆盖所有可能的块边界
    for byte in payload.as_bytes() {
        events.extend(parser.feed(std::slice::from_ref(byte)).unwrap());
    }
    events.extend(parser.finish().unwrap());
    assert_eq!(
        events[0],
        ChStreamEvent::Columns(vec!["id".into(), "meta".into()])
    );
    assert_eq!(
        events[1],
        ChStreamEvent::Row(vec![
            serde_json::json!(1),
            serde_json::json!([2, 3]),
            serde_json::json!({"k": [4]})
        ])
    );
    assert_eq!(
        events[2],
        ChStreamEvent::Row(vec![serde_json::json!(2), serde_json::json!("a]b")])
    );
    assert_eq!(events.len(), 3);
}

#[test]
fn test_oracle_export_pages_apply_rownum_bounds_and_offset() {
    let page0 = build_oracle_export_page_sql("SELECT id FROM t ORDER BY id", 0, 1000);
    assert!(page0.contains("FROM (SELECT id FROM t ORDER BY id) OXHELM_INNER"));
    assert!(page0.contains("WHERE ROWNUM <= 1000"));
    assert!(page0.contains("WHERE OXHELM_EXPORT_RN_9F3A > 0"));
    let page2 = build_oracle_export_page_sql("SELECT id FROM t", 2000, 1);
    assert!(page2.contains("WHERE ROWNUM <= 2001"));
    assert!(page2.contains("WHERE OXHELM_EXPORT_RN_9F3A > 2000"));
    // 每页不再一次性请求全量行（分页大小 << 1_048_000）
    let page = build_oracle_export_page_sql("SELECT 1 FROM dual", 0, 1000);
    assert!(!page.contains("ROWNUM <= 1048000"));
}
