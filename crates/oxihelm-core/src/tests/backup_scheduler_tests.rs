//! 备份调度器保留策略与失败冷却回归测试（位于 tests/ 目录，避免撑大源码模块行数）。

use crate::backup_scheduler::{apply_retention, backup_job_dir_name, is_job_backup_file};
use crate::OxiHelmCore;
use chrono::{Duration, Utc};
use std::fs;

#[test]
fn backup_job_dir_name_sanitizes_path_separators() {
    assert_eq!(backup_job_dir_name("job_123-abc"), "job_123-abc");
    assert_eq!(backup_job_dir_name("../evil"), "___evil");
    assert_eq!(backup_job_dir_name(""), "job");
}

#[test]
fn is_job_backup_file_matches_only_own_timestamped_sql_names() {
    let prefix = "main_abc12345";
    assert!(is_job_backup_file(
        "main_abc12345_20260101_120000_123.sql",
        prefix
    ));
    assert!(!is_job_backup_file(
        "main_abc12345_20260101_120000_123.sql.bak",
        prefix
    ));
    assert!(!is_job_backup_file(
        "other_abc12345_20260101_120000_123.sql",
        prefix
    ));
    assert!(!is_job_backup_file("main_abc12345_manual.sql", prefix));
    assert!(!is_job_backup_file("main_abc12345_.sql", prefix));
}

#[test]
fn apply_retention_keeps_newest_and_ignores_foreign_files() {
    let dir = std::env::temp_dir().join(format!("oxihelm_retention_unit_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let prefix = "main_abc12345";
    for i in 1..=3 {
        fs::write(dir.join(format!("{prefix}_2026010{i}_000000_000.sql")), "x").unwrap();
    }
    fs::write(dir.join("manual-notes.sql"), "keep").unwrap();
    fs::write(dir.join(format!("{prefix}_readme.txt")), "keep").unwrap();
    apply_retention(&dir, prefix, 2);
    assert_eq!(
        fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).count(),
        4
    );
    assert!(dir.join("manual-notes.sql").is_file());
    assert!(dir.join(format!("{prefix}_readme.txt")).is_file());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn due_job_precheck_failure_marks_error_and_is_not_hot_retried() {
    use oxihelm_types::{
        ConnectionKind, EnvironmentTag, SaveConnectionInput, SaveDbBackupJobInput,
    };
    let dir = std::env::temp_dir().join(format!("oxihelm_due_unit_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Due#2026pass").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "到点源".to_string(),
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
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "到点任务".to_string(),
            connection_id: conn.id.clone(),
            database: String::new(),
            interval_hours: 1,
            output_dir: dir.join("due-out").to_string_lossy().into_owned(),
            retention_count: 1,
            enabled: true,
        })
        .unwrap();
    // 手动把 next_run_at 改为过去，使任务到点
    let mut store = core.read_backup_store().unwrap();
    store.jobs[0].next_run_at = (Utc::now() - Duration::minutes(5)).to_rfc3339();
    core.write_backup_store(&store).unwrap();
    // 删除连接制造预检失败
    core.delete_connection(&conn.id).unwrap();

    // 失败不再被调度器静默吞掉：向上返回错误，同时已记录失败状态并推进 next_run_at
    assert!(core.run_due_backup_jobs().await.is_err());
    let after = core
        .list_backup_jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == job.id)
        .unwrap();
    assert_eq!(after.last_status, "error");
    assert_eq!(after.recent_runs.len(), 1);
    assert!(!after.recent_runs[0].success);
    // 失败后 next_run_at 持久化按指数退避推进（首次 120s），调度器下一 tick 不会热重试
    let secs = |rfc: &str| {
        chrono::DateTime::parse_from_rfc3339(rfc)
            .unwrap()
            .with_timezone(&Utc)
            .signed_duration_since(Utc::now())
            .num_seconds()
    };
    assert!(
        (60..=180).contains(&secs(&after.next_run_at)),
        "首次失败退避约 120s: {}",
        after.next_run_at
    );
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    let again = core
        .list_backup_jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == job.id)
        .unwrap();
    assert_eq!(again.recent_runs.len(), 1);
    // 人为把 next_run_at 拨回过去再到期：连续第 2 次失败退避翻倍（240s）
    let mut store = core.read_backup_store().unwrap();
    store.jobs[0].next_run_at = (Utc::now() - Duration::minutes(5)).to_rfc3339();
    core.write_backup_store(&store).unwrap();
    assert!(core.run_due_backup_jobs().await.is_err());
    let twice = core
        .list_backup_jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == job.id)
        .unwrap();
    assert_eq!(twice.recent_runs.len(), 2);
    assert!(
        (180..=300).contains(&secs(&twice.next_run_at)),
        "连续失败退避约 240s: {}",
        twice.next_run_at
    );
    // 模拟应用重启：退避后的 next_run_at 已持久化，重启后同样不会热重试
    drop(core);
    let restarted = OxiHelmCore::open_at(&dir).unwrap();
    restarted.vault_unlock("Due#2026pass").unwrap();
    let after_restart = restarted
        .list_backup_jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == job.id)
        .unwrap();
    assert_eq!(after_restart.recent_runs.len(), 2);
    assert!(
        secs(&after_restart.next_run_at) > 60,
        "重启后仍保持退避: {}",
        after_restart.next_run_at
    );
    assert_eq!(restarted.run_due_backup_jobs().await.unwrap(), 0);
    let _ = fs::remove_dir_all(&dir);
}
