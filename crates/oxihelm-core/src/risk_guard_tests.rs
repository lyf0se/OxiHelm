//! 迭代 A 风控 / 事务 / 会话回收回归测试（P0-2 / P0-3）。

use std::path::{Path, PathBuf};

use oxihelm_types::{
    ConnectionKind, DbColumnMapping, DbDataImportConflictMode, DbImportDataInput, DbImportSqlInput,
    DbMultiQueryInput, DbQueryInput, DbTxExecuteInput, EnvironmentTag, OxiError,
    SaveConnectionInput,
};

use crate::OxiHelmCore;

static CORE_SESSION_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_core_{tag}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn save_sqlite(core: &OxiHelmCore, host: &Path, name: &str, read_only: bool) -> String {
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: host.to_string_lossy().to_string(),
        port: 0,
        username: None,
        database: Some("main".to_string()),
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
    .unwrap()
    .id
}

async fn exec_ok(core: &OxiHelmCore, conn_id: &str, sql: &str) {
    core.db_execute_query(DbQueryInput {
        connection_id: conn_id.to_string(),
        database: None,
        sql: sql.to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn test_import_sql_file_pre_scans_content_and_classifies_levels() {
    let _serial = CORE_SESSION_TEST_LOCK.lock().await;
    let dir = temp_dir("import_sql_scan");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ImportScan#2026").unwrap();
    let db = dir.join("import.db");
    let conn_id = save_sqlite(&core, &db, "导入测试库", false);
    exec_ok(
        &core,
        &conn_id,
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'a');",
    )
    .await;

    let write_sql = |name: &str, content: &str| -> String {
        let p = dir.join(name);
        std::fs::write(&p, content).unwrap();
        p.to_string_lossy().to_string()
    };

    // 1) 含 DROP（换行绕过）的 .sql：未确认必须被 L2 拦截
    let drop_file = write_sql(
        "drop_newline.sql",
        "CREATE TABLE tmp_x (id INT);\nDROP\nTABLE tmp_x;\n",
    );
    let blocked = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: drop_file.clone(),
                continue_on_error: false,
                confirmed: false,
                confirm_phrase: None,
            },
            "t-drop-1".into(),
            |_| {},
        )
        .await;
    assert!(matches!(blocked, Err(OxiError::RiskBlocked(_))));
    let blocked_msg = blocked.unwrap_err().to_string();
    assert!(
        blocked_msg.contains("高危"),
        "应命中 L2 高危定级: {blocked_msg}"
    );

    // 2) 确认口令错误仍必须被拦
    let wrong_phrase = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: drop_file.clone(),
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
            },
            "t-drop-2".into(),
            |_| {},
        )
        .await;
    assert!(matches!(wrong_phrase, Err(OxiError::RiskBlocked(_))));

    // 3) 注释绕过 DROP/**/TABLE 同样命中 L2
    let drop_comment = write_sql("drop_comment.sql", "DROP/**/TABLE items;");
    let blocked_comment = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: drop_comment,
                continue_on_error: false,
                confirmed: false,
                confirm_phrase: None,
            },
            "t-drop-3".into(),
            |_| {},
        )
        .await;
    assert!(matches!(blocked_comment, Err(OxiError::RiskBlocked(_))));

    // 4) 含 UPDATE 的文件（L1）未确认被拦，确认后放行
    let update_file = write_sql("update.sql", "UPDATE items SET name = 'b' WHERE id = 1;");
    let blocked_l1 = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: update_file.clone(),
                continue_on_error: false,
                confirmed: false,
                confirm_phrase: None,
            },
            "t-upd-1".into(),
            |_| {},
        )
        .await;
    let l1_msg = blocked_l1.unwrap_err().to_string();
    assert!(l1_msg.contains("二次确认"), "应命中 L1 二次确认: {l1_msg}");

    let ok_update = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: update_file,
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "t-upd-2".into(),
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(ok_update.executed_count, 1);
    assert_eq!(ok_update.failed_count, 0);

    // 5) 纯只读文件 L0 无需确认直接放行
    let select_file = write_sql("select.sql", "SELECT 1;");
    let ok_select = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: conn_id.clone(),
                database: None,
                file_path: select_file,
                continue_on_error: false,
                confirmed: false,
                confirm_phrase: None,
            },
            "t-select".into(),
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(ok_select.executed_count, 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_import_data_file_replace_escalates_to_l2() {
    let _serial = CORE_SESSION_TEST_LOCK.lock().await;
    let dir = temp_dir("import_replace");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ImportReplace#2026").unwrap();
    let db = dir.join("replace.db");
    let conn_id = save_sqlite(&core, &db, "覆盖导入库", false);
    exec_ok(
        &core,
        &conn_id,
        "CREATE TABLE dst_items (id INTEGER PRIMARY KEY, name TEXT);",
    )
    .await;
    let csv = dir.join("data.csv");
    std::fs::write(&csv, "name\nAlice\n").unwrap();
    let csv_path = csv.to_string_lossy().to_string();
    let preview = core
        .db_preview_data_file(oxihelm_types::DbDataPreviewInput {
            file_path: csv_path.clone(),
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(10),
            sheet: None,
        })
        .unwrap();
    let mappings: Vec<DbColumnMapping> = preview
        .columns
        .iter()
        .map(|c| DbColumnMapping {
            source_column: c.name.clone(),
            target_column: c.name.clone(),
            empty_as_null: true,
        })
        .collect();

    let make_input = |mode, confirmed, phrase: Option<&str>| DbImportDataInput {
        connection_id: conn_id.clone(),
        database: None,
        table: "dst_items".to_string(),
        file_path: csv_path.clone(),
        format: None,
        delimiter: None,
        has_header: Some(true),
        sheet: None,
        mappings: mappings.clone(),
        batch_size: Some(100),
        conflict_mode: mode,
        continue_on_error: false,
        confirmed,
        confirm_phrase: phrase.map(str::to_string),
    };

    // Abort 模式仅需 L1 二次确认
    let abort_blocked = core
        .db_import_data_file(
            make_input(DbDataImportConflictMode::Abort, false, None),
            "d-1".into(),
            |_| {},
        )
        .await;
    let abort_msg = abort_blocked.unwrap_err().to_string();
    assert!(abort_msg.contains("二次确认"), "Abort 应为 L1: {abort_msg}");

    // Replace 覆写升格 L2：未确认直接被红线拦截
    let replace_blocked = core
        .db_import_data_file(
            make_input(DbDataImportConflictMode::Replace, false, None),
            "d-2".into(),
            |_| {},
        )
        .await;
    let replace_msg = replace_blocked.unwrap_err().to_string();
    assert!(
        replace_msg.contains("高危"),
        "Replace 应升格为 L2: {replace_msg}"
    );

    // Replace 确认口令错误仍拦截
    let replace_wrong = core
        .db_import_data_file(
            make_input(DbDataImportConflictMode::Replace, true, Some("NOPE")),
            "d-3".into(),
            |_| {},
        )
        .await;
    assert!(matches!(replace_wrong, Err(OxiError::RiskBlocked(_))));

    // 输入正确连接名口令后放行并完成导入
    let ok = core
        .db_import_data_file(
            make_input(DbDataImportConflictMode::Replace, true, Some("覆盖导入库")),
            "d-4".into(),
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(ok.imported_rows, 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_readonly_connection_begin_tx_rejected_and_vault_lock_reclaims_sessions() {
    let _serial = CORE_SESSION_TEST_LOCK.lock().await;
    let dir = temp_dir("tx_guard");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("TxGuard#2026").unwrap();

    // 1) 只读连接 begin_tx 必须拒绝且不产生活跃事务
    let ro_db = dir.join("ro.db");
    let ro_id = save_sqlite(&core, &ro_db, "只读库", true);
    let ro_res = core.db_begin_transaction(&ro_id, None).await;
    assert!(matches!(ro_res, Err(OxiError::RiskBlocked(_))));
    assert_eq!(oxihelm_db::multi_query::active_session_count(), 0);
    // 只读连接上的 CTE DML / EXPLAIN ANALYZE 写操作不得被判为 L0 绕过拦截
    for sql in [
        "WITH c AS (SELECT 1) UPDATE items SET name = 'x' WHERE id = 1",
        "EXPLAIN ANALYZE DELETE FROM items",
    ] {
        let res = core
            .db_execute_query(DbQueryInput {
                connection_id: ro_id.clone(),
                database: None,
                sql: sql.into(),
                confirmed: true,
                confirm_phrase: Some("只读库".into()),
            })
            .await;
        assert!(
            matches!(res, Err(OxiError::RiskBlocked(_))),
            "只读连接必须拦截 CTE/EXPLAIN ANALYZE 写操作: {sql}"
        );
    }

    // 2) 可写连接开启事务 + 本地文件分析会话，锁库后两者都归零
    let rw_db = dir.join("rw.db");
    let rw_id = save_sqlite(&core, &rw_db, "可写库", false);
    let tx = core.db_begin_transaction(&rw_id, None).await.unwrap();
    assert_eq!(oxihelm_db::multi_query::active_session_count(), 1);

    let file = dir.join("local.csv");
    std::fs::write(&file, "id,name\n1,a\n").unwrap();
    let session = core
        .db_open_local_data_file(file.to_string_lossy().to_string())
        .await
        .unwrap();
    assert!(!session.session_id.is_empty());
    assert_eq!(
        oxihelm_db::session_cleanup::active_local_file_session_count(),
        1
    );

    core.vault_lock().unwrap();
    assert_eq!(oxihelm_db::multi_query::active_session_count(), 0);
    assert_eq!(
        oxihelm_db::session_cleanup::active_local_file_session_count(),
        0
    );
    // 已被回收的会话不再可用
    assert!(oxihelm_db::multi_query::session_connection_id(&tx.tx_id).is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_excel_export_5000_rows_not_truncated_and_bigint_exact() {
    let _serial = CORE_SESSION_TEST_LOCK.lock().await;
    let dir = temp_dir("excel_export");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ExcelExport#2026").unwrap();
    let db = dir.join("export.db");
    let conn_id = save_sqlite(&core, &db, "导出测试库", false);
    exec_ok(
        &core,
        &conn_id,
        "CREATE TABLE big (id INTEGER PRIMARY KEY, val TEXT); \
         WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 5000) \
         INSERT INTO big SELECT x, 'v' || x FROM cnt; \
         CREATE TABLE nums (v INTEGER); INSERT INTO nums VALUES (9007199254740993);",
    )
    .await;

    let xlsx = dir.join("big_export.xlsx");
    let res = core
        .db_export_excel(oxihelm_types::DbExportExcelInput {
            connection_id: conn_id.clone(),
            database: None,
            sql: Some("SELECT id, val FROM big ORDER BY id".to_string()),
            table: None,
            file_path: xlsx.to_string_lossy().to_string(),
            max_rows: None,
        })
        .await
        .unwrap();
    assert_eq!(res.row_count, 5000);
    assert!(!res.truncated);
    assert_eq!(res.file_path, xlsx.to_string_lossy().to_string());

    let size = std::fs::metadata(&xlsx).unwrap().len();
    let preview = oxihelm_db::excel_io::preview_excel(&xlsx, size, 10_000, true, None).unwrap();
    assert_eq!(preview.rows.len(), 5000, "导出不得被 2000 行预览截断");
    assert_eq!(preview.columns.len(), 2);
    assert_eq!(preview.rows[4999][0], serde_json::json!(5000.0));

    let nums_xlsx = dir.join("nums.XLSX");
    let nums_res = core
        .db_export_excel(oxihelm_types::DbExportExcelInput {
            connection_id: conn_id.clone(),
            database: None,
            sql: None,
            table: Some("nums".to_string()),
            file_path: nums_xlsx.to_string_lossy().to_string(),
            max_rows: None,
        })
        .await
        .unwrap();
    assert_eq!(nums_res.row_count, 1);
    let nums_preview =
        oxihelm_db::excel_io::preview_excel(&nums_xlsx, 1024, 10, true, None).unwrap();
    assert_eq!(
        nums_preview.rows[0][0],
        serde_json::json!("9007199254740993"),
        "9007199254740993 经 Excel 导出往返不得失真"
    );

    // 超过 max_rows 上限时必须透传 truncated 标记与截断提示
    let clipped_xlsx = dir.join("clipped.xlsx");
    let clipped = core
        .db_export_excel(oxihelm_types::DbExportExcelInput {
            connection_id: conn_id.clone(),
            database: None,
            sql: Some("SELECT id, val FROM big ORDER BY id".to_string()),
            table: None,
            file_path: clipped_xlsx.to_string_lossy().to_string(),
            max_rows: Some(3),
        })
        .await
        .unwrap();
    assert_eq!(clipped.row_count, 3);
    assert!(clipped.truncated, "达到 max_rows 上限应标记 truncated");
    assert!(clipped.message.contains("截断"), "{}", clipped.message);
    let clipped_preview =
        oxihelm_db::excel_io::preview_excel(&clipped_xlsx, 1024, 10, true, None).unwrap();
    assert_eq!(clipped_preview.rows.len(), 3);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_tx_execute_returns_all_result_sets_and_dialect_guard_applies() {
    let _serial = CORE_SESSION_TEST_LOCK.lock().await;
    let dir = temp_dir("tx_multi");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("TxMulti#2026").unwrap();
    let db = dir.join("txmulti.db");
    let conn_id = save_sqlite(&core, &db, "事务多结果库", false);
    exec_ok(&core, &conn_id, "CREATE TABLE t (id INTEGER PRIMARY KEY);").await;

    // 1) 事务内执行多条查询返回全部结果集（不再丢弃第 2+ 个）
    let tx = core.db_begin_transaction(&conn_id, None).await.unwrap();
    // 事务会话与连接强绑定：传入其他连接 ID 必须被拒绝
    let other_id = save_sqlite(&core, &dir.join("other.db"), "其他库", false);
    let mismatch = core
        .db_execute_in_transaction(DbTxExecuteInput {
            tx_id: tx.tx_id.clone(),
            connection_id: other_id,
            sql: "SELECT 1".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(
        matches!(mismatch, Err(OxiError::Validation(_))),
        "跨连接执行事务必须被拒绝"
    );
    let res = core
        .db_execute_in_transaction(DbTxExecuteInput {
            tx_id: tx.tx_id.clone(),
            connection_id: conn_id.clone(),
            sql: "SELECT 1 AS a; SELECT NULL AS n, '' AS e;".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(res.results.len(), 2);
    assert_eq!(res.results[0].columns, vec!["a"]);
    assert!(res.results[1].rows[0][0].is_null());
    assert_eq!(res.results[1].rows[0][1], serde_json::json!(""));
    core.db_rollback_transaction(&tx.tx_id).await.unwrap();

    // 2) 多结果执行同样经服务端方言风控：空格绕过函数仍命中 L2
    let blocked = core
        .db_execute_multi_result(DbMultiQueryInput {
            connection_id: conn_id.clone(),
            database: None,
            sql: "SELECT pg_terminate_backend (123)".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(matches!(blocked, Err(OxiError::RiskBlocked(_))));

    // 3) 事务内高危 SQL 同样被拦截
    let tx2 = core.db_begin_transaction(&conn_id, None).await.unwrap();
    let blocked_tx = core
        .db_execute_in_transaction(DbTxExecuteInput {
            tx_id: tx2.tx_id.clone(),
            connection_id: conn_id.clone(),
            sql: "DROP\nTABLE t".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(matches!(blocked_tx, Err(OxiError::RiskBlocked(_))));
    core.db_rollback_transaction(&tx2.tx_id).await.unwrap();

    let _ = std::fs::remove_dir_all(&dir);
}
