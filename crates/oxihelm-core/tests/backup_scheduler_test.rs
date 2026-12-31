use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbImportSqlInput, DbQueryInput, EnvironmentTag, SaveConnectionInput,
    SaveDbBackupJobInput,
};

#[tokio::test]
async fn test_backup_job_save_run_and_restore() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Bk#2026pass").unwrap();

    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "备份源".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: dir.join("src.sqlite").to_string_lossy().into_owned(),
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
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO note (body) VALUES ('hello-backup');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let out_dir = dir.join("backups");
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "每小时备份".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 1,
            output_dir: out_dir.to_string_lossy().into_owned(),
            retention_count: 3,
            enabled: true,
        })
        .unwrap();
    assert_eq!(core.list_backup_jobs().unwrap().len(), 1);

    let run = core.run_backup_job_now(&job.id).await.unwrap();
    assert!(
        std::path::Path::new(&run.file_path).is_file(),
        "{}",
        run.message
    );
    assert!(run.size_bytes > 0);

    let target_db = dir.join("restored.sqlite");
    let target = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "恢复目标".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: target_db.to_string_lossy().into_owned(),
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
    let res = core
        .restore_sql_backup(DbImportSqlInput {
            connection_id: target.id.clone(),
            database: None,
            file_path: run.file_path.clone(),
            continue_on_error: false,
            confirmed: true,
            confirm_phrase: Some("恢复目标".to_string()),
        })
        .await
        .unwrap();
    assert!(res.executed_count > 0);
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: target.id.clone(),
            database: None,
            sql: "SELECT body FROM note".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(rows.rows[0][0], serde_json::json!("hello-backup"));

    assert!(core.delete_backup_job(&job.id).unwrap());
    assert!(core.list_backup_jobs().unwrap().is_empty());
    core.vault_lock().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
