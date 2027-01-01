//! 跨库数据传输集成测试（SQLite → SQLite 离线全链路：风控、流式分批、自动建表、Upsert、Replace、取消）。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbQueryInput, EnvironmentTag, OxiError, SaveConnectionInput,
};
use serde_json::{json, Value as JsonValue};

use crate::OxiHelmCore;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "oxihelm_transfer_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn save_sqlite_conn(
    core: &OxiHelmCore,
    dir: &Path,
    name: &str,
    file_name: &str,
    read_only: bool,
) -> ConnectionSummary {
    let host = dir.join(file_name).to_string_lossy().into_owned();
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host,
        port: 0,
        username: None,
        database: None,
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: None,
    })
    .expect("save sqlite connection")
}

async fn exec(core: &OxiHelmCore, conn_id: &str, sql: &str) {
    core.db_execute_query(DbQueryInput {
        connection_id: conn_id.to_string(),
        database: None,
        sql: sql.to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap_or_else(|e| panic!("执行 SQL 失败：{e}\nSQL: {sql}"));
}

async fn scalar_i64(core: &OxiHelmCore, conn_id: &str, sql: &str) -> i64 {
    let res = core
        .db_execute_query(DbQueryInput {
            connection_id: conn_id.to_string(),
            database: None,
            sql: sql.to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap_or_else(|e| panic!("查询失败：{e}\nSQL: {sql}"));
    res.rows
        .first()
        .and_then(|row| row.first())
        .and_then(JsonValue::as_i64)
        .unwrap_or_else(|| panic!("期望单行整数结果，实际：{:?}", res.rows))
}

fn setup_core(dir: &Path) -> OxiHelmCore {
    let core = OxiHelmCore::open_at(dir).expect("open core");
    core.vault_initialize("Transfer#2026pass")
        .expect("init vault");
    core
}

async fn run_transfer(
    core: &OxiHelmCore,
    payload: JsonValue,
    task_id: &str,
    events: &mut Vec<JsonValue>,
) -> oxihelm_types::OxiResult<JsonValue> {
    core.db_transfer_data(&payload.to_string(), task_id.to_string(), |evt| {
        events.push(evt);
    })
    .await
}

#[tokio::test]
async fn transfer_streams_5000_rows_beyond_preview_limit_with_auto_create_and_progress() {
    let dir = TempDir::new("big");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT, score REAL)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 5000) INSERT INTO big (id, name, score) SELECT x, 'user_' || x, x * 0.5 FROM cnt",
    )
    .await;

    // 未确认：必须被服务端风控拦截，且不产生任何建表/写入副作用
    let payload = json!({
        "sourceConnectionId": src.id,
        "sourceDatabase": "main",
        "sourceTables": ["big"],
        "targetConnectionId": dst.id,
        "targetDatabase": "main",
        "targetTables": [],
        "mode": "append",
        "autoCreate": true,
        "batchSize": 200,
        "confirmed": false,
        "confirmPhrase": null,
    });
    let mut rejected_events = Vec::new();
    let err = run_transfer(
        &core,
        payload.clone(),
        "task-rejected",
        &mut rejected_events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::RiskBlocked(_)), "err={err}");
    let table_count = scalar_i64(
        &core,
        &dst.id,
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'big'",
    )
    .await;
    assert_eq!(table_count, 0, "风控拦截后不得自动建表或写入");

    // 确认后执行：5000 行（>2000 预览上限）经自动建表 + 分批事务写入
    let mut confirmed = payload;
    confirmed["confirmed"] = json!(true);
    let mut events = Vec::new();
    let result = run_transfer(&core, confirmed, "task-big", &mut events)
        .await
        .expect("transfer 5000 rows");
    assert_eq!(result["totalRows"], json!(5000));
    assert_eq!(result["totalBatches"], json!(25));
    assert_eq!(result["tables"][0]["sourceTable"], json!("big"));
    assert_eq!(result["tables"][0]["targetTable"], json!("big"));
    assert_eq!(result["tables"][0]["created"], json!(true));
    assert_eq!(result["tables"][0]["rowsCopied"], json!(5000));
    assert!(result["message"].as_str().unwrap_or("").contains("5000"));

    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM big").await,
        5000
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT SUM(id) FROM big").await,
        (1..=5000).sum::<i64>()
    );
    let sample = core
        .db_execute_query(DbQueryInput {
            connection_id: dst.id.clone(),
            database: None,
            sql: "SELECT name, score FROM big WHERE id = 4999".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(sample.rows, vec![vec![json!("user_4999"), json!(2499.5)]]);

    let phases: Vec<String> = events
        .iter()
        .filter_map(|e| {
            e.get("phase")
                .and_then(JsonValue::as_str)
                .map(str::to_string)
        })
        .collect();
    assert!(phases.iter().any(|p| p == "planning"));
    assert!(phases.iter().any(|p| p == "create_table"));
    assert!(phases.iter().any(|p| p == "copy"));
    assert!(phases.iter().any(|p| p == "table_done"));
    assert_eq!(phases.last().map(String::as_str), Some("done"));
    let done = events.last().unwrap();
    assert_eq!(done["taskId"], json!("task-big"));
    assert_eq!(done["rowsCopied"], json!(5000));
    assert_eq!(done["percent"], json!(100));
    assert_eq!(done["tableIndex"], json!(1));
    assert_eq!(done["tableTotal"], json!(1));
}

#[tokio::test]
async fn transfer_multi_table_batch_same_name_mapping() {
    let dir = TempDir::new("multi");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO a (id, v) VALUES (1, 'a1'), (2, 'a2')",
    )
    .await;
    exec(
        &core,
        &src.id,
        "CREATE TABLE b (id INTEGER PRIMARY KEY, n INTEGER)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO b (id, n) VALUES (10, 100), (20, 200), (30, 300)",
    )
    .await;

    let payload = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["a", "b"],
        "targetConnectionId": dst.id,
        "mode": "append",
        "autoCreate": true,
        "batchSize": 2,
        "confirmed": true,
    });
    let mut events = Vec::new();
    let result = run_transfer(&core, payload, "task-multi", &mut events)
        .await
        .expect("multi-table transfer");
    assert_eq!(result["totalRows"], json!(5));
    assert_eq!(result["tables"].as_array().map(Vec::len), Some(2));
    assert_eq!(result["tables"][1]["targetTable"], json!("b"));
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM a").await,
        2
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM b").await,
        3
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT SUM(n) FROM b").await,
        600
    );
    let table_total_events = events
        .iter()
        .filter(|e| e.get("tableTotal") == Some(&json!(2)))
        .count();
    assert!(table_total_events > 0);
    let saw_second_table = events.iter().any(|e| {
        e.get("tableIndex") == Some(&json!(2)) && e.get("phase") == Some(&json!("table_done"))
    });
    assert!(saw_second_table);
}

#[tokio::test]
async fn transfer_upsert_overwrites_conflicting_rows_and_rejects_missing_primary_key() {
    let dir = TempDir::new("upsert");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO items (id, name, qty) VALUES (1, 'a', 10), (2, 'b', 20), (3, 'c', 30)",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "INSERT INTO items (id, name, qty) VALUES (1, 'old', 1), (2, 'keep', 2)",
    )
    .await;

    let payload = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["items"],
        "targetConnectionId": dst.id,
        "targetTables": ["items"],
        "mode": "upsert",
        "autoCreate": false,
        "confirmed": true,
    });
    let mut events = Vec::new();
    let result = run_transfer(&core, payload, "task-upsert", &mut events)
        .await
        .expect("upsert transfer");
    assert_eq!(result["totalRows"], json!(3));
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM items").await,
        3
    );
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: dst.id.clone(),
            database: None,
            sql: "SELECT id, name, qty FROM items ORDER BY id".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap()
        .rows;
    assert_eq!(
        rows,
        vec![
            vec![json!(1), json!("a"), json!(10)],
            vec![json!(2), json!("b"), json!(20)],
            vec![json!(3), json!("c"), json!(30)],
        ]
    );

    // 目标表无主键：Upsert 必须显式拒绝
    exec(&core, &src.id, "CREATE TABLE nopk (id INTEGER, name TEXT)").await;
    exec(
        &core,
        &src.id,
        "INSERT INTO nopk (id, name) VALUES (1, 'x')",
    )
    .await;
    exec(&core, &dst.id, "CREATE TABLE nopk (id INTEGER, name TEXT)").await;
    let bad_payload = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["nopk"],
        "targetConnectionId": dst.id,
        "targetTables": ["nopk"],
        "mode": "upsert",
        "autoCreate": false,
        "confirmed": true,
    });
    let mut bad_events = Vec::new();
    let err = run_transfer(&core, bad_payload, "task-upsert-bad", &mut bad_events)
        .await
        .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("主键"), "err={err}");
}

#[tokio::test]
async fn transfer_replace_clears_existing_target_before_insert_and_requires_l2_phrase() {
    let dir = TempDir::new("replace");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO src (id, v) VALUES (1, 'x'), (2, 'y')",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "CREATE TABLE dst (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "INSERT INTO dst (id, v) VALUES (9, 'old'), (10, 'old2')",
    )
    .await;

    let mut payload = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["src"],
        "targetConnectionId": dst.id,
        "targetTables": ["dst"],
        "mode": "replace",
        "autoCreate": false,
        "confirmed": true,
        "confirmPhrase": null,
    });
    // 清空为 L2：缺少口令必须被拒绝且目标表未被清空
    let mut events = Vec::new();
    let err = run_transfer(&core, payload.clone(), "task-replace-denied", &mut events)
        .await
        .unwrap_err();
    assert!(matches!(err, OxiError::RiskBlocked(_)), "err={err}");
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM dst").await,
        2
    );

    payload["confirmPhrase"] = json!("目标库");
    let mut events = Vec::new();
    let result = run_transfer(&core, payload, "task-replace", &mut events)
        .await
        .expect("replace transfer");
    assert_eq!(result["totalRows"], json!(2));
    let phases: Vec<&str> = events
        .iter()
        .filter_map(|e| e.get("phase").and_then(JsonValue::as_str))
        .collect();
    assert!(phases.contains(&"truncate"), "phases={phases:?}");
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM dst").await,
        2
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT SUM(id) FROM dst").await,
        3
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM dst WHERE v = 'old'").await,
        0
    );
}

#[tokio::test]
async fn transfer_rejects_readonly_target_and_invalid_inputs() {
    let dir = TempDir::new("guard");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst_ro = save_sqlite_conn(&core, dir.path(), "只读目标", "dst_ro.sqlite", true);

    exec(&core, &src.id, "CREATE TABLE t (id INTEGER PRIMARY KEY)").await;
    exec(&core, &src.id, "INSERT INTO t (id) VALUES (1)").await;

    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["t"],
            "targetConnectionId": dst_ro.id,
            "mode": "append",
            "autoCreate": true,
            "confirmed": true,
        }),
        "task-ro",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::RiskBlocked(_)), "err={err}");
    assert!(err.to_string().contains("只读"), "err={err}");

    // 目标表不存在且未开启自动建表
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["t"],
            "targetConnectionId": dst.id,
            "mode": "append",
            "autoCreate": false,
            "confirmed": true,
        }),
        "task-missing-target",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");

    // 目标表映射数量不一致 / 重复映射 / 空源表 / 非法模式 / 非法 JSON
    let base = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["t"],
        "targetConnectionId": dst.id,
        "targetTables": ["x", "y"],
        "mode": "append",
        "confirmed": true,
    });
    let mut extra_events = Vec::new();
    assert!(matches!(
        run_transfer(&core, base, "task-bad-map", &mut extra_events).await,
        Err(OxiError::Validation(_))
    ));
    let dup = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["t", "t2"],
        "targetConnectionId": dst.id,
        "targetTables": ["x", "X"],
        "mode": "append",
        "confirmed": true,
    });
    assert!(matches!(
        run_transfer(&core, dup, "task-dup-map", &mut extra_events).await,
        Err(OxiError::Validation(_))
    ));
    let empty = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["  "],
        "targetConnectionId": dst.id,
        "mode": "append",
        "confirmed": true,
    });
    assert!(matches!(
        run_transfer(&core, empty, "task-empty", &mut extra_events).await,
        Err(OxiError::Validation(_))
    ));
    let bad_mode = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["t"],
        "targetConnectionId": dst.id,
        "mode": "merge-magic",
        "confirmed": true,
    });
    assert!(matches!(
        run_transfer(&core, bad_mode, "task-mode", &mut extra_events).await,
        Err(OxiError::Validation(_))
    ));
    let bad_json = core
        .db_transfer_data("{not-json", "task-json".into(), |_| {})
        .await;
    assert!(matches!(bad_json, Err(OxiError::Validation(_))));
    assert!(!core.db_cancel_transfer("not-running-task"));
    assert!(!core.db_cancel_transfer("   "));
}

#[tokio::test]
async fn transfer_cancel_mid_run_stops_remaining_batches() {
    let dir = TempDir::new("cancel");
    let core = Arc::new(setup_core(dir.path()));
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE bulk (id INTEGER PRIMARY KEY, payload TEXT)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 40000) INSERT INTO bulk (id, payload) SELECT x, 'row-' || x FROM cnt",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "CREATE TABLE bulk (id INTEGER PRIMARY KEY, payload TEXT)",
    )
    .await;

    let payload = json!({
        "sourceConnectionId": src.id,
        "sourceTables": ["bulk"],
        "targetConnectionId": dst.id,
        "targetTables": ["bulk"],
        "mode": "append",
        "autoCreate": false,
        "batchSize": 100,
        "confirmed": true,
    });
    let cancel_core = Arc::clone(&core);
    let canceller = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(5));
        cancel_core.db_cancel_transfer("task-cancel")
    });
    let mut events = Vec::new();
    let outcome = run_transfer(&core, payload, "task-cancel", &mut events).await;
    let cancel_returned = canceller.join().expect("join canceller thread");
    assert!(cancel_returned, "任务运行期间取消应返回 true");

    let err = outcome.expect_err("取消后应返回错误");
    assert!(err.to_string().contains("数据传输已取消"), "err={err}");
    // 取消是批间协作：已提交批次保留，但必须显著少于全量 40000 行
    let written = scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM bulk").await;
    assert!(written < 40_000, "取消后不应写完整个表，实际 {written}");
    assert!(written >= 0);
    let cancelled_event = events
        .iter()
        .any(|e| e.get("phase") == Some(&json!("cancelled")));
    assert!(cancelled_event, "应推送 cancelled 进度事件");
    // 取消注册项结束后必须被清理
    assert!(!core.db_cancel_transfer("task-cancel"));
}

#[tokio::test]
async fn transfer_rejects_same_storage_source_target_overlap_before_any_write() {
    let dir = TempDir::new("overlap");
    let core = setup_core(dir.path());
    let same = save_sqlite_conn(&core, dir.path(), "同库连接", "same.sqlite", false);
    exec(
        &core,
        &same.id,
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(
        &core,
        &same.id,
        "INSERT INTO orders (id, v) VALUES (1, 'a'), (2, 'b')",
    )
    .await;
    exec(
        &core,
        &same.id,
        "CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(&core, &same.id, "INSERT INTO a (id, v) VALUES (1, 'a1')").await;
    exec(
        &core,
        &same.id,
        "CREATE TABLE b (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(
        &core,
        &same.id,
        "INSERT INTO b (id, v) VALUES (10, 'b1'), (20, 'b2')",
    )
    .await;
    exec(
        &core,
        &same.id,
        "CREATE TABLE c (id INTEGER PRIMARY KEY, v TEXT)",
    )
    .await;
    exec(&core, &same.id, "INSERT INTO c (id, v) VALUES (100, 'c1')").await;

    // 1) 同连接同表 replace：必须在任何清空/写入之前失败，源表 2 行保持不变，且不产生进度事件
    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["orders"],
            "targetConnectionId": same.id,
            "targetTables": ["orders"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "同库连接",
        }),
        "task-overlap-replace",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("交集"), "err={err}");
    assert!(
        events.is_empty(),
        "规划阶段拒绝不应产生任何进度事件：{events:?}"
    );
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM orders").await,
        2
    );

    // 1b) SQLite 同一文件填写不同库名（sourceDatabase=main / targetDatabase=other）仍是同一存储作用域：
    //     同表 replace 必须在写入前拒绝，避免任意库名绕过同表保护
    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceDatabase": "main",
            "sourceTables": ["orders"],
            "targetConnectionId": same.id,
            "targetDatabase": "other",
            "targetTables": ["orders"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "同库连接",
        }),
        "task-overlap-sqlite-alias-db",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("交集"), "err={err}");
    assert!(
        events.is_empty(),
        "规划阶段拒绝不应产生任何进度事件：{events:?}"
    );
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM orders").await,
        2
    );

    // 2) a→b, b→c 批量 replace：交集 b 必须提前拒绝，b/c 数据均保持不变
    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["a", "b"],
            "targetConnectionId": same.id,
            "targetTables": ["b", "c"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "同库连接",
        }),
        "task-overlap-chain",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("交集"), "err={err}");
    assert!(events.is_empty());
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM b").await,
        2
    );
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM c").await,
        1
    );
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT SUM(id) FROM b").await,
        30
    );

    // 3) 多表映射部分交集（大小写不敏感）
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["a", "b"],
            "targetConnectionId": same.id,
            "targetTables": ["x", "B"],
            "mode": "replace",
            "confirmed": true,
            "confirmPhrase": "同库连接",
        }),
        "task-overlap-partial",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");

    // 4) append 同连接同表同样拒绝（流式读写在同名表上仍会互相污染）
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["ORDERS"],
            "targetConnectionId": same.id,
            "targetTables": ["orders"],
            "mode": "append",
            "autoCreate": false,
            "confirmed": true,
        }),
        "task-overlap-append",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM orders").await,
        2
    );

    // 5) 同连接不同表（无交集）的 replace 允许执行
    let mut events = Vec::new();
    let res = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["a"],
            "targetConnectionId": same.id,
            "targetTables": ["b"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "同库连接",
        }),
        "task-same-conn-disjoint",
        &mut events,
    )
    .await
    .expect("同连接不同表 replace 应允许");
    assert_eq!(res["totalRows"], json!(1));
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM b").await,
        1
    );
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT SUM(id) FROM b").await,
        1
    );

    // 6) 同一 SQLite 文件的另一个连接条目也视为同一存储，replace 同样拒绝
    let same_alias = save_sqlite_conn(&core, dir.path(), "同文件别名", "same.sqlite", false);
    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": same.id,
            "sourceTables": ["b"],
            "targetConnectionId": same_alias.id,
            "targetTables": ["b"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "同文件别名",
        }),
        "task-overlap-same-file",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("交集"), "err={err}");
    assert!(events.is_empty());
    assert_eq!(
        scalar_i64(&core, &same.id, "SELECT COUNT(*) FROM b").await,
        1
    );
}

#[tokio::test]
async fn transfer_replace_with_case_insensitive_column_names_succeeds_and_mismatch_fails_before_clear(
) {
    let dir = TempDir::new("case-map");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "目标库", "dst.sqlite", false);

    exec(
        &core,
        &src.id,
        "CREATE TABLE mixed (ID INTEGER PRIMARY KEY, Name TEXT)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO mixed (ID, Name) VALUES (1, 'x'), (2, 'y')",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "CREATE TABLE mixed (id INTEGER PRIMARY KEY, name TEXT)",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "INSERT INTO mixed (id, name) VALUES (9, 'old')",
    )
    .await;

    // 源列 ID/Name 与目标列 id/name 大小写不同：规划阶段忽略大小写解析映射，replace 不得在清空后失败
    let mut events = Vec::new();
    let res = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["mixed"],
            "targetConnectionId": dst.id,
            "targetTables": ["mixed"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "目标库",
        }),
        "task-case-map",
        &mut events,
    )
    .await
    .expect("大小写不同列名的 replace 应成功");
    assert_eq!(res["totalRows"], json!(2));
    let phases: Vec<&str> = events
        .iter()
        .filter_map(|e| e.get("phase").and_then(JsonValue::as_str))
        .collect();
    assert!(phases.contains(&"truncate"), "phases={phases:?}");
    assert_eq!(
        scalar_i64(
            &core,
            &dst.id,
            "SELECT COUNT(*) FROM mixed WHERE name = 'old'"
        )
        .await,
        0
    );
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: dst.id.clone(),
            database: None,
            sql: "SELECT id, name FROM mixed ORDER BY id".into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap()
        .rows;
    assert_eq!(
        rows,
        vec![vec![json!(1), json!("x")], vec![json!(2), json!("y")],]
    );

    // 列不匹配（源表多一列）：必须在清空目标表之前失败，目标原有数据保留
    exec(
        &core,
        &src.id,
        "CREATE TABLE mismatch (id INTEGER PRIMARY KEY, name TEXT, extra TEXT)",
    )
    .await;
    exec(
        &core,
        &src.id,
        "INSERT INTO mismatch (id, name, extra) VALUES (5, 'n', 'e')",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "CREATE TABLE mismatch (id INTEGER PRIMARY KEY, name TEXT)",
    )
    .await;
    exec(
        &core,
        &dst.id,
        "INSERT INTO mismatch (id, name) VALUES (7, 'keep')",
    )
    .await;
    let mut mismatch_events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["mismatch"],
            "targetConnectionId": dst.id,
            "targetTables": ["mismatch"],
            "mode": "replace",
            "autoCreate": false,
            "confirmed": true,
            "confirmPhrase": "目标库",
        }),
        "task-mismatch",
        &mut mismatch_events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("extra"), "err={err}");
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT COUNT(*) FROM mismatch").await,
        1
    );
    assert_eq!(
        scalar_i64(&core, &dst.id, "SELECT SUM(id) FROM mismatch").await,
        7
    );
    assert!(
        !mismatch_events
            .iter()
            .any(|e| e.get("phase") == Some(&json!("truncate"))),
        "列映射失败必须发生在清空目标表之前：{mismatch_events:?}"
    );
}

#[tokio::test]
async fn transfer_propagates_non_not_found_target_structure_errors_without_auto_create() {
    let dir = TempDir::new("corrupt-target");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "源库", "src.sqlite", false);
    exec(&core, &src.id, "CREATE TABLE t (id INTEGER PRIMARY KEY)").await;
    exec(&core, &src.id, "INSERT INTO t (id) VALUES (1)").await;

    // 目标文件不是合法 SQLite 数据库：读取表结构会报「file is not a database」类错误，
    // 不得当作「表不存在」而触发自动建表或其它写入。
    let corrupt_path = dir.path().join("corrupt.sqlite");
    std::fs::write(
        &corrupt_path,
        b"this is definitely not a sqlite database file",
    )
    .unwrap();
    let corrupt = save_sqlite_conn(&core, dir.path(), "损坏目标", "corrupt.sqlite", false);
    let mut events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["t"],
            "targetConnectionId": corrupt.id,
            "targetTables": ["t"],
            "mode": "append",
            "autoCreate": true,
            "confirmed": true,
        }),
        "task-corrupt-target",
        &mut events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Execution(_)), "err={err}");
    let msg = err.to_string();
    assert!(msg.contains("读取目标表 t 结构失败"), "err={msg}");
    assert!(
        !events.iter().any(|e| matches!(
            e.get("phase").and_then(JsonValue::as_str),
            Some("create_table" | "truncate" | "copy")
        )),
        "非缺表错误不应继续建表或写入：{events:?}"
    );
}

#[tokio::test]
async fn transfer_preserves_sqlite_blob_bytes_and_still_rejects_placeholder_text() {
    let dir = TempDir::new("blob");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "二进制源", "blob_src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "二进制目标", "blob_dst.sqlite", false);
    exec(
        &core,
        &src.id,
        "CREATE TABLE bin_t (id INTEGER PRIMARY KEY, payload BLOB, empty BLOB, note TEXT); \
         INSERT INTO bin_t (id, payload, empty, note) VALUES \
           (1, X'00FF10DEADBEEF', X'', 'plain'), \
           (2, X'010203', NULL, 'second');",
    )
    .await;

    // 含二进制列的表可经流式传输直传并逐字节保真（不再因占位文本 fail-closed）
    let mut events = Vec::new();
    let result = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["bin_t"],
            "targetConnectionId": dst.id,
            "targetTables": ["bin_t"],
            "mode": "append",
            "autoCreate": true,
            "confirmed": true,
        }),
        "task-blob",
        &mut events,
    )
    .await
    .expect("含 BLOB 列的表应可直传");
    assert_eq!(result["totalRows"], 2, "result={result}");

    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: dst.id.clone(),
            database: None,
            sql: "SELECT id, hex(payload), typeof(payload), payload IS NULL, hex(empty), typeof(empty), \
                  empty IS NULL, note FROM bin_t ORDER BY id"
                .into(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .expect("读取目标表");
    assert_eq!(rows.rows.len(), 2);
    assert_eq!(rows.rows[0][1], "00FF10DEADBEEF");
    assert_eq!(rows.rows[0][2], "blob");
    assert_eq!(rows.rows[0][4], "");
    assert_eq!(rows.rows[0][5], "blob");
    assert_eq!(rows.rows[1][1], "010203");
    assert_eq!(rows.rows[1][5], "null");
    assert_eq!(rows.rows[1][6], 1);
    assert_eq!(rows.rows[0][7], "plain");
    assert_eq!(rows.rows[1][7], "second");

    // 文本列中形如驱动占位的文本仍按 fail-closed 拒绝，避免把占位符当真实数据写入
    exec(
        &core,
        &src.id,
        "CREATE TABLE guard_t (id INTEGER PRIMARY KEY, val TEXT); \
         INSERT INTO guard_t (id, val) VALUES (1, '<BINARY 12 bytes>');",
    )
    .await;
    let mut guard_events = Vec::new();
    let err = run_transfer(
        &core,
        json!({
            "sourceConnectionId": src.id,
            "sourceTables": ["guard_t"],
            "targetConnectionId": dst.id,
            "targetTables": ["guard_t"],
            "mode": "append",
            "autoCreate": true,
            "confirmed": true,
        }),
        "task-placeholder-guard",
        &mut guard_events,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)), "err={err}");
    assert!(err.to_string().contains("占位文本"), "err={err}");
}

#[tokio::test]
async fn transfer_auto_create_copies_defaults_indexes_and_foreign_keys() {
    let dir = TempDir::new("auto_create_full");
    let core = setup_core(dir.path());
    let src = save_sqlite_conn(&core, dir.path(), "结构源", "schema_src.sqlite", false);
    let dst = save_sqlite_conn(&core, dir.path(), "结构目标", "schema_dst.sqlite", false);
    exec(
        &core,
        &src.id,
        "CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT NOT NULL); \
         CREATE TABLE users (\
           id INTEGER PRIMARY KEY, \
           org_id INTEGER REFERENCES orgs(id) ON DELETE CASCADE, \
           status TEXT DEFAULT 'new', \
           email TEXT); \
         CREATE INDEX idx_users_status ON users(status); \
         CREATE UNIQUE INDEX ux_users_email ON users(email); \
         INSERT INTO orgs VALUES (1, 'Acme'); \
         INSERT INTO users (id, org_id, email) VALUES (1, 1, 'a@example.com');",
    )
    .await;

    // 先复制被引用的父表，再复制带外键/索引/默认值的子表（两次 autoCreate）
    for (table, task) in [("orgs", "task-ac-orgs"), ("users", "task-ac-users")] {
        let mut events = Vec::new();
        run_transfer(
            &core,
            json!({
                "sourceConnectionId": src.id,
                "sourceTables": [table],
                "targetConnectionId": dst.id,
                "targetTables": [table],
                "mode": "append",
                "autoCreate": true,
                "confirmed": true,
            }),
            task,
            &mut events,
        )
        .await
        .unwrap_or_else(|e| panic!("复制 {table} 失败：{e}"));
    }

    let query = |sql: &'static str| {
        let core = &core;
        let dst_id = dst.id.clone();
        async move {
            core.db_execute_query(DbQueryInput {
                connection_id: dst_id,
                database: None,
                sql: sql.into(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .unwrap_or_else(|e| panic!("查询失败：{e}\nSQL: {sql}"))
        }
    };

    // 默认值：status 列保留 `'new'`，向目标表插入缺省行时生效
    let cols = query("PRAGMA table_info(\"users\")").await;
    let status_col = cols
        .rows
        .iter()
        .find(|row| row.get(1).and_then(JsonValue::as_str) == Some("status"))
        .unwrap_or_else(|| panic!("缺少 status 列：{:?}", cols.rows));
    assert_eq!(
        status_col[4],
        json!("'new'"),
        "默认值应写入建表 DDL: {status_col:?}"
    );

    // 索引：普通索引与唯一索引均被复制，且唯一约束生效
    let idx = query("PRAGMA index_list(\"users\")").await;
    let names: Vec<(String, i64)> = idx
        .rows
        .iter()
        .filter_map(|row| {
            Some((
                row.get(1)?.as_str()?.to_string(),
                row.get(2)?.as_i64().unwrap_or(0),
            ))
        })
        .collect();
    assert!(
        names
            .iter()
            .any(|(n, u)| n == "users__idx_users_status" && *u == 0),
        "{names:?}"
    );
    assert!(
        names
            .iter()
            .any(|(n, u)| n == "users__ux_users_email" && *u == 1),
        "{names:?}"
    );

    // 外键：orgs 已存在时复制子表外键约束（ON DELETE CASCADE）
    let fks = query("PRAGMA foreign_key_list(\"users\")").await;
    assert_eq!(fks.rows.len(), 1, "应复制 1 条外键：{:?}", fks.rows);
    assert_eq!(fks.rows[0][2], json!("orgs"));
    assert_eq!(fks.rows[0][3], json!("org_id"));
    assert_eq!(fks.rows[0][4], json!("id"));
    assert_eq!(fks.rows[0][6], json!("CASCADE"));

    // 目标表默认值实际生效
    exec(
        &core,
        &dst.id,
        "INSERT INTO users (id, org_id, email) VALUES (2, 1, 'b@example.com');",
    )
    .await;
    let inserted = query("SELECT status FROM users WHERE id = 2").await;
    assert_eq!(inserted.rows[0][0], json!("new"));
}
