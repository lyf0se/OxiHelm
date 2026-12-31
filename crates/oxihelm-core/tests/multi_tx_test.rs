use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbMultiQueryInput, DbQueryInput, DbTxExecuteInput, EnvironmentTag,
    SaveConnectionInput,
};

#[tokio::test]
async fn test_native_multi_result_and_manual_tx_sessions() {
    let dir = std::env::temp_dir().join(format!("oxihelm_tx_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Tx#2026pass").unwrap();

    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "事务测试库".into(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: dir.join("tx.sqlite").to_string_lossy().into_owned(),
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

    // 1. 原生多结果集（一次返回两个 SELECT 结果集）
    let multi = core
        .db_execute_multi_result(DbMultiQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'), ('b'); SELECT id, v FROM t ORDER BY id; SELECT COUNT(*) AS total FROM t;"
                .into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(multi.results.len(), 4);
    assert_eq!(multi.results[2].columns, vec!["id", "v"]);
    assert_eq!(multi.results[2].rows.len(), 2);
    assert_eq!(multi.results[3].columns, vec!["total"]);

    // 2. 手动事务：写入后 ROLLBACK 不持久化
    let tx1 = core.db_begin_transaction(&conn.id, None).await.unwrap();
    core.db_execute_in_transaction(DbTxExecuteInput {
        tx_id: tx1.tx_id.clone(),
        connection_id: conn.id.clone(),
        sql: "INSERT INTO t (v) VALUES ('rollback-me')".into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
    core.db_rollback_transaction(&tx1.tx_id).await.unwrap();

    let after_rollback = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "SELECT COUNT(*) FROM t".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(after_rollback.rows[0][0], serde_json::json!(2));

    // 3. 手动事务：写入后 COMMIT 持久化
    let tx2 = core.db_begin_transaction(&conn.id, None).await.unwrap();
    core.db_execute_in_transaction(DbTxExecuteInput {
        tx_id: tx2.tx_id.clone(),
        connection_id: conn.id.clone(),
        sql: "INSERT INTO t (v) VALUES ('committed')".into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
    core.db_commit_transaction(&tx2.tx_id).await.unwrap();

    let after_commit = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "SELECT COUNT(*) FROM t".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(after_commit.rows[0][0], serde_json::json!(3));

    // 4. 已结束的事务再次操作报错
    assert!(core
        .db_execute_in_transaction(DbTxExecuteInput {
            tx_id: tx2.tx_id.clone(),
            connection_id: conn.id.clone(),
            sql: "SELECT 1".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    core.vault_lock().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
