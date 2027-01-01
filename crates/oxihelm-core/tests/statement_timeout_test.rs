//! 语句超时模型端到端回归（独立测试进程，避免修改全局策略影响其它用例）。

use oxihelm_core::statement_timeout::{set_policy, StatementTimeoutPolicy};
use oxihelm_core::OxiHelmCore;
use oxihelm_types::{ConnectionKind, DbQueryInput, EnvironmentTag, SaveConnectionInput};

#[tokio::test]
async fn read_query_times_out_and_cancels_while_ddl_and_write_remain_unlimited() {
    let dir = std::env::temp_dir().join(format!(
        "oxihelhm_stmt_timeout_e2e_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("timeout.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("TimeoutPass#2026").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "sqlite-timeout".into(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_path.to_str().unwrap().to_owned(),
            port: 0,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: None,
        })
        .unwrap();

    set_policy(StatementTimeoutPolicy {
        read_timeout_ms: 60,
        write_timeout_ms: 0,
    });

    // 慢只读查询：60ms 后主动取消服务端执行并返回明确错误
    let slow_read = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT sum(x) FROM c".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    let err = slow_read.expect_err("慢读查询应触发超时取消");
    let msg = err.to_string();
    assert!(msg.contains("只读查询超过"), "unexpected error: {msg}");
    assert!(msg.contains("取消"), "unexpected error: {msg}");

    // DDL 与写操作不受读超时影响（write_timeout_ms = 0 默认不设限）
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)".into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .expect("DDL 不应受读超时限制");
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "INSERT INTO t (id, name) VALUES (1, 'ok')".into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .expect("写操作默认不设限");
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id,
            database: None,
            sql: "SELECT name FROM t".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(rows.rows, vec![vec![serde_json::json!("ok")]]);

    set_policy(StatementTimeoutPolicy::default());
    let _ = std::fs::remove_dir_all(&dir);
}
