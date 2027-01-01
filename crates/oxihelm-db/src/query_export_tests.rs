//! 流式导出通道回归测试（批次回调、截断标记、ClickHouse 分块解析）。

use crate::oracle_export::{
    fetched_batch_has_more, initial_batch_has_more, pump_oracle_cursor, OracleBatchFuture,
    OracleCursorBatch, OracleCursorSource, ORACLE_INITIAL_PREFETCH_ROWS,
};
use crate::query_export::{
    stream_query_export, ChStreamEvent, ClickHouseLineStream, ExportCell, ExportSink,
};
use chrono::Utc;
use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiResult};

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
    rows: Vec<Vec<ExportCell>>,
}

impl ExportSink for CollectSink {
    fn on_columns(&mut self, columns: &[String]) -> OxiResult<()> {
        self.columns = columns.to_vec();
        Ok(())
    }
    fn on_rows(&mut self, rows: &[Vec<ExportCell>]) -> OxiResult<()> {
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

struct FakeOracleCursor {
    batches: Vec<OracleCursorBatch>,
    fetch_sizes: Vec<u32>,
}

impl OracleCursorSource for FakeOracleCursor {
    fn next_batch(&mut self, fetch_size: u32) -> OracleBatchFuture<'_> {
        self.fetch_sizes.push(fetch_size);
        let batch = if self.batches.is_empty() {
            OracleCursorBatch {
                columns: Vec::new(),
                rows: Vec::new(),
                has_more: false,
            }
        } else {
            self.batches.remove(0)
        };
        Box::pin(async move { Ok(batch) })
    }
}

fn oracle_batch(ids: std::ops::Range<i64>, has_more: bool) -> OracleCursorBatch {
    OracleCursorBatch {
        columns: vec!["id".into()],
        rows: ids
            .map(|id| vec![ExportCell::Json(serde_json::json!(id))])
            .collect(),
        has_more,
    }
}

#[tokio::test]
async fn test_oracle_cursor_streams_sequentially_and_truncates_with_exact_boundary_probe() {
    let mut cursor = FakeOracleCursor {
        batches: vec![
            oracle_batch(1..4, true),
            oracle_batch(4..7, true),
            oracle_batch(7..10, false),
        ],
        fetch_sizes: Vec::new(),
    };
    let mut sink = CollectSink::default();
    let summary = pump_oracle_cursor(&mut cursor, 5, &mut sink).await.unwrap();
    assert_eq!(sink.columns, vec!["id"]);
    assert_eq!(summary.row_count, 5);
    assert!(summary.truncated, "超过上限应标记截断");
    assert_eq!(sink.rows.len(), 5);
    // 按游标顺序消费 2 批（第二批超限行即停止），剩余批次不再继续消费
    assert_eq!(cursor.fetch_sizes.len(), 2);
    assert_eq!(cursor.batches.len(), 1, "剩余批次不应被继续消费");

    // 恰好达到上限且下一批仍有行：探测下一批确认截断
    let mut exact_with_more = FakeOracleCursor {
        batches: vec![oracle_batch(1..4, true), oracle_batch(4..7, false)],
        fetch_sizes: Vec::new(),
    };
    let mut sink_exact = CollectSink::default();
    let summary = pump_oracle_cursor(&mut exact_with_more, 3, &mut sink_exact)
        .await
        .unwrap();
    assert_eq!(summary.row_count, 3);
    assert!(summary.truncated);
    assert_eq!(exact_with_more.fetch_sizes.len(), 2);
    assert_eq!(sink_exact.rows.len(), 3);

    // 恰好达到上限但下一批为空（游标实际结束）：不得误报截断
    let mut exact_at_end = FakeOracleCursor {
        batches: vec![oracle_batch(1..4, true), oracle_batch(4..4, false)],
        fetch_sizes: Vec::new(),
    };
    let mut sink_end = CollectSink::default();
    let summary = pump_oracle_cursor(&mut exact_at_end, 3, &mut sink_end)
        .await
        .unwrap();
    assert_eq!(summary.row_count, 3);
    assert!(!summary.truncated);
    assert_eq!(exact_at_end.fetch_sizes.len(), 2);

    // 不足上限且 has_more=false：完整读取、不截断
    let mut small = FakeOracleCursor {
        batches: vec![oracle_batch(1..3, false)],
        fetch_sizes: Vec::new(),
    };
    let mut sink_small = CollectSink::default();
    let summary = pump_oracle_cursor(&mut small, 10, &mut sink_small)
        .await
        .unwrap();
    assert_eq!(summary.row_count, 2);
    assert!(!summary.truncated);
    assert_eq!(small.fetch_sizes.len(), 1);
}

#[test]
fn test_oracle_real_adapter_has_more_detection_ignores_hardcoded_false() {
    // 复现 oracle-rs 0.1.7 初始查询硬编码 has_more_rows=false、固定预取 100 行：
    // 首批 100 行 + 非零 cursor_id 必须判定仍可能有更多行，触发后续 fetch_more，避免静默截断。
    assert_eq!(ORACLE_INITIAL_PREFETCH_ROWS, 100);
    assert!(
        initial_batch_has_more(false, 100, 7),
        "满 100 行且存在游标句柄时即使 has_more_rows=false 也必须继续 fetch_more"
    );
    assert!(initial_batch_has_more(false, 100, 1));
    assert!(!initial_batch_has_more(false, 99, 7));
    assert!(!initial_batch_has_more(false, 100, 0));
    assert!(initial_batch_has_more(true, 10, 0));
    assert!(!initial_batch_has_more(false, 0, 0));

    // fetch_more 批次：返回行数达到请求数（满批）即继续；不足一批视为游标结束
    assert!(fetched_batch_has_more(false, 1000, 1000));
    assert!(fetched_batch_has_more(true, 10, 1000));
    assert!(!fetched_batch_has_more(false, 50, 1000));
    assert!(!fetched_batch_has_more(false, 0, 1000));
    assert!(!fetched_batch_has_more(true, 0, 1000));
}

#[tokio::test]
async fn test_oracle_adapter_detection_streams_past_initial_100_rows() {
    // 用真实适配判定函数驱动假游标：首批 100 行 + hardcoded has_more=false + cursor_id=7
    let initial_has_more = initial_batch_has_more(false, ORACLE_INITIAL_PREFETCH_ROWS, 7);
    let mut cursor = FakeOracleCursor {
        batches: vec![
            oracle_batch(1..101, initial_has_more),
            oracle_batch(101..151, fetched_batch_has_more(false, 50, 1000)),
        ],
        fetch_sizes: Vec::new(),
    };
    let mut sink = CollectSink::default();
    let summary = pump_oracle_cursor(&mut cursor, 1000, &mut sink)
        .await
        .unwrap();
    assert_eq!(summary.row_count, 150, "超过首批 100 行的数据不得静默丢失");
    assert!(!summary.truncated);
    assert_eq!(sink.rows.len(), 150);
    assert_eq!(cursor.fetch_sizes.len(), 2, "首批后必须继续 fetch_more");
}

#[test]
fn sqlserver_binary_cells_are_tagged_for_lossless_placeholder_detection() {
    use crate::sqlserver::tds_column_to_json;
    use serde_json::json;
    use tiberius::ColumnData;

    // 空二进制 / ≤32 字节小二进制 / >32 字节截断二进制都必须带 (N B) 标注
    assert_eq!(
        tds_column_to_json(&ColumnData::Binary(Some(Vec::new().into()))),
        json!("0x (0 B)")
    );
    assert_eq!(
        tds_column_to_json(&ColumnData::Binary(Some(
            vec![0xDE, 0xAD, 0xBE, 0xEF].into()
        ))),
        json!("0xDEADBEEF (4 B)")
    );
    let big = vec![0xABu8; 40];
    let rendered = tds_column_to_json(&ColumnData::Binary(Some(big.into())));
    let text = rendered.as_str().unwrap();
    assert!(text.starts_with("0xABAB"), "{text}");
    assert!(text.ends_with("... (40 B)"), "{text}");
}
