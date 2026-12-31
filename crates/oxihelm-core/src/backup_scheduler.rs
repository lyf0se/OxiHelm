//! 数据库定时备份调度与保留策略（备份只读导出落盘，恢复复用 `db_import_sql` 风控）。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::{Duration, Utc};
use oxihelm_types::{
    DbBackupJob, DbBackupRunResult, DbBackupRunSummary, DbDumpSqlInput, DbImportSqlInput,
    DbImportSqlResult, OxiError, OxiResult, SaveDbBackupJobInput,
};
use serde::{Deserialize, Serialize};

use crate::OxiHelmCore;

#[derive(Debug, Default, Serialize, Deserialize)]
struct BackupStoreFile {
    jobs: Vec<DbBackupJob>,
}

fn read_store(path: &Path) -> OxiResult<BackupStoreFile> {
    if !path.is_file() {
        return Ok(BackupStoreFile::default());
    }
    let text = fs::read_to_string(path)
        .map_err(|e| OxiError::Storage(format!("读取备份任务文件失败: {e}")))?;
    serde_json::from_str(&text).map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")))
}

fn write_store(path: &Path, store: &BackupStoreFile) -> OxiResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| OxiError::Storage(format!("创建备份任务目录失败: {e}")))?;
    }
    let data = serde_json::to_string_pretty(store)
        .map_err(|e| OxiError::Storage(format!("序列化备份任务失败: {e}")))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, data)
        .map_err(|e| OxiError::Storage(format!("写入备份任务临时文件失败: {e}")))?;
    fs::rename(&tmp, path).map_err(|e| OxiError::Storage(format!("原子保存备份任务失败: {e}")))?;
    Ok(())
}

fn apply_retention(dir: &Path, prefix: &str, keep: u32) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with(prefix) && name.ends_with(".sql") {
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
    fn backup_jobs_path(&self) -> OxiResult<PathBuf> {
        Ok(PathBuf::from(self.vault_status()?.data_dir).join("db_backup_jobs.json"))
    }

    pub fn list_backup_jobs(&self) -> OxiResult<Vec<DbBackupJob>> {
        Ok(read_store(&self.backup_jobs_path()?)?.jobs)
    }

    pub fn save_backup_job(&self, input: SaveDbBackupJobInput) -> OxiResult<DbBackupJob> {
        if input.name.trim().is_empty() || input.connection_id.trim().is_empty() {
            return Err(OxiError::Validation("任务名称与目标连接不能为空".into()));
        }
        if input.output_dir.trim().is_empty() {
            return Err(OxiError::Validation("备份保存目录不能为空".into()));
        }
        let interval = input.interval_hours.clamp(1, 24 * 30);
        let retention = input.retention_count.clamp(1, 200);
        let path = self.backup_jobs_path()?;
        let mut store = read_store(&path)?;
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
            output_dir: input.output_dir.trim().to_string(),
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
        write_store(&path, &store)?;
        Ok(job)
    }

    pub fn delete_backup_job(&self, id: &str) -> OxiResult<bool> {
        let path = self.backup_jobs_path()?;
        let mut store = read_store(&path)?;
        let before = store.jobs.len();
        store.jobs.retain(|j| j.id != id);
        let removed = store.jobs.len() != before;
        if removed {
            write_store(&path, &store)?;
        }
        Ok(removed)
    }

    pub async fn run_backup_job_now(&self, job_id: &str) -> OxiResult<DbBackupRunResult> {
        let path = self.backup_jobs_path()?;
        let job = read_store(&path)?
            .jobs
            .into_iter()
            .find(|j| j.id == job_id)
            .ok_or_else(|| OxiError::Validation("备份任务不存在".into()))?;
        let start = Instant::now();
        let out_dir = PathBuf::from(job.output_dir.trim());
        fs::create_dir_all(&out_dir).map_err(|e| {
            OxiError::Execution(format!("创建备份目录失败（{}）: {e}", out_dir.display()))
        })?;
        let stamp = Utc::now().format("%Y%m%d_%H%M%S");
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
        let file_path = out_dir.join(format!("{prefix}_{stamp}.sql"));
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
                apply_retention(&out_dir, &prefix, job.retention_count);
                (
                    true,
                    format!("备份成功（{} 字节）", res.bytes_written),
                    res.bytes_written,
                )
            }
            Err(e) => (false, format!("备份失败: {e}"), 0),
        };

        if let Ok(mut fresh) = read_store(&path) {
            if let Some(slot) = fresh.jobs.iter_mut().find(|j| j.id == job_id) {
                slot.last_run_at = Some(Utc::now().to_rfc3339());
                slot.next_run_at =
                    (Utc::now() + Duration::hours(slot.interval_hours as i64)).to_rfc3339();
                slot.last_status = if success { "ok".into() } else { "error".into() };
                slot.recent_runs.insert(
                    0,
                    DbBackupRunSummary {
                        ran_at: Utc::now().to_rfc3339(),
                        file_path: file_path.display().to_string(),
                        success,
                        message: message.clone(),
                        elapsed_ms,
                    },
                );
                slot.recent_runs.truncate(20);
            }
            write_store(&path, &fresh)?;
        }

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
        input: DbImportSqlInput,
    ) -> OxiResult<DbImportSqlResult> {
        let task_id = format!("restore_{}", Utc::now().timestamp_millis());
        self.db_import_sql(input, task_id, |_| {}).await
    }
}
