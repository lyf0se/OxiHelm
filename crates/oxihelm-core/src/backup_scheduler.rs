//! 数据库定时备份调度与保留策略（备份只读导出落盘，恢复复用 `db_import_sql` 风控）。
//!
//! 安全与隔离要点：
//! - 任务清单保存在保险库 SQLite 的 `sealed_configs` 表中（主密钥加密，随主密码轮换事务原子重加密），
//!   并兼容迁移旧版 `db_backup_jobs.json`（旧密封文件或明文）；
//! - 每个任务在 `output_dir` 下写入专属子目录 `<job_id>/`，保留策略只清理本任务自己的
//!   `<prefix>_<时间戳>.sql` 成功备份文件，多个任务共享父目录互不误删；
//! - 保存目录与恢复文件路径均做存在性 / 类型校验并 `canonicalize` 规范化；
//! - 仅允许支持 SQL 转储 / 导入的引擎创建备份任务。

use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use chrono::{Duration, Utc};
use oxihelm_types::{
    ConnectionKind, DbBackupJob, DbBackupRunResult, DbBackupRunSummary, DbBackupScheduleKind,
    DbDumpSqlInput, DbImportSqlInput, DbImportSqlResult, OxiError, OxiResult, SaveDbBackupJobInput,
};
use serde::{Deserialize, Serialize};

pub(crate) use crate::backup_paths::apply_retention;
use crate::backup_paths::{backup_job_dir_name, canonicalize_dir, strip_verbatim_prefix};
use crate::backup_retry::backup_backoff_secs;
use crate::OxiHelmCore;

/// 保险库 `sealed_configs` 表中的任务清单键名。
const BACKUP_JOBS_CONFIG_KEY: &str = "db_backup_jobs";
/// 旧版独立密封文件（`db_backup_jobs.json`）的 AAD 与密文头标识（仅用于一次性迁移）。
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

impl OxiHelmCore {
    fn has_sealed_backup_store(&self) -> OxiResult<bool> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        Ok(guard.get_sealed_config(BACKUP_JOBS_CONFIG_KEY)?.is_some())
    }

    /// 旧版 `db_backup_jobs.json` 若存在则安全清理；删除失败必须传播，避免明文旧文件长期遗留。
    fn cleanup_legacy_backup_file(&self) -> OxiResult<()> {
        let legacy_path = PathBuf::from(self.vault_status()?.data_dir).join("db_backup_jobs.json");
        if legacy_path.is_file() {
            fs::remove_file(&legacy_path).map_err(|e| {
                OxiError::Storage(format!(
                    "清理旧版备份任务清单失败（{}）: {e}",
                    legacy_path.display()
                ))
            })?;
        }
        Ok(())
    }

    /// 读取备份任务清单：优先保险库 `sealed_configs` 表；不存在时才一次性迁移旧版
    /// `db_backup_jobs.json`（旧密封格式或历史明文），迁移成功后删除旧文件。
    /// 数据库中已有清单时绝不读取/覆盖旧文件，仅安全清理残留旧文件。
    pub(crate) fn read_backup_store(&self) -> OxiResult<BackupStoreFile> {
        let _store_lock = self.acquire_backup_store_lock()?;
        self.read_backup_store_under_lock()
    }

    /// 已持有 `backup_jobs_store.lock` 时使用的无锁内部读取（避免同进程重入文件锁死锁）。
    fn read_backup_store_under_lock(&self) -> OxiResult<BackupStoreFile> {
        let existing = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.get_sealed_config(BACKUP_JOBS_CONFIG_KEY)?
        };
        if let Some(plain) = existing {
            self.cleanup_legacy_backup_file()?;
            return serde_json::from_slice(&plain)
                .map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")));
        }
        self.migrate_legacy_backup_store_under_lock()
    }

    /// 轮换前处理旧版独立清单文件：
    /// - `sealed_configs` 尚无记录：迁移进保险库（随后随本次轮换事务一起重加密）；
    /// - 已有数据库记录：绝不覆盖，仅清理/隔离旧文件并传播清理错误。
    pub(crate) fn migrate_legacy_backup_file(&self) -> OxiResult<()> {
        // 迁移是「读旧文件 → 写 sealed_configs」的 RMW，必须与 save/record/delete 共用同一把清单锁
        let _store_lock = self.acquire_backup_store_lock()?;
        let legacy_path = PathBuf::from(self.vault_status()?.data_dir).join("db_backup_jobs.json");
        if !legacy_path.is_file() {
            return Ok(());
        }
        if self.has_sealed_backup_store()? {
            return self.cleanup_legacy_backup_file();
        }
        let _ = self.migrate_legacy_backup_store_under_lock()?;
        Ok(())
    }

    /// 已持有清单锁时的旧版清单迁移：若期间已有新任务写入 sealed_configs 则绝不覆盖。
    fn migrate_legacy_backup_store_under_lock(&self) -> OxiResult<BackupStoreFile> {
        if self.has_sealed_backup_store()? {
            // 并发/重入保护：已有保险库记录时绝不覆盖，仅清理旧文件并返回现有清单
            self.cleanup_legacy_backup_file()?;
            return self.read_backup_store_under_lock();
        }
        let legacy_path = PathBuf::from(self.vault_status()?.data_dir).join("db_backup_jobs.json");
        if !legacy_path.is_file() {
            return Ok(BackupStoreFile::default());
        }
        let raw = fs::read_to_string(&legacy_path)
            .map_err(|e| OxiError::Storage(format!("读取旧版备份任务文件失败: {e}")))?;
        let json_text = if let Some(sealed) = raw.trim().strip_prefix(BACKUP_JOBS_SEALED_PREFIX) {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            let plain = guard.open_config_bytes(BACKUP_JOBS_AAD, sealed.trim())?;
            String::from_utf8(plain)
                .map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")))?
        } else {
            raw
        };
        let store: BackupStoreFile = serde_json::from_str(&json_text)
            .map_err(|e| OxiError::Storage(format!("解析备份任务失败: {e}")))?;
        self.write_backup_store(&store)?;
        // 迁移成功后删除旧文件；删除失败必须传播（下次调用会再次尝试清理）
        self.cleanup_legacy_backup_file()?;
        Ok(store)
    }

    pub(crate) fn write_backup_store(&self, store: &BackupStoreFile) -> OxiResult<()> {
        let data = serde_json::to_vec(store)
            .map_err(|e| OxiError::Storage(format!("序列化备份任务失败: {e}")))?;
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.put_sealed_config(BACKUP_JOBS_CONFIG_KEY, &data)
    }

    /// 将一次任务执行结果（成功或失败）写入任务清单并推进 next_run_at；落盘失败必须向上传播。
    pub(crate) fn record_backup_run(
        &self,
        job_id: &str,
        success: bool,
        message: String,
        file_path: &str,
        elapsed_ms: u64,
    ) -> OxiResult<()> {
        let _store_lock = self.acquire_backup_store_lock()?;
        let mut fresh = self.read_backup_store_under_lock()?;
        let Some(slot) = fresh.jobs.iter_mut().find(|j| j.id == job_id) else {
            return Err(OxiError::Validation("备份任务已不存在".into()));
        };
        {
            let now = Utc::now();
            slot.last_run_at = Some(now.to_rfc3339());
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
            // 失败时把指数退避后的下次执行时间持久化进任务清单（重启后仍生效），
            // 成功则按任务调度规则（间隔 / 每小时 / 每日 / 每周 + 时区）计算下次执行时间。
            let next_run_at = if success {
                crate::backup_schedule::next_run_for_job(slot, now).to_rfc3339()
            } else {
                let consecutive = slot.recent_runs.iter().take_while(|r| !r.success).count() as u32;
                let backoff_secs = backup_backoff_secs(consecutive);
                (now + Duration::seconds(backoff_secs)).to_rfc3339()
            };
            slot.next_run_at = next_run_at;
        }
        self.write_backup_store(&fresh)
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
        Ok(self.read_backup_store()?.jobs)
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
        // 校验调度类型/时刻/星期/时区并得到规范化规格（非法输入 fail-closed 拒绝保存）
        let spec = crate::backup_schedule::parse_schedule(&input)?;
        let interval = spec.interval_hours;
        let retention = input.retention_count.clamp(1, 200);
        let _store_lock = self.acquire_backup_store_lock()?;
        let mut store = self.read_backup_store_under_lock()?;
        let now = Utc::now();
        let next_run = crate::backup_schedule::compute_next_run_at(&spec, now).to_rfc3339();
        let time_of_day_value =
            if spec.kind == DbBackupScheduleKind::Interval && input.time_of_day.is_none() {
                None
            } else {
                Some(format!("{:02}:{:02}", spec.hour, spec.minute))
            };
        let timezone_value = input
            .timezone
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let existing = input
            .id
            .as_deref()
            .and_then(|id| store.jobs.iter().find(|j| j.id == id).cloned());
        static JOB_ID_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let next_id = existing
            .as_ref()
            .map(|j| j.id.clone())
            .unwrap_or_else(|| loop {
                let seq = JOB_ID_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let candidate = format!("job_{}_{}", Utc::now().timestamp_millis(), seq);
                if !store.jobs.iter().any(|j| j.id == candidate) {
                    break candidate;
                }
            });
        let job = DbBackupJob {
            id: next_id,
            name: input.name.trim().to_string(),
            connection_id: input.connection_id,
            database: input.database.trim().to_string(),
            interval_hours: interval,
            schedule_kind: spec.kind,
            time_of_day: time_of_day_value,
            weekday: spec.weekday.map(|d| d as u8),
            timezone: timezone_value,
            output_dir: output_dir.display().to_string(),
            retention_count: retention,
            enabled: input.enabled,
            next_run_at: match existing.as_ref() {
                Some(j) if !crate::backup_schedule::schedule_changed(j, &spec) => {
                    j.next_run_at.clone()
                }
                _ => next_run,
            },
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
        self.write_backup_store(&store)?;
        Ok(job)
    }

    pub fn delete_backup_job(&self, id: &str) -> OxiResult<bool> {
        // 与执行链共享任务级 in-flight 锁：任务正在转储时禁止删除（避免留下未登记备份/退避污染）
        let _inflight = self.try_begin_backup_inflight(id)?;
        let _store_lock = self.acquire_backup_store_lock()?;
        let mut store = self.read_backup_store_under_lock()?;
        let before = store.jobs.len();
        store.jobs.retain(|j| j.id != id);
        let removed = store.jobs.len() != before;
        if removed {
            self.write_backup_store(&store)?;
        }
        Ok(removed)
    }

    pub(crate) async fn run_backup_job_inner(
        &self,
        job: &DbBackupJob,
    ) -> OxiResult<DbBackupRunResult> {
        let job_id = job.id.as_str();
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
                self.record_backup_run(
                    job_id,
                    false,
                    message,
                    "",
                    start.elapsed().as_millis() as u64,
                )?;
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
            Ok(res) => (
                true,
                format!("备份成功（{} 字节）", res.bytes_written),
                res.bytes_written,
            ),
            Err(e) => {
                // 清理失败任务可能遗留的半成品，避免被保留策略误当成功备份计数
                if file_path.is_file() {
                    let _ = fs::remove_file(&file_path);
                }
                (false, format!("备份失败: {e}"), 0)
            }
        };

        if success {
            self.register_successful_backup(
                job_id,
                &job_dir,
                &prefix,
                job.retention_count,
                &file_path,
                message.clone(),
                elapsed_ms,
            )?;
        } else {
            self.record_backup_run(
                job_id,
                false,
                message.clone(),
                &file_path.display().to_string(),
                elapsed_ms,
            )?;
        }

        dump_result?;
        Ok(DbBackupRunResult {
            job_id: job.id.clone(),
            file_path: file_path.display().to_string(),
            size_bytes,
            elapsed_ms,
            message,
        })
    }

    /// 共享执行链（手动「立即备份」与调度器共用）：先校验任务存在、获取任务级互斥，再预写退避栅栏
    /// （写失败 fail-closed 不转储），成功后清除栅栏；中途锁库清理成功时清除栅栏并返回错误；
    /// 其它失败持久化退避栅栏后再返回错误。
    async fn run_backup_job_guarded(&self, job_id: &str) -> OxiResult<DbBackupRunResult> {
        // 先拿任务级 in-flight 锁（删除操作也必须拿同一把锁），再加载任务快照：
        // 执行期间删除被阻塞，且无效任务 ID 在写栅栏前即被拒绝。
        let _inflight = self.try_begin_backup_inflight(job_id)?;
        let job = self.load_backup_job(job_id)?;
        self.arm_backup_guard(job_id)?;
        match self.run_backup_job_inner(&job).await {
            Ok(result) => {
                self.clear_backup_failure(job_id)?;
                Ok(result)
            }
            Err(err @ (OxiError::VaultLocked | OxiError::VaultNotInitialized)) => {
                let clear_err = self.clear_backup_failure(job_id).err();
                Err(clear_err.unwrap_or(err))
            }
            Err(err) => Err(self.handle_backup_job_failure(job_id, err)),
        }
    }

    /// 手动「立即备份」：同样经过共享预写栅栏链（失败会持久化退避栅栏），
    /// 但允许用户显式重试，不检查调度冷却期。
    pub async fn run_backup_job_now(&self, job_id: &str) -> OxiResult<DbBackupRunResult> {
        self.run_backup_job_guarded(job_id).await
    }

    pub async fn run_due_backup_jobs(&self) -> OxiResult<usize> {
        // 保险库处于锁定 / 未初始化属于正常状态：安静跳过，不当作调度故障上报
        let jobs = match self.list_backup_jobs() {
            Ok(jobs) => jobs,
            Err(OxiError::VaultLocked | OxiError::VaultNotInitialized) => return Ok(0),
            Err(err) => return Err(err),
        };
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
        let mut first_error: Option<OxiError> = None;
        for id in due {
            if self.backup_cooldown_active(&id)? {
                continue;
            }
            // 共享执行链内部完成预写栅栏 / 成功清除 / 失败持久退避
            match self.run_backup_job_guarded(&id).await {
                Ok(_) => count += 1,
                // 中途锁库：不吞掉此前任务的错误，向上传播
                Err(err @ (OxiError::VaultLocked | OxiError::VaultNotInitialized)) => {
                    return Err(first_error.unwrap_or(err));
                }
                Err(err) => {
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }
        }
        match first_error {
            Some(err) => Err(err),
            None => Ok(count),
        }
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
