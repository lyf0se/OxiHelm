//! 诊断引擎（EXPLAIN 解析 / 会话监控 / 终止 SQL 构造）单元测试。

use super::*;

#[test]
fn test_sanitize_explain_target_sql_guardrails() {
    assert_eq!(
        sanitize_explain_target_sql("SELECT * FROM users WHERE id = 1;").unwrap(),
        "SELECT * FROM users WHERE id = 1"
    );
    assert_eq!(
        sanitize_explain_target_sql("/* top */ EXPLAIN FORMAT=JSON SELECT id FROM orders;")
            .unwrap(),
        "SELECT id FROM orders"
    );
    assert_eq!(
        sanitize_explain_target_sql(
            "EXPLAIN (FORMAT JSON) WITH cte AS (SELECT 1) SELECT * FROM cte"
        )
        .unwrap(),
        "WITH cte AS (SELECT 1) SELECT * FROM cte"
    );
    // 禁止 EXPLAIN ANALYZE
    assert!(sanitize_explain_target_sql("EXPLAIN ANALYZE SELECT * FROM users").is_err());
    assert!(
        sanitize_explain_target_sql("EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM users").is_err()
    );
    // 禁止写操作与多语句拼接
    assert!(sanitize_explain_target_sql("DELETE FROM users WHERE id = 1").is_err());
    assert!(sanitize_explain_target_sql("SELECT 1; DROP TABLE users").is_err());
    // 引号内的分号必须允许
    assert!(sanitize_explain_target_sql("SELECT * FROM users WHERE tag = 'a;b'").is_ok());
}

#[test]
fn test_parse_mysql_explain_json_full_scan_and_filesort() {
    let sample = r#"{
      "query_block": {
        "select_id": 1,
        "cost_info": { "query_cost": "18450.25" },
        "ordering_operation": {
          "using_temporary_table": true,
          "using_filesort": true,
          "nested_loop": [
            {
              "table": {
                "table_name": "orders",
                "access_type": "ALL",
                "rows_examined_per_scan": 52000,
                "filtered": "10.00",
                "cost_info": { "read_cost": "12000.00", "eval_cost": "5200.00" },
                "attached_condition": "(`orders`.`status` = 'pending')"
              }
            },
            {
              "table": {
                "table_name": "users",
                "access_type": "eq_ref",
                "possible_keys": ["PRIMARY"],
                "key": "PRIMARY",
                "rows_examined_per_scan": 1,
                "using_index": true
              }
            }
          ]
        }
      }
    }"#;

    let res = parse_mysql_explain_json(sample, "EXPLAIN FORMAT=JSON SELECT ...", 12).unwrap();
    assert_eq!(res.engine, "mysql");
    assert!(res.has_full_table_scan);
    assert!(res.has_high_rows);
    assert_eq!(res.estimated_rows, Some(52_000));
    assert_eq!(res.involved_tables, vec!["orders", "users"]);
    assert!(res.warnings.iter().any(|w| w.contains("全表扫描")));
    assert!(res.warnings.iter().any(|w| w.contains("Using filesort")));
    assert!(res.warnings.iter().any(|w| w.contains("Using temporary")));
}

#[test]
fn test_parse_postgres_explain_json_tree() {
    let sample: JsonValue = serde_json::json!([
      {
        "Plan": {
          "Node Type": "Sort",
          "Total Cost": 2345.67,
          "Plan Rows": 15000,
          "Sort Key": ["created_at DESC"],
          "Plans": [
            {
              "Node Type": "Seq Scan",
              "Relation Name": "audit_logs",
              "Alias": "a",
              "Startup Cost": 0.0,
              "Total Cost": 1800.0,
              "Plan Rows": 15000,
              "Filter": "(level = 'ERROR'::text)"
            }
          ]
        }
      }
    ]);

    let res = parse_postgres_explain_json(&sample, "EXPLAIN (FORMAT JSON) ...", 8).unwrap();
    assert_eq!(res.engine, "postgres");
    assert!(res.has_full_table_scan);
    assert!(res.has_high_rows);
    assert_eq!(res.involved_tables, vec!["audit_logs"]);
    assert_eq!(res.nodes.len(), 1);
    assert_eq!(res.nodes[0].children.len(), 1);
    assert!(res.nodes[0].children[0].is_full_table_scan);
    assert_eq!(
        res.nodes[0].children[0].filter_condition.as_deref(),
        Some("(level = 'ERROR'::text)")
    );
}

#[test]
fn test_parse_sqlite_explain_rows_hierarchy() {
    let query_res = DbQueryResult {
        columns: vec![
            "id".to_string(),
            "parent".to_string(),
            "notused".to_string(),
            "detail".to_string(),
        ],
        rows: vec![
            vec![
                serde_json::json!(2),
                serde_json::json!(0),
                serde_json::json!(0),
                serde_json::json!("SCAN orders"),
            ],
            vec![
                serde_json::json!(4),
                serde_json::json!(0),
                serde_json::json!(0),
                serde_json::json!("SEARCH users USING INTEGER PRIMARY KEY (rowid=?)"),
            ],
            vec![
                serde_json::json!(9),
                serde_json::json!(0),
                serde_json::json!(0),
                serde_json::json!("USE TEMP B-TREE FOR ORDER BY"),
            ],
        ],
        affected_rows: 0,
        elapsed_ms: 2,
        truncated: false,
        message: String::new(),
    };

    let res = parse_sqlite_explain_rows(&query_res, "EXPLAIN QUERY PLAN ...", 2);
    assert_eq!(res.engine, "sqlite");
    assert!(res.has_full_table_scan);
    assert_eq!(res.involved_tables, vec!["orders", "users"]);
    assert_eq!(res.nodes.len(), 3);
    assert!(res.nodes[0].is_full_table_scan);
    assert!(!res.nodes[1].is_full_table_scan);
    assert_eq!(res.nodes[1].index_name.as_deref(), Some("PRIMARY KEY"));
    assert!(res.warnings.iter().any(|w| w.contains("临时 B-Tree")));
}

#[tokio::test]
async fn test_clickhouse_kill_session_dispatch() {
    use oxihelm_types::{DbSslMode, EnvironmentTag};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = stream.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let body = req
            .split_once("\r\n\r\n")
            .map(|(_, body)| body.to_string())
            .unwrap_or_default();
        let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        body
    });

    let conn = ConnectionSummary {
        id: "ch-kill-test".to_string(),
        name: "local_ch".to_string(),
        kind: ConnectionKind::Clickhouse,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".to_string(),
        port,
        username: Some("default".to_string()),
        database: Some("analytics".to_string()),
        color: None,
        notes: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: false,
        ssh_tunnel_connection_id: None,
        ssl_mode: Some(DbSslMode::Disabled),
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };

    let res = kill_session(&conn, None, "oxihelm_1a2b3c4d", false)
        .await
        .unwrap();
    assert_eq!(res.session_id, "oxihelm_1a2b3c4d");
    assert!(res.query_only);
    assert_eq!(
        res.executed_sql,
        "KILL QUERY WHERE query_id = 'oxihelm_1a2b3c4d'"
    );
    assert!(res.message.contains("KILL QUERY"));
    assert_eq!(
        server.await.unwrap(),
        "KILL QUERY WHERE query_id = 'oxihelm_1a2b3c4d'"
    );
}

#[tokio::test]
async fn test_sqlite_real_explain_e2e() {
    let db_path = std::env::temp_dir().join(format!(
        "oxihelm_explain_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let path_str = db_path.to_string_lossy().to_string();

    crate::sqlite::execute_query(
        path_str.clone(),
        "CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT, price REAL); \
         CREATE INDEX idx_items_code ON items(code);"
            .to_string(),
    )
    .await
    .unwrap();

    let conn = ConnectionSummary {
        id: "c-sqlite".to_string(),
        name: "local_sqlite".to_string(),
        kind: ConnectionKind::Sqlite,
        env: oxihelm_types::EnvironmentTag::Dev,
        host: path_str.clone(),
        port: 0,
        username: None,
        database: None,
        color: None,
        notes: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: false,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };

    // 1. 无索引过滤 -> 必须识别全表扫描
    let fts = explain_sql(&conn, None, None, "SELECT * FROM items WHERE price > 10")
        .await
        .unwrap();
    assert!(fts.has_full_table_scan);
    assert_eq!(fts.involved_tables, vec!["items"]);

    // 2. 命中索引 -> 不应标为全表扫描
    let idx = explain_sql(&conn, None, None, "SELECT * FROM items WHERE code = 'A1'")
        .await
        .unwrap();
    assert!(!idx.has_full_table_scan);
    assert!(idx
        .nodes
        .iter()
        .any(|n| n.index_name.as_deref() == Some("idx_items_code")));

    let _ = std::fs::remove_file(&db_path);
}
