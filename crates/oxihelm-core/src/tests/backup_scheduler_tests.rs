//! 备份调度器保留策略与失败冷却回归测试（位于 tests/ 目录，避免撑大源码模块行数）。

use crate::backup_paths::{apply_retention, backup_job_dir_name, is_job_backup_file};
use crate::OxiHelmCore;
use chrono::{Duration, Utc};
use std::fs;

/// 测试临时目录 RAII 清理：即使断言 panic 也会在核心实例 drop 之后释放目录。
struct TempDirCleanup(std::path::PathBuf);

impl Drop for TempDirCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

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
            ..Default::default()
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
    // 直接执行该任务（绕过调度器内存冷却）以验证持久化退避翻倍
    assert!(core.run_backup_job_now(&job.id).await.is_err());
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

async fn setup_sqlite_backup_core(
    dir: &std::path::Path,
    password: &str,
) -> (OxiHelmCore, oxihelm_types::DbBackupJob) {
    use oxihelm_types::{
        ConnectionKind, DbQueryInput, EnvironmentTag, SaveConnectionInput, SaveDbBackupJobInput,
    };
    let core = OxiHelmCore::open_at(dir).unwrap();
    core.vault_initialize(password).unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "调度源".to_string(),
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
        sql: "CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO note (body) VALUES ('x');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: None,
            name: "调度任务".to_string(),
            connection_id: conn.id,
            database: "main".to_string(),
            interval_hours: 1,
            output_dir: dir.join("out").to_string_lossy().into_owned(),
            retention_count: 3,
            enabled: true,
            ..Default::default()
        })
        .unwrap();
    let mut store = core.read_backup_store().unwrap();
    store.jobs[0].next_run_at = (Utc::now() - Duration::minutes(5)).to_rfc3339();
    core.write_backup_store(&store).unwrap();
    (core, job)
}

#[tokio::test]
async fn locked_or_uninitialized_vault_skips_quietly_and_resumes_after_unlock() {
    let dir = std::env::temp_dir().join(format!("oxihelm_due_lock_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    // 未初始化：正常状态，安静返回 Ok(0) 而非调度故障
    let uninitialized = OxiHelmCore::open_at(&dir).unwrap();
    assert_eq!(uninitialized.run_due_backup_jobs().await.unwrap(), 0);
    drop(uninitialized);

    let password = "Lock#2026pass";
    let (core, _job) = setup_sqlite_backup_core(&dir, password).await;
    // 锁库：安静返回 Ok(0)，不产生错误/告警
    core.vault_lock().unwrap();
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    // 解锁后继续调度：到点任务正常执行并记录成功
    core.vault_unlock(password).unwrap();
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 1);
    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(jobs[0].last_status, "ok");
    assert_eq!(jobs[0].recent_runs.len(), 1);
    assert!(jobs[0].recent_runs[0].success);
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn state_write_failure_uses_memory_cooldown_and_prevents_duplicate_backups() {
    let dir = std::env::temp_dir().join(format!("oxihelm_due_writefail_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "WriteFail#2026").await;
    // SQLite 触发器阻断 sealed_configs 写回（模拟状态落盘失败）
    let blocker = rusqlite::Connection::open(dir.join("oxihelm_vault.db")).unwrap();
    blocker
        .execute_batch(
            "CREATE TRIGGER block_sealed_update BEFORE UPDATE ON sealed_configs
             BEGIN SELECT RAISE(ABORT, 'blocked'); END;
             CREATE TRIGGER block_sealed_insert BEFORE INSERT ON sealed_configs
             BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
        )
        .unwrap();

    // 转储成功但状态写回失败：必须返回错误，且已生成 1 份备份
    assert!(core.run_due_backup_jobs().await.is_err());
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
            .count()
    };
    assert_eq!(count_sql(), 1);
    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(
        jobs[0].last_status, "never",
        "状态未能写回，next_run_at 仍过期"
    );

    // 写回失败时由进程内冷却兜底：下一次立即调度必须跳过，避免热重试与重复生成备份
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    assert_eq!(count_sql(), 1, "冷却期内不得重复生成备份文件");
    // 重新打开核心并解锁：独立持久重试栅栏（backup_retry_guard.json）必须跨重启生效，
    // 不得立即再次转储并在现有未登记备份之外再生成第二份文件
    drop(core);
    assert!(dir.join("backup_retry_guard.json").is_file());
    let restarted = OxiHelmCore::open_at(&dir).unwrap();
    restarted.vault_unlock("WriteFail#2026").unwrap();
    assert_eq!(restarted.run_due_backup_jobs().await.unwrap(), 0);
    assert_eq!(count_sql(), 1, "重启后栅栏仍生效，不得重复生成备份文件");
    drop(restarted);
    drop(blocker);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn lock_during_backup_cleans_unregistered_file_and_unlock_rerun_produces_single_backup() {
    let dir = std::env::temp_dir().join(format!("oxihelm_due_midlock_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "MidLock#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    fs::create_dir_all(&job_dir).unwrap();
    let unregistered = job_dir.join("mid-lock-unregistered.sql");
    fs::write(&unregistered, "-- dump").unwrap();

    // 模拟转储成功后、状态登记前保险库被锁定：必须报错并清理未登记备份文件
    core.vault_lock().unwrap();
    let err = core
        .record_success_with_cleanup(&job.id, &unregistered, "备份成功".into(), 5)
        .unwrap_err();
    assert!(matches!(err, oxihelm_types::OxiError::VaultLocked));
    assert!(!unregistered.exists(), "中途锁库不得留下未登记备份文件");

    // 解锁后再次调度：任务仍到期可执行，且最终只有 1 份成功备份
    core.vault_unlock("MidLock#2026").unwrap();
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 1);
    let count_sql = || {
        fs::read_dir(&job_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
            .count()
    };
    assert_eq!(
        count_sql(),
        1,
        "解锁后再次调度应只生成 1 份备份，不得出现重复"
    );
    let jobs = core.list_backup_jobs().unwrap();
    assert_eq!(jobs[0].last_status, "ok");
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn retention_runs_only_after_registration_and_lock_failure_keeps_old_backup() {
    let dir = std::env::temp_dir().join(format!("oxihelm_retention_lock_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "Retain#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    fs::create_dir_all(&job_dir).unwrap();
    let prefix = format!(
        "main_{}",
        job.connection_id.chars().take(8).collect::<String>()
    );
    let old_backup = job_dir.join(format!("{prefix}_20260101_000000_000.sql"));
    let new_backup = job_dir.join(format!("{prefix}_20261231_235959_000.sql"));
    fs::write(&old_backup, "-- old backup").unwrap();
    fs::write(&new_backup, "-- new backup").unwrap();

    // 状态登记前中途锁库：只清理本次新文件，旧备份不得被保留策略提前删除
    core.vault_lock().unwrap();
    let err = core
        .register_successful_backup(
            &job.id,
            &job_dir,
            &prefix,
            1,
            &new_backup,
            "备份成功".into(),
            3,
        )
        .unwrap_err();
    assert!(matches!(err, oxihelm_types::OxiError::VaultLocked));
    assert!(old_backup.is_file(), "登记失败时旧备份必须保留");
    assert!(!new_backup.exists(), "仅清理本次未登记的新文件");

    // 解锁后登记成功，此时才执行保留策略：retention=1 删除旧备份、保留新备份
    core.vault_unlock("Retain#2026").unwrap();
    fs::write(&new_backup, "-- new backup").unwrap();
    core.register_successful_backup(
        &job.id,
        &job_dir,
        &prefix,
        1,
        &new_backup,
        "备份成功".into(),
        3,
    )
    .unwrap();
    assert!(new_backup.is_file(), "新备份应保留");
    assert!(
        !old_backup.exists(),
        "保留策略在登记成功后执行，旧的超额备份被清理"
    );
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn corrupted_retry_guard_fails_closed_and_quarantines() {
    let dir = std::env::temp_dir().join(format!("oxihelm_guard_corrupt_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "Corrupt#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    let guard_path = dir.join("backup_retry_guard.json");
    fs::write(&guard_path, "{broken-json").unwrap();

    // 损坏栅栏：隔离为 .corrupt 哨兵并 fail-closed，不允许继续转储
    assert!(core.run_due_backup_jobs().await.is_err());
    assert!(dir.join("backup_retry_guard.json.corrupt").is_file());
    assert!(!guard_path.exists());
    assert_eq!(count_sql(), 0, "损坏栅栏时不得生成备份");
    // 再次调度仍被 .corrupt 哨兵阻塞（fail-closed），不会重复转储
    assert!(core.run_due_backup_jobs().await.is_err());
    assert_eq!(count_sql(), 0);
    // 人工清理哨兵后恢复正常调度，仅生成 1 份备份
    fs::remove_file(dir.join("backup_retry_guard.json.corrupt")).unwrap();
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 1);
    assert_eq!(count_sql(), 1);
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn retry_guard_write_failure_aborts_before_dump_and_blocks_duplicates_across_restart() {
    let dir = std::env::temp_dir().join(format!("oxihelm_guard_write_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "GuardWrite#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    // 用同名目录占用栅栏最终路径，使原子重命名必然失败（栅栏写入错误必须传播）
    let blocked_tmp = dir.join("backup_retry_guard.json");
    fs::create_dir_all(&blocked_tmp).unwrap();

    // 栅栏写失败必须传播错误并 fail-closed：执行前中止，不生成任何未受保护的备份
    assert!(core.run_due_backup_jobs().await.is_err());
    assert_eq!(count_sql(), 0, "栅栏写失败不得先生成备份");
    drop(core);
    // 重启后同样写栅栏失败，不会重复转储
    let restarted = OxiHelmCore::open_at(&dir).unwrap();
    restarted.vault_unlock("GuardWrite#2026").unwrap();
    assert!(restarted.run_due_backup_jobs().await.is_err());
    assert_eq!(count_sql(), 0);
    fs::remove_dir_all(&blocked_tmp).unwrap();
    assert_eq!(restarted.run_due_backup_jobs().await.unwrap(), 1);
    assert_eq!(count_sql(), 1);
    restarted.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[tokio::test]
async fn unregistered_cleanup_failure_is_reported_and_keeps_file_visible() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = std::env::temp_dir().join(format!("oxihelm_cleanup_fail_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "CleanFail#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    fs::create_dir_all(&job_dir).unwrap();
    let new_file = job_dir.join("unregistered.sql");
    fs::write(&new_file, "-- dump").unwrap();
    // 独占打开使删除失败（Windows 共享冲突）
    let hold = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&new_file)
        .unwrap();

    core.vault_lock().unwrap();
    let err = core
        .record_success_with_cleanup(&job.id, &new_file, "备份成功".into(), 4)
        .unwrap_err();
    let message = err.to_string();
    assert!(
        message.contains("清理未登记备份文件失败"),
        "清理失败必须上报而非静默忽略: {message}"
    );
    assert!(
        new_file.exists(),
        "清理失败时文件仍在，错误信息保留人工处理线索"
    );
    drop(hold);
    core.vault_unlock("CleanFail#2026").unwrap();
    fs::remove_file(&new_file).unwrap();
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn manual_run_failure_persists_guard_and_blocks_followup_schedule_duplicate() {
    let dir = std::env::temp_dir().join(format!("oxihelm_manual_guard_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "ManualGuard#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    // 触发器阻断 sealed_configs 写回：手动立即备份转储成功后登记失败
    let blocker = rusqlite::Connection::open(dir.join("oxihelm_vault.db")).unwrap();
    blocker
        .execute_batch(
            "CREATE TRIGGER block_sealed_update BEFORE UPDATE ON sealed_configs
             BEGIN SELECT RAISE(ABORT, 'blocked'); END;
             CREATE TRIGGER block_sealed_insert BEFORE INSERT ON sealed_configs
             BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
        )
        .unwrap();

    assert!(core.run_backup_job_now(&job.id).await.is_err());
    assert_eq!(count_sql(), 1, "手动备份已生成 1 份未登记备份");
    // 手动「立即备份」失败也必须持久化预写栅栏，调度器随后不得再生成第 2 份
    let guard_path = dir.join("backup_retry_guard.json");
    assert!(guard_path.is_file(), "手动失败必须留下持久重试栅栏");
    let guard_text = fs::read_to_string(&guard_path).unwrap();
    assert!(guard_text.contains(&job.id));
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    assert_eq!(count_sql(), 1, "栅栏生效，后续调度不得重复转储");
    drop(blocker);
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn invalid_job_id_is_rejected_before_arming_retry_guard() {
    let dir = std::env::temp_dir().join(format!("oxihelm_invalid_job_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, _job) = setup_sqlite_backup_core(&dir, "InvalidJob#2026").await;
    let guard_path = dir.join("backup_retry_guard.json");
    let err = core.run_backup_job_now("no-such-job-id").await.unwrap_err();
    assert!(
        err.to_string().contains("备份任务不存在"),
        "无效任务 ID 应返回校验错误: {err}"
    );
    assert!(
        !guard_path.exists(),
        "无效任务 ID 不得在预写栅栏中留下污染记录"
    );
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn inflight_mutex_blocks_concurrent_manual_and_scheduled_runs() {
    let dir = std::env::temp_dir().join(format!("oxihelm_inflight_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "Inflight#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    let guard = core.try_begin_backup_inflight(&job.id).unwrap();
    // 任务执行中：手动立即备份被互斥拦截，且不写栅栏不生成文件
    let manual_err = core.run_backup_job_now(&job.id).await.unwrap_err();
    assert!(
        manual_err.to_string().contains("正在执行中"),
        "并发手动备份必须被拒绝: {manual_err}"
    );
    // 任务执行中：调度器对同一任务同样被互斥拦截
    let due_err = core.run_due_backup_jobs().await.unwrap_err();
    assert!(
        due_err.to_string().contains("正在执行中"),
        "调度器并发执行同一任务必须被拒绝: {due_err}"
    );
    assert_eq!(count_sql(), 0);
    assert!(
        !dir.join("backup_retry_guard.json").exists(),
        "互斥拒绝发生在预写栅栏之前，不得污染栅栏"
    );
    // 释放执行中守卫后可正常执行 1 次
    drop(guard);
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 1);
    assert_eq!(count_sql(), 1);
    core.vault_lock().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn two_core_instances_share_job_lock_and_serialize_guard_updates() {
    let dir = std::env::temp_dir().join(format!("oxihelm_cross_core_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core1, job) = setup_sqlite_backup_core(&dir, "CrossCore#2026").await;
    let core2 = OxiHelmCore::open_at(&dir).unwrap();
    core2.vault_unlock("CrossCore#2026").unwrap();
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    // 实例 1 持有任务级 OS 文件锁时，共享同一数据目录的实例 2 手动/调度均被拒绝
    let guard = core1.try_begin_backup_inflight(&job.id).unwrap();
    let err = core2.run_backup_job_now(&job.id).await.unwrap_err();
    assert!(
        err.to_string().contains("正在执行中"),
        "跨实例手动备份应被任务锁拒绝: {err}"
    );
    let err = core2.run_due_backup_jobs().await.unwrap_err();
    assert!(
        err.to_string().contains("正在执行中"),
        "跨实例调度同一任务应被任务锁拒绝: {err}"
    );
    assert_eq!(count_sql(), 0);
    drop(guard);
    assert_eq!(core2.run_due_backup_jobs().await.unwrap(), 1);
    assert_eq!(count_sql(), 1);

    // 两个实例并发读改写 backup_retry_guard.json：文件锁保证互相不覆盖
    std::thread::scope(|scope| {
        let c1 = &core1;
        let c2 = &core2;
        scope.spawn(move || {
            for i in 0..30 {
                c1.mark_backup_failure(&format!("job_a_{i}")).unwrap();
            }
        });
        scope.spawn(move || {
            for i in 0..30 {
                c2.mark_backup_failure(&format!("job_b_{i}")).unwrap();
            }
        });
    });
    let guard_text = fs::read_to_string(dir.join("backup_retry_guard.json")).unwrap();
    let guard_json: serde_json::Value = serde_json::from_str(&guard_text).unwrap();
    let guards = guard_json["guards"].as_object().unwrap();
    for i in 0..30 {
        assert!(
            guards.contains_key(&format!("job_a_{i}")),
            "并发写丢失 job_a_{i}"
        );
        assert!(
            guards.contains_key(&format!("job_b_{i}")),
            "并发写丢失 job_b_{i}"
        );
    }
    drop(core1);
    drop(core2);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn delete_backup_job_is_blocked_while_job_inflight_and_no_guard_pollution() {
    let dir = std::env::temp_dir().join(format!("oxihelm_delete_race_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "DeleteRace#2026").await;
    // 任务执行中（持有任务级 in-flight 锁）时，删除被协调拒绝，任务仍存在
    let guard = core.try_begin_backup_inflight(&job.id).unwrap();
    let err = core.delete_backup_job(&job.id).unwrap_err();
    assert!(
        err.to_string().contains("正在执行中"),
        "执行中的任务不得被删除: {err}"
    );
    assert!(core
        .list_backup_jobs()
        .unwrap()
        .iter()
        .any(|j| j.id == job.id));
    drop(guard);
    assert!(core.delete_backup_job(&job.id).unwrap());
    // 已删除任务再次进入共享链：直接返回「备份任务不存在」，不写预写栅栏
    let err = core.run_backup_job_now(&job.id).await.unwrap_err();
    assert!(err.to_string().contains("备份任务不存在"));
    assert!(!dir.join("backup_retry_guard.json").exists());
    // 防御性兜底：即便任务在窗口内被外部删除，登记成功结果必须失败并清理未登记备份文件
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    fs::create_dir_all(&job_dir).unwrap();
    let orphan = job_dir.join("orphan.sql");
    fs::write(&orphan, "-- dump").unwrap();
    let err = core
        .record_success_with_cleanup(&job.id, &orphan, "ok".into(), 1)
        .unwrap_err();
    assert!(err.to_string().contains("不存在"));
    assert!(
        !orphan.exists(),
        "已删除任务的未登记备份文件必须被清理，不得继续执行保留策略"
    );
    assert!(
        !dir.join("backup_retry_guard.json").exists(),
        "已删除任务不得写退避栅栏"
    );
    core.vault_lock().unwrap();
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn concurrent_backup_store_updates_do_not_lose_jobs_across_instances() {
    let dir = std::env::temp_dir().join(format!("oxihelm_store_rmw_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, first) = setup_sqlite_backup_core(&dir, "StoreRmw#2026").await;
    let conn_id = first.connection_id.clone();
    let out_dir = first.output_dir.clone();
    let mut jobs = vec![first];
    for i in 1..16 {
        let job = core
            .save_backup_job(oxihelm_types::SaveDbBackupJobInput {
                id: None,
                name: format!("并发任务-{i}"),
                connection_id: conn_id.clone(),
                database: "main".into(),
                interval_hours: 24,
                output_dir: out_dir.clone(),
                retention_count: 3,
                enabled: true,
                ..Default::default()
            })
            .unwrap();
        jobs.push(job);
    }
    let core2 = OxiHelmCore::open_at(&dir).unwrap();
    core2.vault_unlock("StoreRmw#2026").unwrap();
    std::thread::scope(|scope| {
        for (i, job) in jobs.iter().enumerate() {
            let id = job.id.clone();
            let target = if i % 2 == 0 { &core } else { &core2 };
            scope.spawn(move || {
                target
                    .record_backup_run(&id, true, format!("并发更新-{i}"), "", i as u64)
                    .unwrap();
            });
        }
    });
    let listed = core.list_backup_jobs().unwrap();
    assert_eq!(listed.len(), 16, "并发保存/更新不得丢失任务");
    for (i, job) in jobs.iter().enumerate() {
        let found = listed
            .iter()
            .find(|j| j.id == job.id)
            .unwrap_or_else(|| panic!("任务 {} 丢失", job.id));
        assert_eq!(found.last_status, "ok", "任务 {i} 状态更新丢失");
        assert_eq!(
            found.recent_runs.first().map(|r| r.message.as_str()),
            Some(format!("并发更新-{i}").as_str()),
            "任务 {i} 的运行记录被并发覆盖"
        );
    }
    drop(core2);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn locked_vault_storage_failure_preserves_guard_and_blocks_reschedule() {
    let dir = std::env::temp_dir().join(format!("oxihelm_locked_storage_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "LockedStorage#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    let count_sql = || {
        fs::read_dir(&job_dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
                    .count()
            })
            .unwrap_or(0)
    };
    core.arm_backup_guard(&job.id).unwrap();
    core.vault_lock().unwrap();
    // 保险库锁定且清理失败返回 Storage：不得被误判为任务已删除而清除栅栏
    let err = core.handle_backup_job_failure(
        &job.id,
        oxihelm_types::OxiError::Storage("清理未登记备份文件失败".into()),
    );
    assert!(matches!(err, oxihelm_types::OxiError::Storage(_)));
    let guard_text = fs::read_to_string(dir.join("backup_retry_guard.json")).unwrap();
    let guard_json: serde_json::Value = serde_json::from_str(&guard_text).unwrap();
    let entry = guard_json["guards"]
        .get(&job.id)
        .expect("锁库+Storage 失败必须保留/写入该任务的退避栅栏");
    assert!(entry["failures"].as_u64().unwrap() >= 1);
    core.vault_unlock("LockedStorage#2026").unwrap();
    // 解锁后调度器应被退避栅栏跳过，不产生重复备份
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    assert_eq!(count_sql(), 0);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[tokio::test]
async fn locked_vault_cleanup_failure_full_chain_preserves_guard_no_duplicate_after_unlock() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = std::env::temp_dir().join(format!("oxihelm_cleanup_lock_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (core, job) = setup_sqlite_backup_core(&dir, "CleanupLock#2026").await;
    let job_dir = std::path::PathBuf::from(&job.output_dir).join(backup_job_dir_name(&job.id));
    fs::create_dir_all(&job_dir).unwrap();
    let orphan = job_dir.join("unregistered_new.sql");
    fs::write(&orphan, "-- dump").unwrap();
    // 独占句柄阻止清理删除新备份文件
    let hold = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&orphan)
        .unwrap();
    core.arm_backup_guard(&job.id).unwrap();
    core.vault_lock().unwrap();
    let err = core
        .record_success_with_cleanup(&job.id, &orphan, "ok".into(), 1)
        .unwrap_err();
    assert!(
        matches!(&err, oxihelm_types::OxiError::Storage(msg) if msg.contains("清理未登记备份文件失败")),
        "锁库且清理失败应返回 Storage 清理错误: {err}"
    );
    let reported = core.handle_backup_job_failure(&job.id, err);
    assert!(matches!(reported, oxihelm_types::OxiError::Storage(_)));
    let guard_text = fs::read_to_string(dir.join("backup_retry_guard.json")).unwrap();
    let guard_json: serde_json::Value = serde_json::from_str(&guard_text).unwrap();
    assert!(
        guard_json["guards"].get(&job.id).is_some(),
        "首次返回 Storage 清理错误后必须保留退避栅栏: {guard_text}"
    );
    assert!(orphan.exists(), "清理失败时未登记文件仍在");
    drop(hold);
    core.vault_unlock("CleanupLock#2026").unwrap();
    // 解锁后再次调度被栅栏跳过，不产生第 2 份文件
    assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
    let sql_count = fs::read_dir(&job_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("sql"))
        .count();
    assert_eq!(sql_count, 1, "解锁后不得重复生成第 2 份备份文件");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn legacy_backup_migration_is_serialized_with_concurrent_save_across_instances() {
    use oxihelm_types::{
        ConnectionKind, EnvironmentTag, SaveConnectionInput, SaveDbBackupJobInput,
    };
    let dir = std::env::temp_dir().join(format!("oxihelm_migrate_lock_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let _cleanup = TempDirCleanup(dir.clone());
    let core1 = OxiHelmCore::open_at(&dir).unwrap();
    core1.vault_initialize("MigrateLock#2026").unwrap();
    let conn = core1
        .save_connection(SaveConnectionInput {
            id: None,
            name: "迁移锁源".to_string(),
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
    let out_dir = dir.join("out").display().to_string().to_string();
    fs::create_dir_all(&out_dir).unwrap();
    let legacy = serde_json::json!({
        "jobs": [{
            "id": "job_legacy_only",
            "name": "旧版迁移任务",
            "connectionId": conn.id,
            "database": "main",
            "intervalHours": 24,
            "outputDir": out_dir,
            "retentionCount": 3,
            "enabled": true,
            "lastRunAt": null,
            "nextRunAt": "2099-01-01T00:00:00Z",
            "lastStatus": "never",
            "recentRuns": []
        }]
    });
    let legacy_path = dir.join("db_backup_jobs.json");
    fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

    let core2 = OxiHelmCore::open_at(&dir).unwrap();
    core2.vault_unlock("MigrateLock#2026").unwrap();
    // 两侧同时起跑：无论谁先拿到清单锁，都不应覆盖对方结果（保存先拿锁会先迁移旧任务并追加新任务）
    let barrier = std::sync::Barrier::new(3);
    std::thread::scope(|scope| {
        let c1 = &core1;
        let wait = &barrier;
        scope.spawn(move || {
            wait.wait();
            // 触发旧版清单迁移（读旧文件 → 写 sealed_configs 的 RMW）
            let migrated = c1.list_backup_jobs().unwrap();
            let migrated_ids: Vec<&str> = migrated.iter().map(|j| j.id.as_str()).collect();
            assert!(
                migrated_ids.contains(&"job_legacy_only"),
                "迁移读取必须包含旧任务: {migrated_ids:?}"
            );
        });
        let c2 = &core2;
        let wait = &barrier;
        let conn_id = conn.id.clone();
        let out_dir = dir.join("out").display().to_string().to_string();
        scope.spawn(move || {
            wait.wait();
            c2.save_backup_job(SaveDbBackupJobInput {
                id: None,
                name: "并发新任务".to_string(),
                connection_id: conn_id,
                database: "main".to_string(),
                interval_hours: 24,
                output_dir: out_dir,
                retention_count: 3,
                enabled: true,
                ..Default::default()
            })
            .unwrap();
        });
        barrier.wait();
    });
    let jobs = core1.list_backup_jobs().unwrap();
    let ids: Vec<&str> = jobs.iter().map(|j| j.id.as_str()).collect();
    assert_eq!(jobs.len(), 2, "迁移与并发保存都必须保留: {ids:?}");
    assert!(
        ids.contains(&"job_legacy_only"),
        "迁移的旧任务被覆盖: {ids:?}"
    );
    assert!(
        jobs.iter().any(|j| j.name == "并发新任务"),
        "并发新任务丢失: {ids:?}"
    );
    assert!(!legacy_path.exists(), "迁移后旧版清单文件应被清理");
    drop(core2);
    drop(core1);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn schedule_timezone_and_time_of_day_validation() {
    use crate::backup_schedule::{parse_time_of_day, parse_timezone_offset};
    assert_eq!(parse_timezone_offset(None).unwrap(), 0);
    assert_eq!(parse_timezone_offset(Some("")).unwrap(), 0);
    assert_eq!(parse_timezone_offset(Some("UTC")).unwrap(), 0);
    assert_eq!(parse_timezone_offset(Some("utc+8")).unwrap(), 480);
    assert_eq!(parse_timezone_offset(Some("UTC+08:00")).unwrap(), 480);
    assert_eq!(parse_timezone_offset(Some("+08:00")).unwrap(), 480);
    assert_eq!(parse_timezone_offset(Some("UTC-05:30")).unwrap(), -330);
    assert_eq!(parse_timezone_offset(Some("UTC+0530")).unwrap(), 330);
    assert_eq!(parse_timezone_offset(Some("GMT-12:00")).unwrap(), -720);
    assert_eq!(parse_timezone_offset(Some("UTC+14:00")).unwrap(), 840);
    for bad in [
        "Asia/Shanghai",
        "Europe/Berlin",
        "UTC+15:00",
        "UTC+14:01",
        "UTC-13:00",
        "UTC+08:60",
        "UTC+ab",
        "UTC+",
    ] {
        assert!(
            parse_timezone_offset(Some(bad)).is_err(),
            "应拒绝时区: {bad}"
        );
    }
    assert_eq!(parse_time_of_day(None, "00:00").unwrap(), (0, 0));
    assert_eq!(parse_time_of_day(Some("09:05"), "00:00").unwrap(), (9, 5));
    assert_eq!(parse_time_of_day(Some("23:59"), "00:00").unwrap(), (23, 59));
    for bad in ["24:00", "12:60", "12:5", "12", "12:00:00", "ab:cd", ":30"] {
        assert!(
            parse_time_of_day(Some(bad), "00:00").is_err(),
            "应拒绝时刻: {bad}"
        );
    }
}

#[test]
fn schedule_compute_next_run_hourly_daily_weekly_with_offsets() {
    use crate::backup_schedule::{compute_next_run_at, ScheduleSpec};
    use oxihelm_types::DbBackupScheduleKind::{Daily, Hourly, Interval, Weekly};
    let at = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .with_timezone(&Utc)
    };
    let mk = |kind, interval_hours, hour, minute, weekday, offset_minutes| ScheduleSpec {
        kind,
        interval_hours,
        hour,
        minute,
        weekday,
        offset_minutes,
        iana_tz: None,
    };
    // 固定间隔
    assert_eq!(
        compute_next_run_at(&mk(Interval, 24, 0, 0, None, 0), at("2027-01-01T10:00:00Z")),
        at("2027-01-02T10:00:00Z")
    );
    // 每小时第 15 分
    let hourly = mk(Hourly, 1, 0, 15, None, 0);
    assert_eq!(
        compute_next_run_at(&hourly, at("2027-01-01T10:05:00Z")),
        at("2027-01-01T10:15:00Z")
    );
    assert_eq!(
        compute_next_run_at(&hourly, at("2027-01-01T10:15:00Z")),
        at("2027-01-01T11:15:00Z")
    );
    assert_eq!(
        compute_next_run_at(&hourly, at("2027-01-01T10:15:01Z")),
        at("2027-01-01T11:15:00Z")
    );
    assert_eq!(
        compute_next_run_at(&hourly, at("2027-12-31T23:30:00Z")),
        at("2028-01-01T00:15:00Z")
    );
    // 每小时 + 东八区偏移：UTC 10:05 即本地 18:05，下一次本地 18:30 → UTC 10:30
    let hourly_cn = mk(Hourly, 1, 0, 30, None, 480);
    assert_eq!(
        compute_next_run_at(&hourly_cn, at("2027-01-01T10:05:00Z")),
        at("2027-01-01T10:30:00Z")
    );
    // 每日 09:30：未到点当天、到点顺延次日、跨年
    let daily = mk(Daily, 24, 9, 30, None, 0);
    assert_eq!(
        compute_next_run_at(&daily, at("2027-01-01T08:00:00Z")),
        at("2027-01-01T09:30:00Z")
    );
    assert_eq!(
        compute_next_run_at(&daily, at("2027-01-01T09:30:00Z")),
        at("2027-01-02T09:30:00Z")
    );
    assert_eq!(
        compute_next_run_at(&daily, at("2027-12-31T10:00:00Z")),
        at("2028-01-01T09:30:00Z")
    );
    // 每日 08:00 UTC+08:00（= UTC 00:00）：跨日边界按本地日期
    let daily_cn = mk(Daily, 24, 8, 0, None, 480);
    assert_eq!(
        compute_next_run_at(&daily_cn, at("2026-12-31T23:00:00Z")),
        at("2027-01-01T00:00:00Z")
    );
    assert_eq!(
        compute_next_run_at(&daily_cn, at("2027-01-01T00:30:00Z")),
        at("2027-01-02T00:00:00Z")
    );
    // 每日 23:00 UTC-05:00：UTC 2027-01-01T03:00 为本地 2026-12-31 22:00 → 本地 23:00 即 UTC 04:00
    let daily_west = mk(Daily, 24, 23, 0, None, -300);
    assert_eq!(
        compute_next_run_at(&daily_west, at("2027-01-01T03:00:00Z")),
        at("2027-01-01T04:00:00Z")
    );
    // 每周调度（2027-01-01 为周五）
    let weekly_sun = mk(Weekly, 24, 3, 0, Some(0), 0);
    assert_eq!(
        compute_next_run_at(&weekly_sun, at("2027-01-01T10:00:00Z")),
        at("2027-01-03T03:00:00Z")
    );
    let weekly_fri_exact = mk(Weekly, 24, 10, 0, Some(5), 0);
    assert_eq!(
        compute_next_run_at(&weekly_fri_exact, at("2027-01-01T10:00:00Z")),
        at("2027-01-08T10:00:00Z")
    );
    let weekly_fri_later = mk(Weekly, 24, 11, 0, Some(5), 0);
    assert_eq!(
        compute_next_run_at(&weekly_fri_later, at("2027-01-01T10:00:00Z")),
        at("2027-01-01T11:00:00Z")
    );
    let weekly_sat = mk(Weekly, 24, 3, 0, Some(6), 0);
    assert_eq!(
        compute_next_run_at(&weekly_sat, at("2027-01-01T10:00:00Z")),
        at("2027-01-02T03:00:00Z")
    );
    // 所有结果严格晚于参考时刻
    for spec in [
        hourly,
        daily,
        daily_cn,
        daily_west,
        weekly_sun,
        weekly_fri_exact,
    ] {
        let now = at("2027-01-01T10:00:00Z");
        assert!(compute_next_run_at(&spec, now) > now);
    }
}

#[test]
fn schedule_parse_validation_and_legacy_defaults() {
    use crate::backup_schedule::{parse_schedule, schedule_changed, schedule_from_job};
    use oxihelm_types::{DbBackupJob, DbBackupScheduleKind, SaveDbBackupJobInput};
    let base = SaveDbBackupJobInput {
        name: "n".into(),
        connection_id: "c".into(),
        interval_hours: 0,
        output_dir: "o".into(),
        retention_count: 1,
        enabled: true,
        ..Default::default()
    };
    // 旧前端载荷（未传新字段）默认固定间隔，且 interval_hours 钳制为 1..=720
    let spec = parse_schedule(&base).unwrap();
    assert_eq!(spec.kind, DbBackupScheduleKind::Interval);
    assert_eq!(spec.interval_hours, 1);
    // 每周缺少 weekday / 越界 weekday / 非法时刻与 IANA 时区全部拒绝
    for bad in [
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Weekly,
            ..base.clone()
        },
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Weekly,
            weekday: Some(7),
            ..base.clone()
        },
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Daily,
            time_of_day: Some("25:00".into()),
            ..base.clone()
        },
        SaveDbBackupJobInput {
            timezone: Some("Not/AZone".into()),
            ..base.clone()
        },
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Hourly,
            weekday: Some(9),
            ..base.clone()
        },
    ] {
        assert!(parse_schedule(&bad).is_err());
    }
    let daily = SaveDbBackupJobInput {
        schedule_kind: DbBackupScheduleKind::Daily,
        time_of_day: Some("09:30".into()),
        timezone: Some("UTC+08:00".into()),
        ..base.clone()
    };
    let daily_spec = parse_schedule(&daily).unwrap();
    assert_eq!(
        (
            daily_spec.hour,
            daily_spec.minute,
            daily_spec.offset_minutes
        ),
        (9, 30, 480)
    );
    // 旧版 JSON（缺新字段）反序列化为固定间隔任务
    let legacy_json = r#"{"id":"job_1","name":"旧任务","connectionId":"c1","database":"main","intervalHours":6,"outputDir":"/tmp/x","retentionCount":3,"enabled":true,"lastRunAt":null,"nextRunAt":"2027-01-01T00:00:00+00:00","lastStatus":"never"}"#;
    let legacy: DbBackupJob = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(legacy.schedule_kind, DbBackupScheduleKind::Interval);
    assert!(legacy.time_of_day.is_none() && legacy.weekday.is_none() && legacy.timezone.is_none());
    let legacy_spec = schedule_from_job(&legacy).unwrap();
    assert_eq!(legacy_spec.interval_hours, 6);
    assert!(schedule_changed(&legacy, &daily_spec));
    let same_as_legacy = SaveDbBackupJobInput {
        interval_hours: 6,
        ..base.clone()
    };
    assert!(!schedule_changed(
        &legacy,
        &parse_schedule(&same_as_legacy).unwrap()
    ));
}

#[tokio::test]
async fn save_backup_job_persists_schedule_fields_and_rejects_invalid() {
    use oxihelm_types::{
        ConnectionKind, DbBackupScheduleKind, EnvironmentTag, SaveConnectionInput,
        SaveDbBackupJobInput,
    };
    let dir =
        std::env::temp_dir().join(format!("oxihelm_backup_sched_unit_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let _cleanup = TempDirCleanup(dir.clone());
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Due#2026pass").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "调度源".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: dir.join("sched.sqlite").to_string_lossy().into_owned(),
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
    let out_dir = dir.join("sched-out").to_string_lossy().into_owned();
    let base = SaveDbBackupJobInput {
        name: "每日备份".to_string(),
        connection_id: conn.id.clone(),
        output_dir: out_dir,
        retention_count: 3,
        enabled: true,
        interval_hours: 24,
        ..Default::default()
    };
    let job = core
        .save_backup_job(SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Daily,
            time_of_day: Some("08:30".to_string()),
            timezone: Some("UTC+08:00".to_string()),
            ..base.clone()
        })
        .unwrap();
    assert_eq!(job.schedule_kind, DbBackupScheduleKind::Daily);
    assert_eq!(job.time_of_day.as_deref(), Some("08:30"));
    assert_eq!(job.timezone.as_deref(), Some("UTC+08:00"));
    let spec = crate::backup_schedule::schedule_from_job(&job).unwrap();
    let expected = crate::backup_schedule::compute_next_run_at(&spec, Utc::now());
    let actual = chrono::DateTime::parse_from_rfc3339(&job.next_run_at)
        .unwrap()
        .with_timezone(&Utc);
    assert!(
        (actual - expected).num_seconds().abs() <= 5,
        "next_run_at={} expected={expected}",
        job.next_run_at
    );
    // 非法调度输入被拒绝且不落库
    for bad in [
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Weekly,
            time_of_day: Some("09:00".into()),
            ..base.clone()
        },
        SaveDbBackupJobInput {
            timezone: Some("Not/AZone".into()),
            ..base.clone()
        },
        SaveDbBackupJobInput {
            schedule_kind: DbBackupScheduleKind::Daily,
            time_of_day: Some("25:00".into()),
            ..base.clone()
        },
    ] {
        assert!(core.save_backup_job(bad).is_err());
    }
    assert_eq!(core.list_backup_jobs().unwrap().len(), 1);
    // 更新任务改变触发时刻 → next_run_at 重算；相同配置再次保存保持不变
    let updated = core
        .save_backup_job(SaveDbBackupJobInput {
            id: Some(job.id.clone()),
            schedule_kind: DbBackupScheduleKind::Daily,
            time_of_day: Some("09:30".into()),
            timezone: Some("UTC+08:00".into()),
            ..base.clone()
        })
        .unwrap();
    assert_eq!(updated.time_of_day.as_deref(), Some("09:30"));
    assert_ne!(updated.next_run_at, job.next_run_at);
    let again = core
        .save_backup_job(SaveDbBackupJobInput {
            id: Some(job.id.clone()),
            schedule_kind: DbBackupScheduleKind::Daily,
            time_of_day: Some("09:30".into()),
            timezone: Some("UTC+08:00".into()),
            ..base.clone()
        })
        .unwrap();
    assert_eq!(again.next_run_at, updated.next_run_at);
    // 旧版前端只传 interval_hours：调度类型回落为 interval，时刻/时区清空
    let legacy_job = core
        .save_backup_job(SaveDbBackupJobInput {
            id: Some(job.id.clone()),
            ..base.clone()
        })
        .unwrap();
    assert_eq!(legacy_job.schedule_kind, DbBackupScheduleKind::Interval);
    assert!(legacy_job.time_of_day.is_none());
    assert!(legacy_job.timezone.is_none());
    drop(core);
}

#[test]
fn schedule_iana_timezone_handles_dst_transitions_and_rejects_unknown() {
    use crate::backup_schedule::{
        compute_next_run_at, parse_schedule, parse_timezone, ScheduleSpec,
    };
    use oxihelm_types::DbBackupScheduleKind::{Daily, Hourly, Weekly};
    let at = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .with_timezone(&Utc)
    };
    let mk = |kind, hour, minute, weekday, tz: &str| {
        let (offset_minutes, iana_tz) = parse_timezone(Some(tz)).unwrap();
        ScheduleSpec {
            kind,
            interval_hours: 24,
            hour,
            minute,
            weekday,
            offset_minutes,
            iana_tz,
        }
    };
    // 无夏令时 IANA 时区（Asia/Shanghai = UTC+8）：每日 02:30 → UTC 前一日 18:30
    let sh = mk(Daily, 2, 30, None, "Asia/Shanghai");
    assert_eq!(
        compute_next_run_at(&sh, at("2027-01-01T12:00:00Z")),
        at("2027-01-01T18:30:00Z")
    );
    // Europe/Berlin 2027-03-28 02:00 夏令时前跳：02:30 缺失 → 顺延至 03:30 CEST = 01:30 UTC
    let berlin = mk(Daily, 2, 30, None, "Europe/Berlin");
    assert_eq!(
        compute_next_run_at(&berlin, at("2027-03-27T12:00:00Z")),
        at("2027-03-28T01:30:00Z")
    );
    // Europe/Berlin 2027-10-31 03:00 夏令时回拨：02:30 重复 → 取较早一次 CEST = 00:30 UTC
    assert_eq!(
        compute_next_run_at(&berlin, at("2027-10-30T12:00:00Z")),
        at("2027-10-31T00:30:00Z")
    );
    // 恰逢较早一次时严格晚于 after_utc：顺延到次日 02:30 CET = 01:30 UTC
    assert_eq!(
        compute_next_run_at(&berlin, at("2027-10-31T00:30:00Z")),
        at("2027-11-01T01:30:00Z")
    );
    // America/New_York 周一 09:00：夏令时期间 EDT = UTC-4 → 13:00 UTC
    let ny = mk(Weekly, 9, 0, Some(1), "America/New_York");
    assert_eq!(
        compute_next_run_at(&ny, at("2027-07-04T00:00:00Z")),
        at("2027-07-05T13:00:00Z")
    );
    // 每小时第 15 分在 IANA 时区：跨回拨小时不重复、不早于 after_utc
    let hourly = mk(Hourly, 0, 15, None, "Europe/Berlin");
    let next = compute_next_run_at(&hourly, at("2027-10-31T00:05:00Z"));
    assert!(next > at("2027-10-31T00:05:00Z"));
    assert_eq!(next, at("2027-10-31T00:15:00Z"));

    // 非法时区名（注入/未知）必须拒绝
    for bad in [
        "Mars/Olympus",
        "Asia/Shanghai; DROP TABLE x",
        "UTC+15:00",
        "../etc/passwd",
    ] {
        assert!(parse_timezone(Some(bad)).is_err(), "应拒绝时区: {bad}");
    }
    let input: oxihelm_types::SaveDbBackupJobInput = serde_json::from_value(serde_json::json!({
        "name": "iana-job",
        "connectionId": "conn-1",
        "database": "app",
        "intervalHours": 24,
        "outputDir": "D:/backups",
        "retentionCount": 3,
        "enabled": true,
        "scheduleKind": "daily",
        "timeOfDay": "02:30",
        "timezone": "Europe/Berlin"
    }))
    .unwrap();
    let spec = parse_schedule(&input).unwrap();
    assert!(spec.iana_tz.is_some());
    let bad_input: oxihelm_types::SaveDbBackupJobInput =
        serde_json::from_value(serde_json::json!({
            "name": "bad-job",
            "connectionId": "conn-1",
            "database": "app",
            "intervalHours": 24,
            "outputDir": "D:/backups",
            "retentionCount": 3,
            "enabled": true,
            "scheduleKind": "daily",
            "timeOfDay": "02:30",
            "timezone": "Not/AZone"
        }))
        .unwrap();
    assert!(parse_schedule(&bad_input).is_err());
}
