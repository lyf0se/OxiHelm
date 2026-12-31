//! 数据库定时备份调度与保留策略（备份只读导出落盘，恢复复用 `db_import_sql` 风控）。
//!
//! 安全与隔离要点：
//! - 任务清单 `db_backup_jobs.json` 使用保险库主密钥做 AES-256-GCM 加密落盘（兼容读取旧版明文文件）；
//! - 每个任务在 `output_dir` 下写入专属子目录 `<job_id>/`，保留策略只清理本任务自己的
//!   `<prefix>_<时间戳>.sql` 成功备份文件，多个任务共享父目录互不误删；
//! - 保存目录与恢复文件路径均做存在性 / 类型校验并 `canonicalize` 规范化；
//! - 仅允许支持 SQL 转储 / 导入的引擎创建备份任务。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::{Duration, Utc};
use oxihelm_types::{
    ConnectionKind, DbBackupJob, DbBackupRunResult, DbBackupRunSummary, DbDumpSqlInput,
    DbImportSqlInput, DbImportSqlResult, OxiError, OxiResult, SaveDbBackupJobInput,
};
use serde::{Deserialize, Serialize};

use crate::OxiHelmCore;

/// 备份任务清单加密落盘的 AAD 与密文头标识。
const BACKUP_JOBS_AAD: &str = "oxihelm:backup-jobs:v1";
const BACKUP_JOBS_SEALED_PREFIX: &str = "OXIHELM_SEALED_V1:";

/// 支持 SQL 转储 / 导入的引擎白名单（与 `sql_dump_conn` / `sql_io` 能力保持单一真相）。
pub fn backup_supported_kind(kind: ConnectionKind) -> bool {
    matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Clickhouse
            | ConnectionKind::Sqlserver
            | ConnectionKind::Oracle
    )
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct BackupStoreFile {
    pub(crate) jobs: Vec<DbBackupJob>,
}

/// 剥离 Windows `canonicalize` 产生的 `\\?\` 扩展前缀，保留用户可读的绝对路径。
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

/// 校验并规范化目录路径：拒绝指向文件，自动创建缺失目录后 `canonicalize`。
fn canonicalize_dir(raw: &str, label: &str) -> OxiResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation(format!("{label}不能为空")));
    }
    let dir = PathBuf::from(trimmed);
    if dir.exists() && !dir.is_dir() {
        return Err(OxiError::Validation(format!(
            "{label}不是有效目录：{}",
            dir.display()
        )));
    }
    fs::create_dir_all(&dir)
        .map_err(|e| OxiError::Execution(format!("创建{label}失败（{}）: {e}", dir.display())))?;
    let canonical = fs::canonicalize(&dir)
        .map_err(|e| OxiError::Execution(format!("解析{label}失败（{}）: {e}", dir.display())))?;
    Ok(strip_verbatim_prefix(canonical))
}

/// 将任务 ID 转为安全的专属子目录名，保证任务之间互不覆盖/误删。
fn backup_job_dir_name(job_id: &str) -> String {
    let cleaned: String = job_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "job".into()
    } else {
        cleaned
    }
}

/// 判断文件名是否为本任务生成的成功备份文件（`<prefix>_<纯数字/下划线时间戳>.sql`）。
fn is_job_backup_file(name: &str, prefix: &str) -> bool {
    let Some(rest) = name.strip_prefix(prefix).and_then(|s| s.strip_prefix('_')) else {
        return false;
    };
    let Some(stamp) = rest.strip_suffix(".sql") else {
        return false;
    };
    !stamp.is_empty() && stamp.chars().all(|c| c.is_ascii_digit() || c == '_')
}

/// 仅清理任务专属子目录内由本任务生成的旧备份文件，绝不触碰父目录或其他任务文件。
fn apply_retention(job_dir: &Path, prefix: &str, keep: u32) {
    let Ok(entries) = fs::read_dir(job_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if is_job_backup_file(&name, prefix) {
                let modified = e.metadata().and_then(|m| m.modified()).ok()?;
                Some((e.path(), modified))
            } else {
                None
            }
        })
        .collect();
    files.sort_by_key(|b| std::cmp::Reverse(b.1));
    for (old_path, _) in files.into_iter().skip(keep.max(1) as usize) {
        let _ = fs::remove_file(old_path);
    }
}

impl OxiHelmCore {
    pub(crate) fn backup_jobs_path(&self) -> OxiResult<PathBuf> {
        Ok(PathBuf::from(self.vault_status()?.data_dir).join("db_backup_jobs.json"))
    }

    pub(crate) fn read_backup_store(&self, path: &Path) -> OxiResult<BackupStoreFile> {
        if !path.is_file() {
            return Ok(BackupStoreFile::default());
        }
        let raw = fs::read_to_string(path)
            .map_err(|e| OxiError::Storage(format!("读取备份任务文件失败: {e}")))?;
        let json_text = if let Some(sealed) = raw.trim().strip_prefix(BACKUP_JOBS_SEALED_PREFIX) {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            let plain = guard.open_config_bytes(BACKUP_JOBS_AAD, sealed.trim())?;
            String::from_utf8(plain)
                .map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")))?
        } else {
            // 兼容旧版本明文 db_backup_jobs.json：读取后下次保存自动改为加密落盘
            raw
        };
        serde_json::from_str(&json_text)
            .map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")))
    }

    pub(crate) fn write_backup_store(&self, path: &Path, store: &BackupStoreFile) -> OxiResult<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| OxiError::Storage(format!("创建备份任务目录失败: {e}")))?;
        }
        let data = serde_json::to_vec(store)
            .map_err(|e| OxiError::Storage(format!("序列化备份任务失败: {e}")))?;
        let sealed = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.seal_config_bytes(BACKUP_JOBS_AAD, &data)?
        };
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, format!("{BACKUP_JOBS_SEALED_PREFIX}{sealed}"))
            .map_err(|e| OxiError::Storage(format!("写入备份任务临时文件失败: {e}")))?;
        fs::rename(&tmp, path)
            .map_err(|e| OxiError::Storage(format!("原子保存备份任务失败: {e}")))?;
        Ok(())
    }

    /// 将一次任务执行结果（成功或失败）写入任务清单并推进 next_run_at。
    fn record_backup_run(
        &self,
        path: &Path,
        job_id: &str,
        success: bool,
        message: String,
        file_path: &str,
        elapsed_ms: u64,
    ) -> OxiResult<()> {
        let mut fresh = self.read_backup_store(path)?;
        if let Some(slot) = fresh.jobs.iter_mut().find(|j| j.id == job_id) {
            let now = Utc::now();
            slot.last_run_at = Some(now.to_rfc3339());
            slot.next_run_at = (now + Duration::hours(slot.interval_hours as i64)).to_rfc3339();
            slot.last_status = if success { "ok".into() } else { "error".into() };
            slot.recent_runs.insert(
                0,
                DbBackupRunSummary {
                    ran_at: now.to_rfc3339(),
                    file_path: file_path.to_string(),
                    success,
                    message,
                    elapsed_ms,
                },
            );
            slot.recent_runs.truncate(20);
        }
        self.write_backup_store(path, &fresh)
    }

    /// 校验目标连接存在且其引擎支持 SQL 转储 / 导入。
    fn ensure_backup_connection_supported(&self, connection_id: &str) -> OxiResult<()> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        let conn = guard.get_connection_summary(connection_id.trim())?;
        if !backup_supported_kind(conn.kind) {
            return Err(OxiError::Validation(format!(
                "当前连接引擎（{:?}）不支持 SQL 备份/恢复，仅支持 MySQL / MariaDB / PostgreSQL / SQLite / ClickHouse / SQL Server / Oracle",
                conn.kind
            )));
        }
        Ok(())
    }

    pub fn list_backup_jobs(&self) -> OxiResult<Vec<DbBackupJob>> {
        Ok(self.read_backup_store(&self.backup_jobs_path()?)?.jobs)
    }

    pub fn save_backup_job(&self, input: SaveDbBackupJobInput) -> OxiResult<DbBackupJob> {
        if input.name.trim().is_empty() || input.connection_id.trim().is_empty() {
            return Err(OxiError::Validation("任务名称与目标连接不能为空".into()));
        }
        if input.output_dir.trim().is_empty() {
            return Err(OxiError::Validation("备份保存目录不能为空".into()));
        }
        self.ensure_backup_connection_supported(&input.connection_id)?;
        let output_dir = canonicalize_dir(&input.output_dir, "备份保存目录")?;
        let interval = input.interval_hours.clamp(1, 24 * 30);
        let retention = input.retention_count.clamp(1, 200);
        let path = self.backup_jobs_path()?;
        let mut store = self.read_backup_store(&path)?;
        let next_run = (Utc::now() + Duration::hours(interval as i64)).to_rfc3339();
        let existing = input
            .id
            .as_deref()
            .and_then(|id| store.jobs.iter().find(|j| j.id == id).cloned());
        let next_id = existing
            .as_ref()
            .map(|j| j.id.clone())
            .unwrap_or_else(|| format!("job_{}", Utc::now().timestamp_millis()));
        let job = DbBackupJob {
            id: next_id,
            name: input.name.trim().to_string(),
            connection_id: input.connection_id,
            database: input.database.trim().to_string(),
            interval_hours: interval,
            output_dir: output_dir.display().to_string(),
            retention_count: retention,
            enabled: input.enabled,
            next_run_at: existing
                .as_ref()
                .map(|j| j.next_run_at.clone())
                .unwrap_or(next_run),
            last_run_at: existing.as_ref().and_then(|j| j.last_run_at.clone()),
            last_status: existing
                .as_ref()
                .map(|j| j.last_status.clone())
                .unwrap_or_else(|| "never".into()),
            recent_runs: existing.map(|j| j.recent_runs).unwrap_or_default(),
        };
        if let Some(slot) = store.jobs.iter_mut().find(|j| j.id == job.id) {
            *slot = job.clone();
        } else {
            store.jobs.push(job.clone());
        }
        self.write_backup_store(&path, &store)?;
        Ok(job)
    }

    pub fn delete_backup_job(&self, id: &str) -> OxiResult<bool> {
        let path = self.backup_jobs_path()?;
        let mut store = self.read_backup_store(&path)?;
        let before = store.jobs.len();
        store.jobs.retain(|j| j.id != id);
        let removed = store.jobs.len() != before;
        if removed {
            self.write_backup_store(&path, &store)?;
        }
        Ok(removed)
    }

    pub async fn run_backup_job_now(&self, job_id: &str) -> OxiResult<DbBackupRunResult> {
        let path = self.backup_jobs_path()?;
        let job = self
            .read_backup_store(&path)?
            .jobs
            .into_iter()
            .find(|j| j.id == job_id)
            .ok_or_else(|| OxiError::Validation("备份任务不存在".into()))?;
        let start = Instant::now();
        // 预检失败（连接失效 / 引擎不支持 / 目录非法 / 子目录创建失败）也必须落失败记录并推进 next_run_at，
        // 避免后台调度器吞掉错误后每分钟静默重试且界面永远显示 never。
        let precheck: OxiResult<PathBuf> = (|| {
            self.ensure_backup_connection_supported(&job.connection_id)?;
            let parent_dir = canonicalize_dir(&job.output_dir, "备份保存目录")?;
            let job_dir = parent_dir.join(backup_job_dir_name(&job.id));
            fs::create_dir_all(&job_dir).map_err(|e| {
                OxiError::Execution(format!(
                    "创建任务备份子目录失败（{}）: {e}",
                    job_dir.display()
                ))
            })?;
            Ok(job_dir)
        })();
        let job_dir = match precheck {
            Ok(dir) => dir,
            Err(e) => {
                let message = format!("备份失败: {e}");
                let _ = self.record_backup_run(
                    &path,
                    job_id,
                    false,
                    message,
                    "",
                    start.elapsed().as_millis() as u64,
                );
                return Err(e);
            }
        };
        let stamp = Utc::now().format("%Y%m%d_%H%M%S_%3f");
        let safe_name: String = job
            .database
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        let prefix = format!(
            "{}_{}",
            if safe_name.is_empty() {
                "db"
            } else {
                &safe_name
            },
            job.connection_id.chars().take(8).collect::<String>()
        );
        let mut file_path = job_dir.join(format!("{prefix}_{stamp}.sql"));
        let mut seq = 1u32;
        while file_path.exists() {
            file_path = job_dir.join(format!("{prefix}_{stamp}_{seq}.sql"));
            seq += 1;
        }
        let task_id = format!("backup_{}_{}", job.id, start.elapsed().as_nanos());

        let dump_result = self
            .db_dump_sql(
                DbDumpSqlInput {
                    connection_id: job.connection_id.clone(),
                    database: if job.database.trim().is_empty() {
                        None
                    } else {
                        Some(job.database.clone())
                    },
                    tables: Vec::new(),
                    output_path: file_path.display().to_string(),
                    include_schema: true,
                    include_data: true,
                    drop_if_exists: true,
                },
                task_id,
                |_| {},
            )
            .await;

        let elapsed_ms = start.elapsed().as_millis() as u64;
        let (success, message, size_bytes) = match &dump_result {
            Ok(res) => {
                apply_retention(&job_dir, &prefix, job.retention_count);
                (
                    true,
                    format!("备份成功（{} 字节）", res.bytes_written),
                    res.bytes_written,
                )
            }
            Err(e) => {
                // 清理失败任务可能遗留的半成品，避免被保留策略误当成功备份计数
                if file_path.is_file() {
                    let _ = fs::remove_file(&file_path);
                }
                (false, format!("备份失败: {e}"), 0)
            }
        };

        let _ = self.record_backup_run(
            &path,
            job_id,
            success,
            message.clone(),
            &file_path.display().to_string(),
            elapsed_ms,
        );

        dump_result?;
        Ok(DbBackupRunResult {
            job_id: job.id,
            file_path: file_path.display().to_string(),
            size_bytes,
            elapsed_ms,
            message,
        })
    }

    pub async fn run_due_backup_jobs(&self) -> OxiResult<usize> {
        let jobs = self.list_backup_jobs()?;
        let now = Utc::now();
        let due: Vec<String> = jobs
            .into_iter()
            .filter(|j| j.enabled)
            .filter(|j| {
                chrono::DateTime::parse_from_rfc3339(&j.next_run_at)
                    .map(|t| t.with_timezone(&Utc) <= now)
                    .unwrap_or(false)
            })
            .map(|j| j.id)
            .collect();
        let mut count = 0usize;
        for id in due {
            if self.run_backup_job_now(&id).await.is_ok() {
                count += 1;
            }
        }
        Ok(count)
    }

    pub async fn restore_sql_backup(
        &self,
        mut input: DbImportSqlInput,
    ) -> OxiResult<DbImportSqlResult> {
        let raw_path = input.file_path.trim();
        if raw_path.is_empty() {
            return Err(OxiError::Validation("备份 SQL 文件路径不能为空".into()));
        }
        let file = PathBuf::from(raw_path);
        if !file.is_file() {
            return Err(OxiError::Validation(format!(
                "备份 SQL 文件不存在：{}",
                file.display()
            )));
        }
        let canonical = fs::canonicalize(&file).map_err(|e| {
            OxiError::Validation(format!(
                "解析备份 SQL 文件路径失败（{}）: {e}",
                file.display()
            ))
        })?;
        input.file_path = strip_verbatim_prefix(canonical).display().to_string();
        let task_id = format!("restore_{}", Utc::now().timestamp_millis());
        self.db_import_sql(input, task_id, |_| {}).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let dir =
            std::env::temp_dir().join(format!("oxihelm_retention_unit_{}", std::process::id()));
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
        let store_path = core.backup_jobs_path().unwrap();
        let mut store = core.read_backup_store(&store_path).unwrap();
        store.jobs[0].next_run_at = (Utc::now() - Duration::minutes(5)).to_rfc3339();
        core.write_backup_store(&store_path, &store).unwrap();
        // 删除连接制造预检失败
        core.delete_connection(&conn.id).unwrap();

        assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
        let after = core
            .list_backup_jobs()
            .unwrap()
            .into_iter()
            .find(|j| j.id == job.id)
            .unwrap();
        assert_eq!(after.last_status, "error");
        assert_eq!(after.recent_runs.len(), 1);
        assert!(!after.recent_runs[0].success);
        // 已推进 next_run_at：再次调度不会立即重复执行
        assert_eq!(core.run_due_backup_jobs().await.unwrap(), 0);
        let again = core
            .list_backup_jobs()
            .unwrap()
            .into_iter()
            .find(|j| j.id == job.id)
            .unwrap();
        assert_eq!(again.recent_runs.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
