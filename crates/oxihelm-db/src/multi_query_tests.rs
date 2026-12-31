//! 原生多结果集与手动事务会话回归测试。

use crate::multi_query::{
    active_session_count, begin_session, clear_all_sessions, end_session, exec_in_session,
    pg_text_to_json, split_sql_simple, MAX_TX_SESSIONS,
};
use chrono::Utc;
use oxihelm_types::{ConnectionKind, ConnectionSummary, EnvironmentTag, OxiError};
use serde_json::Value as JsonValue;

fn sqlite_conn(path: &str) -> ConnectionSummary {
    ConnectionSummary {
        id: "tx-test-conn".into(),
        name: "tx-test".into(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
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

#[test]
fn test_pg_null_vs_empty_string_preserved() {
    assert!(pg_text_to_json(None).is_null());
    assert_eq!(pg_text_to_json(Some("")), JsonValue::String(String::new()));
    assert_ne!(pg_text_to_json(Some("")), JsonValue::Null);
    assert_eq!(
        pg_text_to_json(Some("abc")),
        JsonValue::String("abc".into())
    );
}

#[test]
fn test_split_sql_simple_reuses_lexer() {
    let parts = split_sql_simple(
            "SELECT 'a;b' AS x; -- comment;\nSELECT 2; CREATE FUNCTION f() AS $$ SELECT 1; $$ LANGUAGE sql;",
        );
    assert_eq!(parts.len(), 3);
    assert!(parts[2].contains("SELECT 1; $$"));
}

#[tokio::test]
async fn test_sqlite_tx_multi_result_sets_and_session_cap_and_cleanup() {
    let _serial = crate::multi_query::SESSION_TEST_SERIAL.lock().await;
    let base = std::env::temp_dir().join(format!(
        "oxihelm_tx_multi_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&base).unwrap();

    // 1) 事务内返回全部结果集，并保留 NULL 与空串差异
    let db1 = base.join("one.db");
    let conn1 = sqlite_conn(&db1.to_string_lossy());
    let tx1 = begin_session(&conn1, None, None).await.unwrap();
    let sets = exec_in_session(
        &tx1,
        "SELECT 1 AS a; SELECT NULL AS n, '' AS e; SELECT 3 AS c;",
    )
    .await
    .unwrap();
    assert_eq!(sets.len(), 3, "事务内必须返回全部 3 个结果集");
    assert_eq!(sets[0].columns, vec!["a"]);
    assert_eq!(sets[0].rows[0][0], serde_json::json!(1));
    assert!(sets[1].rows[0][0].is_null());
    assert_eq!(sets[1].rows[0][1], serde_json::json!(""));
    assert_eq!(sets[2].rows[0][0], serde_json::json!(3));
    end_session(&tx1, false).await.unwrap();

    // 2) 全局会话上限：填满 MAX_TX_SESSIONS 后下一个必须被拒绝
    clear_all_sessions();
    let mut txs = Vec::new();
    for idx in 0..MAX_TX_SESSIONS {
        let db = base.join(format!("cap_{idx}.db"));
        let conn = sqlite_conn(&db.to_string_lossy());
        txs.push(begin_session(&conn, None, None).await.unwrap());
    }
    assert_eq!(active_session_count(), MAX_TX_SESSIONS);
    let overflow_db = base.join("cap_overflow.db");
    let overflow = begin_session(&sqlite_conn(&overflow_db.to_string_lossy()), None, None).await;
    assert!(matches!(overflow, Err(OxiError::Validation(_))));

    // 3) 锁库/退出回收：清空后活跃事务数量归零
    let cleared = clear_all_sessions();
    assert_eq!(cleared, MAX_TX_SESSIONS);
    assert_eq!(active_session_count(), 0);

    let _ = std::fs::remove_dir_all(&base);
}
