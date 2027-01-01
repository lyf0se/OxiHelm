//! 本地文件只读守卫端到端回归（第 12 条）：`WITH ... DELETE/UPDATE/INSERT` 必须被拒绝且内存表数据不变。

use oxihelm_types::LocalDataQueryInput;

use crate::local_file_query::{close_local_data_file, open_local_data_file, query_local_data_file};

fn temp_csv() -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!(
        "oxihelm_local_guard_e2e_{}_{}.csv",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&path, "id,name\n1,alpha\n2,beta\n3,gamma\n").unwrap();
    path
}

#[tokio::test]
async fn with_dml_cte_is_rejected_and_memory_table_stays_intact() {
    let path = temp_csv();
    let info = open_local_data_file(path.to_string_lossy().into_owned())
        .await
        .unwrap();
    let run = |sql: &str| {
        let session_id = info.session_id.clone();
        let sql = sql.to_string();
        async move { query_local_data_file(LocalDataQueryInput { session_id, sql }).await }
    };

    // 只读 CTE 仍允许
    let ok = run("WITH cte AS (SELECT * FROM data) SELECT COUNT(*) AS c FROM cte")
        .await
        .unwrap();
    assert_eq!(ok.rows, vec![vec![serde_json::json!(3)]]);

    // 数据修改 CTE 全部拒绝
    for sql in [
        "WITH cte AS (SELECT * FROM data) DELETE FROM data",
        "WITH cte AS (SELECT * FROM data) DELETE FROM data WHERE id = 1",
        "WITH cte AS (SELECT * FROM data) UPDATE data SET name = 'hacked'",
        "WITH cte AS (SELECT * FROM data) INSERT INTO data SELECT * FROM cte",
        "WITH cte AS (SELECT * FROM data) REPLACE INTO data SELECT * FROM cte",
    ] {
        let err = run(sql).await.expect_err(sql);
        let msg = err.to_string();
        assert!(
            msg.contains("WITH 语句中禁止出现写操作关键字"),
            "sql={sql} err={msg}"
        );
    }

    // 内存表行数与内容保持原样
    let after = run("SELECT id, name FROM data ORDER BY id").await.unwrap();
    assert_eq!(after.rows.len(), 3);
    assert_eq!(after.rows[0][1], serde_json::json!("alpha"));
    assert_eq!(after.rows[1][1], serde_json::json!("beta"));
    assert_eq!(after.rows[2][1], serde_json::json!("gamma"));

    assert!(close_local_data_file(&info.session_id));
    let _ = std::fs::remove_file(&path);
}
