//! 按表恢复回归测试（迭代 C 审查修复 #5/#6/#7/#8 与 P0-1 编码风控）。

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbImportSqlInput, DbQueryInput, DbTableRestoreInput, EnvironmentTag,
    RiskAssessInput, RiskLevel, SaveConnectionInput,
};

struct Fixture {
    dir: PathBuf,
    core: OxiHelmCore,
    conn_id: String,
    conn_name: String,
}

impl Fixture {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "oxi_tbl_restore_it_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize("RestorePass#2026").unwrap();
        let db_path = dir.join("target.sqlite");
        let conn_name = format!("sqlite-restore-{tag}");
        let conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: conn_name.clone(),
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
        Self {
            dir,
            core,
            conn_id: conn.id,
            conn_name,
        }
    }

    fn write_file(&self, name: &str, content: &str) -> String {
        let path = self.dir.join(name);
        fs::write(&path, content).unwrap();
        path.to_str().unwrap().to_owned()
    }

    async fn exec(&self, sql: &str) -> oxihelm_types::OxiResult<oxihelm_types::DbQueryResult> {
        self.core
            .db_execute_query(DbQueryInput {
                connection_id: self.conn_id.clone(),
                database: None,
                sql: sql.to_string(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
    }

    fn restore_input(&self, path: &str, tables: Vec<String>) -> DbTableRestoreInput {
        DbTableRestoreInput {
            connection_id: self.conn_id.clone(),
            database: None,
            file_path: path.to_string(),
            tables,
            confirmed: true,
            confirm_phrase: Some(self.conn_name.clone()),
            task_id: None,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn utf16le_with_bom(text: &str) -> Vec<u8> {
    let mut out = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

#[tokio::test]
async fn restore_selected_table_only_and_reject_missing_table() {
    let fx = Fixture::new("basic");
    let backup = fx.write_file(
        "backup.sql",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'a;b'), (2, 'c');\nCREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO users (id, name) VALUES (9, 'z');\n",
    );
    let missing = fx
        .core
        .restore_sql_backup_tables(fx.restore_input(&backup, vec!["ghost".into()]))
        .await;
    assert!(missing.is_err());
    assert!(missing.unwrap_err().to_string().contains("未找到"));

    let res = fx
        .core
        .restore_sql_backup_tables(fx.restore_input(&backup, vec!["orders".into()]))
        .await
        .unwrap();
    assert!(res.message.contains("已按表恢复 1 张表"), "{}", res.message);
    assert!(res.message.contains("跳过其它表语句"));
    let orders = fx
        .exec("SELECT id, note FROM orders ORDER BY id")
        .await
        .unwrap();
    assert_eq!(orders.rows.len(), 2);
    assert_eq!(orders.rows[0][1], serde_json::json!("a;b"));
    assert!(fx.exec("SELECT name FROM users").await.is_err());
}

#[tokio::test]
async fn sqlite_failed_import_rolls_back_and_keeps_original_table() {
    let fx = Fixture::new("rollback");
    fx.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT NOT NULL)")
        .await
        .unwrap();
    fx.exec("INSERT INTO orders (id, note) VALUES (1, 'original')")
        .await
        .unwrap();
    // 备份含 DROP + CREATE + 违反 NOT NULL 的 INSERT：事务内 DDL 回滚，原表数据必须保留
    let backup = fx.write_file(
        "backup.sql",
        "DROP TABLE IF EXISTS orders;\nCREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT NOT NULL);\nINSERT INTO orders (id, note) VALUES (1, NULL);\n",
    );
    let err = fx
        .core
        .restore_sql_backup_tables(fx.restore_input(&backup, vec!["orders".into()]))
        .await
        .unwrap_err();
    assert!(!err.to_string().is_empty());
    let rows = fx.exec("SELECT id, note FROM orders").await.unwrap();
    assert_eq!(
        rows.rows,
        vec![vec![serde_json::json!(1), serde_json::json!("original")]]
    );
}

#[tokio::test]
async fn ui_risk_flow_phrase_from_import_command_completes_table_restore() {
    let fx = Fixture::new("riskflow");
    fx.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT)")
        .await
        .unwrap();
    fx.exec("INSERT INTO orders (id, note) VALUES (9, 'old')")
        .await
        .unwrap();
    let backup = fx.write_file(
        "backup.sql",
        "DROP TABLE IF EXISTS orders;\nCREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'restored');\n",
    );
    // 与前端 DbBackupModal 相同：`IMPORT SQL FILE <path>`（不追加 TABLES 后缀）
    let req = RiskAssessInput::new(
        oxihelm_types::ActionDomain::Sql,
        format!("IMPORT SQL FILE {backup}"),
        EnvironmentTag::Dev,
        fx.conn_name.clone(),
    )
    .with_dialect("sqlite");
    let assessment = fx.core.assess_risk(req);
    assert_eq!(assessment.level, RiskLevel::L2Destructive);
    let phrase = assessment.required_confirm_phrase.unwrap_or_default();
    assert_eq!(phrase, fx.conn_name);

    let res = fx
        .core
        .restore_sql_backup_tables(DbTableRestoreInput {
            connection_id: fx.conn_id.clone(),
            database: None,
            file_path: backup,
            tables: vec!["orders".into()],
            confirmed: true,
            confirm_phrase: Some(phrase),
            task_id: None,
        })
        .await
        .unwrap();
    assert!(res.message.contains("已按表恢复 1 张表"));
    let rows = fx.exec("SELECT id, note FROM orders").await.unwrap();
    assert_eq!(
        rows.rows,
        vec![vec![serde_json::json!(1), serde_json::json!("restored")]]
    );
}

#[tokio::test]
async fn utf16le_bom_drop_backup_cannot_bypass_l2_and_table_is_untouched() {
    let fx = Fixture::new("utf16");
    fx.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT)")
        .await
        .unwrap();
    fx.exec("INSERT INTO orders (id, note) VALUES (1, 'keep')")
        .await
        .unwrap();
    let path = fx.dir.join("utf16-drop.sql");
    fs::write(&path, utf16le_with_bom("DROP TABLE orders;\n")).unwrap();
    let path_text = path.to_str().unwrap().to_owned();

    let assessment = fx.core.assess_risk(
        RiskAssessInput::new(
            oxihelm_types::ActionDomain::Sql,
            format!("IMPORT SQL FILE {path_text}"),
            EnvironmentTag::Dev,
            fx.conn_name.clone(),
        )
        .with_dialect("sqlite"),
    );
    assert_eq!(
        assessment.level,
        RiskLevel::L2Destructive,
        "UTF-16LE BOM 备份必须同样判为 L2"
    );

    // 即使 confirmed=true 但未提供 L2 口令也必须被拒绝，表数据保持不变
    let err = fx
        .core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: fx.conn_id.clone(),
                database: None,
                file_path: path_text,
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "utf16-import".into(),
            |_| {},
        )
        .await
        .expect_err("UTF-16LE BOM 的 DROP 必须被 L2 风控拦截");
    assert!(
        err.to_string().contains("口令") || err.to_string().contains("高危"),
        "{err}"
    );
    let rows = fx.exec("SELECT id, note FROM orders").await.unwrap();
    assert_eq!(
        rows.rows,
        vec![vec![serde_json::json!(1), serde_json::json!("keep")]]
    );
}

#[tokio::test]
async fn progress_reports_kept_lines_and_cancel_aborts_without_writes() {
    let fx = Fixture::new("progress");
    fx.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT)")
        .await
        .unwrap();
    fx.exec("INSERT INTO orders (id, note) VALUES (5, 'keep')")
        .await
        .unwrap();
    let backup = fx.write_file(
        "backup.sql",
        "CREATE TABLE users (id INTEGER PRIMARY KEY);\nINSERT INTO users VALUES (1);\nCREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'new');\nINSERT INTO orders (id, note) VALUES (2, 'new2');\n",
    );

    // 进度回调：筛选阶段逐行回调 + 导入进度，次数应为多条
    let progress_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = progress_count.clone();
    let task_id = "restore-progress-task";
    let res = fx
        .core
        .restore_sql_backup_tables_with_progress(
            fx.restore_input(&backup, vec!["orders".into()]),
            Some(task_id.into()),
            move |_| {
                counter.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
    // 目标表已存在且备份内 CREATE TABLE（非 IF NOT EXISTS）会失败 → 事务回滚，原表保持
    assert!(res.is_err());
    assert!(
        progress_count.load(Ordering::SeqCst) >= 5,
        "进度回调应多次触发: {}",
        progress_count.load(Ordering::SeqCst)
    );
    let rows = fx.exec("SELECT id, note FROM orders").await.unwrap();
    assert_eq!(
        rows.rows,
        vec![vec![serde_json::json!(5), serde_json::json!("keep")]]
    );

    // 取消：首次进度回调即通过 db_cancel_sql_io 触发取消 → 中止且不执行任何写入
    let backup2 = fx.write_file(
        "backup2.sql",
        "DROP TABLE IF EXISTS orders;\nCREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'new');\n",
    );
    let core_ref = &fx.core;
    let cancelled = AtomicBool::new(false);
    let err = fx
        .core
        .restore_sql_backup_tables_with_progress(
            fx.restore_input(&backup2, vec!["orders".into()]),
            Some("restore-cancel-task".into()),
            |_| {
                if !cancelled.swap(true, Ordering::SeqCst) {
                    let _ = core_ref.db_cancel_sql_io("restore-cancel-task");
                }
            },
        )
        .await
        .expect_err("取消后应中止按表恢复");
    assert!(err.to_string().contains("已取消"), "{err}");
    let rows = fx.exec("SELECT id, note FROM orders").await.unwrap();
    assert_eq!(
        rows.rows,
        vec![vec![serde_json::json!(5), serde_json::json!("keep")]]
    );
}

#[tokio::test]
async fn utf16le_backup_restores_and_qualified_selection_is_isolated() {
    let fx = Fixture::new("utf16-restore");
    let backup = fx.dir.join("utf16-backup.sql");
    fs::write(
        &backup,
        utf16le_with_bom(
            "CREATE TABLE sales_orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO sales_orders (id, note) VALUES (1, 'ok');\nCREATE TABLE other_orders (id INTEGER PRIMARY KEY);\nINSERT INTO other_orders VALUES (2);\n",
        ),
    )
    .unwrap();
    let res = fx
        .core
        .restore_sql_backup_tables(
            fx.restore_input(backup.to_str().unwrap(), vec!["sales_orders".into()]),
        )
        .await
        .unwrap();
    assert!(res.message.contains("已按表恢复 1 张表"));
    let rows = fx.exec("SELECT note FROM sales_orders").await.unwrap();
    assert_eq!(rows.rows, vec![vec![serde_json::json!("ok")]]);
    assert!(fx.exec("SELECT * FROM other_orders").await.is_err());
}

#[tokio::test]
async fn import_phase_progress_shares_task_id_and_cancel_with_original_id_aborts() {
    let fx = Fixture::new("import-progress-shared");
    let backup = fx.write_file(
        "backup.sql",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'a');\nINSERT INTO orders (id, note) VALUES (2, 'b');\n",
    );
    let task_id = "restore-shared-task-id";
    let events = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    let events_cb = events.clone();
    let core_ref = &fx.core;
    let cancelled = AtomicBool::new(false);
    let err = fx
        .core
        .restore_sql_backup_tables_with_progress(
            fx.restore_input(&backup, vec!["orders".into()]),
            Some(task_id.into()),
            move |p| {
                if let Ok(mut guard) = events_cb.lock() {
                    guard.push((p.task_id.clone(), p.phase.clone()));
                }
                // 导入阶段收到进度时用「原始 task_id」取消：修复前导入用 `{task_id}::import` 注册，取消失败
                if p.phase == "import" && !cancelled.swap(true, Ordering::SeqCst) {
                    let _ = core_ref.db_cancel_sql_io(task_id);
                }
            },
        )
        .await
        .expect_err("导入阶段以原任务 ID 取消后应中止按表恢复");
    assert!(err.to_string().contains("取消"), "err={err}");
    assert!(
        err.to_string().contains("提交前中止"),
        "取消应在提交前被拦截并回滚: {err}"
    );
    // 关键：查询目标库断言事务已回滚、没有任何写入（表未创建，行数为 0）
    let tables = fx
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orders'")
        .await
        .unwrap();
    assert!(
        tables.rows.is_empty(),
        "取消后目标库不得存在已创建/写入的 orders 表: {:?}",
        tables.rows
    );
    let recorded = events.lock().unwrap();
    assert!(
        recorded
            .iter()
            .any(|(tid, phase)| phase == "import" && tid == task_id),
        "导入阶段进度必须携带原始 task_id（不得追加 ::import）: {recorded:?}"
    );
    assert!(
        recorded.iter().all(|(tid, _)| tid == task_id),
        "筛选与导入阶段应统一使用同一 task_id: {recorded:?}"
    );
    // 任务结束后取消注册表不应残留
    assert!(!fx.core.db_cancel_sql_io(task_id));
}
