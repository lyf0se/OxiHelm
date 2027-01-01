use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbImportSqlInput, DbQueryInput, EnvironmentTag, SaveConnectionInput,
    SaveDbBackupJobInput, VaultChangePasswordInput,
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
            ..Default::default()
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

fn sqlite_conn_input(name: &str, db_path: &str) -> SaveConnectionInput {
    SaveConnectionInput {
        id: None,
        name: name.to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: db_path.to_string(),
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
    }
}

#[tokio::test]
async fn test_backup_jobs_are_encrypted_isolated_and_validated() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_iso_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Iso#2026pass").unwrap();

    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("隔离源", db_path.to_str().unwrap()))
        .unwrap();
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO note (body) VALUES ('iso');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let shared_parent = dir.join("shared-backups");
    let job_a = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "任务A-加密清单".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 24,
            output_dir: shared_parent.to_str().unwrap().to_string(),
            retention_count: 1,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    let job_b = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "任务B-同父目录".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 24,
            output_dir: shared_parent.to_str().unwrap().to_string(),
            retention_count: 1,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    assert_ne!(job_a.id, job_b.id);

    // 任务清单保存在保险库 SQLite 的 encrypted sealed_configs 表中：不再生成独立 JSON 文件，
    // 且保险库数据库文件字节中不得出现任务名/目录明文
    assert!(
        !dir.join("db_backup_jobs.json").exists(),
        "任务清单应迁入保险库 SQLite，不再独立落盘"
    );
    let vault_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
    let contains_plain = |needle: &str| {
        vault_bytes
            .windows(needle.len())
            .any(|window| window == needle.as_bytes())
    };
    assert!(!contains_plain("任务A-加密清单"));
    assert!(!contains_plain("shared-backups"));
    assert_eq!(core.list_backup_jobs().unwrap().len(), 2);

    // 两个任务共享父目录但各自写入专属子目录，保留策略互不误删
    let run_b = core.run_backup_job_now(&job_b.id).await.unwrap();
    let run_a1 = core.run_backup_job_now(&job_a.id).await.unwrap();
    let run_a2 = core.run_backup_job_now(&job_a.id).await.unwrap();
    assert!(std::path::Path::new(&run_b.file_path).is_file());
    assert!(std::path::Path::new(&run_a2.file_path).is_file());
    let dir_a = std::path::Path::new(&run_a1.file_path)
        .parent()
        .unwrap()
        .to_path_buf();
    let dir_b = std::path::Path::new(&run_b.file_path)
        .parent()
        .unwrap()
        .to_path_buf();
    assert_ne!(dir_a, dir_b, "每个任务必须使用独立子目录");
    let sql_count = |d: &std::path::Path| {
        std::fs::read_dir(d)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
            .count()
    };
    assert_eq!(sql_count(&dir_a), 1, "任务A 保留 1 份旧备份");
    assert_eq!(sql_count(&dir_b), 1, "任务A 的清理不得删除任务B 的备份");
    assert!(std::path::Path::new(&run_b.file_path).is_file());

    // 不支持的引擎（Redis）不得创建定时备份任务
    let redis = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "缓存".to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: 6379,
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
    let redis_job = core.save_backup_job(SaveDbBackupJobInput {
        id: None,
        name: "Redis 任务".to_string(),
        connection_id: redis.id,
        database: String::new(),
        interval_hours: 24,
        output_dir: shared_parent.to_str().unwrap().to_string(),
        retention_count: 3,
        enabled: true,
        ..Default::default()
    });
    assert!(redis_job.is_err(), "Redis 等不支持引擎必须在保存阶段被拒绝");

    // 备份目录指向普通文件时拒绝保存
    let a_file = dir.join("not-a-dir.txt");
    std::fs::write(&a_file, "x").unwrap();
    let bad_dir_job = core.save_backup_job(SaveDbBackupJobInput {
        id: None,
        name: "坏目录".to_string(),
        connection_id: conn.id.clone(),
        database: "main".to_string(),
        interval_hours: 24,
        output_dir: a_file.to_str().unwrap().to_string(),
        retention_count: 3,
        enabled: true,
        ..Default::default()
    });
    assert!(bad_dir_job.is_err(), "输出目录指向文件时必须拒绝");

    // 恢复不存在的文件必须在风控/导入前就给出明确校验错误
    let missing = core
        .restore_sql_backup(DbImportSqlInput {
            connection_id: conn.id.clone(),
            database: None,
            file_path: dir.join("missing.sql").to_str().unwrap().to_string(),
            continue_on_error: false,
            confirmed: true,
            confirm_phrase: Some("隔离源".to_string()),
        })
        .await;
    assert!(missing.is_err());
    assert!(missing.unwrap_err().to_string().contains("不存在"));

    core.vault_lock().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_backup_jobs_survive_master_password_rotation() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_rot_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Old#2026pass").unwrap();

    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("轮换源", db_path.to_str().unwrap()))
        .unwrap();
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO note (body) VALUES ('rot');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
    let out_dir = dir.join("rot-backups");
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "轮换前任务".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 24,
            output_dir: out_dir.to_str().unwrap().to_string(),
            retention_count: 3,
            enabled: true,
            ..Default::default()
        })
        .unwrap();

    core.vault_change_password(VaultChangePasswordInput {
        old_password: "Old#2026pass".to_string(),
        new_password: "New#2026pass".to_string(),
    })
    .unwrap();

    // 主密码轮换后清单仍可解密，且可继续保存/执行任务
    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].id, job.id);
    let second = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "轮换后新任务".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 24,
            output_dir: out_dir.to_str().unwrap().to_string(),
            retention_count: 3,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(core.list_backup_jobs().unwrap().len(), 2);
    let run = core.run_backup_job_now(&second.id).await.unwrap();
    assert!(std::path::Path::new(&run.file_path).is_file());

    // 清单密文不出现明文任务名（主密钥轮换在同一事务内原子重加密 sealed_configs）；
    // 锁定后不可读，用新主密码解锁后可读
    let vault_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
    assert!(!vault_bytes
        .windows("轮换前任务".len())
        .any(|window| window == "轮换前任务".as_bytes()));
    core.vault_lock().unwrap();
    assert!(core.list_backup_jobs().is_err());
    core.vault_unlock("New#2026pass").unwrap();
    assert_eq!(core.list_backup_jobs().unwrap().len(), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_backup_precheck_failure_records_status_and_advances_next_run() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_pre_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Pre#2026pass").unwrap();

    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("预检源", db_path.to_str().unwrap()))
        .unwrap();
    let out_dir = dir.join("pre-backups");
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "预检任务".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 1,
            output_dir: out_dir.to_str().unwrap().to_string(),
            retention_count: 3,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    let before_next = job.next_run_at.clone();
    // 删除连接制造预检失败（连接失效）
    core.delete_connection(&conn.id).unwrap();
    let err = core.run_backup_job_now(&job.id).await;
    assert!(err.is_err());

    let after = core
        .list_backup_jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == job.id)
        .unwrap();
    assert_eq!(
        after.last_status, "error",
        "预检失败必须落 last_status=error"
    );
    assert!(after.last_run_at.is_some());
    assert_ne!(
        after.next_run_at, before_next,
        "next_run_at 必须推进，避免后台每分钟静默重试"
    );
    assert_eq!(after.recent_runs.len(), 1);
    assert!(!after.recent_runs[0].success);
    assert!(
        after.recent_runs[0].message.contains("备份失败"),
        "{}",
        after.recent_runs[0].message
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_legacy_backup_jobs_json_is_migrated_into_vault_and_removed() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_legacy_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Legacy#2026pass").unwrap();
    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("迁移源", db_path.to_str().unwrap()))
        .unwrap();
    let legacy = serde_json::json!({
        "jobs": [{
            "id": "job_legacy_1",
            "name": "旧版任务",
            "connectionId": conn.id,
            "database": "main",
            "intervalHours": 24,
            "outputDir": dir.join("legacy-out").to_string_lossy(),
            "retentionCount": 3,
            "enabled": true,
            "lastRunAt": null,
            "nextRunAt": "2099-01-01T00:00:00Z",
            "lastStatus": "never",
            "recentRuns": []
        }]
    });
    let legacy_path = dir.join("db_backup_jobs.json");
    std::fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].id, "job_legacy_1");
    assert!(!legacy_path.exists(), "迁移后应删除旧版明文 JSON 文件");
    // 迁移结果已写入保险库，后续读取不再依赖旧文件
    assert_eq!(core.list_backup_jobs().unwrap()[0].name, "旧版任务");
    core.vault_lock().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

fn legacy_job_json(conn_id: &str, output_dir: &str, name: &str) -> serde_json::Value {
    serde_json::json!({
        "jobs": [{
            "id": "job_legacy_only",
            "name": name,
            "connectionId": conn_id,
            "database": "main",
            "intervalHours": 24,
            "outputDir": output_dir,
            "retentionCount": 3,
            "enabled": true,
            "lastRunAt": null,
            "nextRunAt": "2099-01-01T00:00:00Z",
            "lastStatus": "never",
            "recentRuns": []
        }]
    })
}

#[tokio::test]
async fn test_legacy_file_never_overwrites_existing_vault_jobs_and_is_cleaned() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_nooverwrite_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("NoOver#2026pass").unwrap();
    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("新任务源", db_path.to_str().unwrap()))
        .unwrap();
    let out_dir = dir.join("new-out");
    let mut created = Vec::new();
    for name in ["新任务一", "新任务二"] {
        created.push(
            core.save_backup_job(SaveDbBackupJobInput {
                id: None,
                name: name.to_string(),
                connection_id: conn.id.clone(),
                database: "main".to_string(),
                interval_hours: 24,
                output_dir: out_dir.to_str().unwrap().to_string(),
                retention_count: 3,
                enabled: true,
                ..Default::default()
            })
            .unwrap(),
        );
    }
    assert_eq!(core.list_backup_jobs().unwrap().len(), 2);

    // 放入仅含旧任务 A 的旧版 JSON：数据库已有 2 个新任务，轮换时绝不覆盖
    let legacy_path = dir.join("db_backup_jobs.json");
    let legacy = legacy_job_json(&conn.id, out_dir.to_str().unwrap(), "旧任务A");
    std::fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

    core.vault_change_password(VaultChangePasswordInput {
        old_password: "NoOver#2026pass".to_string(),
        new_password: "NoOver#2027pass".to_string(),
    })
    .unwrap();

    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(
        jobs.len(),
        2,
        "已有数据库记录时旧文件不得覆盖 sealed_configs"
    );
    let names: Vec<&str> = jobs.iter().map(|j| j.name.as_str()).collect();
    assert!(
        names.contains(&"新任务一") && names.contains(&"新任务二"),
        "{names:?}"
    );
    assert!(!names.contains(&"旧任务A"));
    assert!(!legacy_path.exists(), "旧版清单文件必须被安全清理");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[tokio::test]
async fn test_legacy_cleanup_failure_is_propagated_before_rotation() {
    let dir = std::env::temp_dir().join(format!("oxihelm_bk_cleanfail_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Clean#2026pass").unwrap();
    let db_path = dir.join("src.sqlite");
    let conn = core
        .save_connection(sqlite_conn_input("清理源", db_path.to_str().unwrap()))
        .unwrap();
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "现有任务".to_string(),
            connection_id: conn.id.clone(),
            database: "main".to_string(),
            interval_hours: 24,
            output_dir: dir.join("out").to_str().unwrap().to_string(),
            retention_count: 3,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    let legacy_path = dir.join("db_backup_jobs.json");
    let legacy = legacy_job_json(&conn.id, dir.join("out").to_str().unwrap(), "旧任务A");
    std::fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();
    // Windows 下以不共享删除的方式独占打开旧文件：删除失败必须向上传播并阻止轮换
    use std::os::windows::fs::OpenOptionsExt;
    let hold = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&legacy_path)
        .unwrap();

    let res = core.vault_change_password(VaultChangePasswordInput {
        old_password: "Clean#2026pass".to_string(),
        new_password: "Clean#2027pass".to_string(),
    });
    assert!(res.is_err(), "旧文件清理失败必须阻止轮换并返回错误");
    // 轮换未发生：旧密码仍可解锁，现有任务未被覆盖
    core.vault_lock().unwrap();
    assert!(core.vault_unlock("Clean#2027pass").is_err());
    core.vault_unlock("Clean#2026pass").unwrap();
    // 释放文件占用后读取清单：现有任务未被覆盖，旧文件已被清理
    drop(hold);
    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].id, job.id);
    assert!(!legacy_path.exists());
    // 释放文件占用后重试轮换成功并清理旧文件
    core.vault_change_password(VaultChangePasswordInput {
        old_password: "Clean#2026pass".to_string(),
        new_password: "Clean#2027pass".to_string(),
    })
    .unwrap();
    assert!(!legacy_path.exists());
    let _ = std::fs::remove_dir_all(&dir);
}
