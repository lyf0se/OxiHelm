//! 备份调度失败退避与预写栅栏（`backup_retry_guard.json` + 进程内冷却）。
//!
//! - 执行前先写入栅栏（`arm_backup_guard`）：即使转储成功后状态写回失败或进程中途退出，
//!   重启后也会按退避时间跳过，不会重复转储未登记备份；
//! - 栅栏文件写失败或损坏均 fail-closed：传播错误并阻止本次调度（损坏文件隔离为 `.corrupt`
//!   哨兵继续阻塞调度，需人工确认后清理），绝不静默当作「无栅栏」继续执行。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{Duration, Utc};
use oxihelm_types::{DbBackupJob, OxiError, OxiResult};
use serde::{Deserialize, Serialize};

use crate::backup_scheduler::apply_retention;
use crate::OxiHelmCore;

/// 失败退避基数与上限：失败后 next_run_at 持久化推进为 now + 120s * 2^(连续失败数-1)，上限 6 小时。
const BACKUP_FAILURE_BACKOFF_BASE_SECS: i64 = 120;
const BACKUP_FAILURE_BACKOFF_MAX_SECS: i64 = 6 * 3600;

/// 计算连续失败次数对应的退避秒数（供持久化 next_run_at 与独立栅栏共用）。
pub(crate) fn backup_backoff_secs(consecutive_failures: u32) -> i64 {
    let exp = consecutive_failures.saturating_sub(1).min(8);
    BACKUP_FAILURE_BACKOFF_BASE_SECS
        .saturating_mul(1i64 << exp)
        .min(BACKUP_FAILURE_BACKOFF_MAX_SECS)
}

/// 独立于保险库的持久重试栅栏（`backup_retry_guard.json`）：
/// 当状态写回 `sealed_configs` 失败（如数据库被触发器阻断）时，`next_run_at` 无法更新，
/// 由该文件跨重启记录失败退避，防止重新打开应用后立即重复转储未登记备份。
#[derive(Debug, Default, Serialize, Deserialize)]
struct BackupRetryStore {
    #[serde(default)]
    guards: std::collections::BTreeMap<String, BackupRetryGuard>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupRetryGuard {
    next_retry_at: String,
    failures: u32,
}

impl OxiHelmCore {
    /// 获取跨实例/跨进程的栅栏文件排他锁（阻塞），保护 backup_retry_guard.json 的读改写。
    fn acquire_retry_guard_lock(&self) -> OxiResult<std::fs::File> {
        let dir = PathBuf::from(self.vault_status()?.data_dir);
        fs::create_dir_all(&dir)
            .map_err(|e| OxiError::Storage(format!("创建备份重试栅栏目录失败: {e}")))?;
        let path = dir.join("backup_retry_guard.lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|e| OxiError::Storage(format!("打开备份重试栅栏锁文件失败: {e}")))?;
        file.lock()
            .map_err(|e| OxiError::Storage(format!("获取备份重试栅栏文件锁失败: {e}")))?;
        Ok(file)
    }

    /// 获取跨实例/跨进程的备份任务清单读改写排他锁（阻塞），保护 SQLite `sealed_configs` 的 RMW。
    pub(crate) fn acquire_backup_store_lock(&self) -> OxiResult<std::fs::File> {
        let dir = PathBuf::from(self.vault_status()?.data_dir);
        fs::create_dir_all(&dir)
            .map_err(|e| OxiError::Storage(format!("创建备份任务清单锁目录失败: {e}")))?;
        let path = dir.join("backup_jobs_store.lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|e| OxiError::Storage(format!("打开备份任务清单锁文件失败: {e}")))?;
        file.lock()
            .map_err(|e| OxiError::Storage(format!("获取备份任务清单文件锁失败: {e}")))?;
        Ok(file)
    }

    fn retry_store_path(&self) -> OxiResult<PathBuf> {
        Ok(PathBuf::from(self.vault_status()?.data_dir).join("backup_retry_guard.json"))
    }

    /// 读取栅栏文件：缺失视为空；存在但读取/解析失败时隔离为 `.corrupt` 哨兵并返回错误（fail-closed）。
    fn read_retry_store(&self) -> OxiResult<BackupRetryStore> {
        let path = self.retry_store_path()?;
        let corrupt = path.with_extension("json.corrupt");
        if corrupt.is_file() {
            return Err(OxiError::Storage(format!(
                "备份重试栅栏存在损坏隔离文件（{}），为防重复备份已暂停调度；请人工确认后删除该文件",
                corrupt.display()
            )));
        }
        if !path.is_file() {
            return Ok(BackupRetryStore::default());
        }
        let text = fs::read_to_string(&path).map_err(|e| {
            OxiError::Storage(format!("读取备份重试栅栏失败（{}）: {e}", path.display()))
        })?;
        match serde_json::from_str(&text) {
            Ok(store) => Ok(store),
            Err(parse_err) => {
                // 隔离损坏文件并保留 `.corrupt` 哨兵：后续调度持续 fail-closed，不重复转储
                let _ = fs::rename(&path, &corrupt);
                Err(OxiError::Storage(format!(
                    "备份重试栅栏文件损坏，已隔离至 {}: {parse_err}",
                    corrupt.display()
                )))
            }
        }
    }

    /// 原子写入栅栏文件；写临时文件或重命名任何一步失败都向上传播（不吞错）。
    fn write_retry_store(&self, store: &BackupRetryStore) -> OxiResult<()> {
        let path = self.retry_store_path()?;
        let data = serde_json::to_string_pretty(store)
            .map_err(|e| OxiError::Storage(format!("序列化备份重试栅栏失败: {e}")))?;
        static RETRY_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = RETRY_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(
            "backup_retry_guard.json.{}.{}.tmp",
            std::process::id(),
            seq
        ));
        if let Err(e) = fs::write(&tmp, data) {
            let _ = fs::remove_file(&tmp);
            return Err(OxiError::Storage(format!(
                "写入备份重试栅栏临时文件失败（{}）: {e}",
                tmp.display()
            )));
        }
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            return Err(OxiError::Storage(format!(
                "原子保存备份重试栅栏失败（{}）: {e}",
                path.display()
            )));
        }
        Ok(())
    }

    /// 判断任务是否处于退避期：进程内冷却或持久栅栏任一命中即跳过；栅栏损坏时返回错误（fail-closed）。
    pub(crate) fn backup_cooldown_active(&self, job_id: &str) -> OxiResult<bool> {
        let memory_active = self
            .backup_failure_cooldowns
            .lock()
            .map(|map| {
                map.get(job_id)
                    .is_some_and(|(until, _)| std::time::Instant::now() < *until)
            })
            .unwrap_or(false);
        if memory_active {
            return Ok(true);
        }
        let store = self.read_retry_store()?;
        let active = store
            .guards
            .get(job_id)
            .and_then(|guard| chrono::DateTime::parse_from_rfc3339(&guard.next_retry_at).ok())
            .is_some_and(|until| until.with_timezone(&Utc) > Utc::now());
        Ok(active)
    }

    /// 执行前预写栅栏：在真正转储前把该任务的退避时间写入持久文件（失败计数先不递增），
    /// 若转储后状态写回失败或进程中途退出，重启后仍会跳过而不重复生成备份。
    pub(crate) fn arm_backup_guard(&self, job_id: &str) -> OxiResult<()> {
        let _lock = self.acquire_retry_guard_lock()?;
        let mut store = self.read_retry_store()?;
        let memory_count = self
            .backup_failure_cooldowns
            .lock()
            .ok()
            .and_then(|map| map.get(job_id).map(|(_, count)| *count))
            .unwrap_or(0);
        let persisted_failures = store
            .guards
            .get(job_id)
            .map(|guard| guard.failures)
            .unwrap_or(0);
        let attempt = memory_count.max(persisted_failures).saturating_add(1);
        let secs = backup_backoff_secs(attempt);
        store.guards.insert(
            job_id.to_string(),
            BackupRetryGuard {
                next_retry_at: (Utc::now() + Duration::seconds(secs)).to_rfc3339(),
                failures: persisted_failures,
            },
        );
        self.write_retry_store(&store)
    }

    /// 记录一次失败：内存冷却与持久栅栏同时按指数退避推进，写回失败必须向上传播。
    pub(crate) fn mark_backup_failure(&self, job_id: &str) -> OxiResult<()> {
        let _lock = self.acquire_retry_guard_lock()?;
        let memory_count = self
            .backup_failure_cooldowns
            .lock()
            .ok()
            .and_then(|map| map.get(job_id).map(|(_, count)| *count))
            .unwrap_or(0);
        let mut store = self.read_retry_store()?;
        let persisted_count = store
            .guards
            .get(job_id)
            .map(|guard| guard.failures)
            .unwrap_or(0);
        let count = memory_count.max(persisted_count).saturating_add(1);
        let secs = backup_backoff_secs(count);
        if let Ok(mut map) = self.backup_failure_cooldowns.lock() {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(secs as u64);
            map.insert(job_id.to_string(), (until, count));
        }
        store.guards.insert(
            job_id.to_string(),
            BackupRetryGuard {
                next_retry_at: (Utc::now() + Duration::seconds(secs)).to_rfc3339(),
                failures: count,
            },
        );
        self.write_retry_store(&store)
    }

    /// 清除任务退避状态（成功或中途锁库且未留下任何备份文件时调用）。
    pub(crate) fn clear_backup_failure(&self, job_id: &str) -> OxiResult<()> {
        let _lock = self.acquire_retry_guard_lock()?;
        if let Ok(mut map) = self.backup_failure_cooldowns.lock() {
            map.remove(job_id);
        }
        let mut store = self.read_retry_store()?;
        if store.guards.remove(job_id).is_some() {
            self.write_retry_store(&store)?;
        }
        Ok(())
    }

    /// 转储成功后的状态登记：若写回失败且属于中途锁库（VaultLocked/VaultNotInitialized），
    /// 清理尚未登记到任何任务记录的备份文件，避免解锁后再次调度时出现重复备份/孤儿文件。
    pub(crate) fn record_success_with_cleanup(
        &self,
        job_id: &str,
        file_path: &Path,
        message: String,
        elapsed_ms: u64,
    ) -> OxiResult<()> {
        match self.record_backup_run(
            job_id,
            true,
            message,
            &file_path.display().to_string(),
            elapsed_ms,
        ) {
            Ok(()) => Ok(()),
            Err(err) => {
                // record_backup_run 仅在任务已删除时返回 Validation（结构化区分于 VaultLocked/Storage）
                let job_missing = matches!(&err, OxiError::Validation(_));
                let lock_or_missing =
                    matches!(err, OxiError::VaultLocked | OxiError::VaultNotInitialized)
                        || job_missing;
                if lock_or_missing && file_path.is_file() {
                    if let Err(cleanup_err) = fs::remove_file(file_path) {
                        return Err(OxiError::Storage(format!(
                            "备份登记失败且清理未登记备份文件失败（{}）: {cleanup_err}；已保留退避栅栏，请检查后手动处理以避免重复备份",
                            file_path.display()
                        )));
                    }
                }
                Err(err)
            }
        }
    }

    /// 状态登记成功后再执行保留策略：若登记失败（如中途锁库），不得提前删除旧备份，
    /// 只允许清理本次新生成且未登记的文件。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn register_successful_backup(
        &self,
        job_id: &str,
        job_dir: &Path,
        prefix: &str,
        retention_count: u32,
        file_path: &Path,
        message: String,
        elapsed_ms: u64,
    ) -> OxiResult<()> {
        self.record_success_with_cleanup(job_id, file_path, message, elapsed_ms)?;
        apply_retention(job_dir, prefix, retention_count);
        Ok(())
    }

    /// 一次性加载备份任务（在写预写栅栏之前拦截无效 ID，并避免执行中途重读导致删除竞态污染栅栏）。
    pub(crate) fn load_backup_job(&self, job_id: &str) -> OxiResult<DbBackupJob> {
        self.read_backup_store()?
            .jobs
            .into_iter()
            .find(|job| job.id == job_id)
            .ok_or_else(|| OxiError::Validation("备份任务不存在".into()))
    }

    /// 获取任务级 in-flight 互斥守卫：进程内集合 + OS 文件锁（`backup_locks/<job>.lock`）双重互斥，
    /// 同时阻止同一进程与跨 OxiHelmCore 实例/跨进程的并发转储。
    pub(crate) fn try_begin_backup_inflight(
        &self,
        job_id: &str,
    ) -> OxiResult<crate::BackupInflightGuard> {
        let mut set = self
            .backup_inflight
            .lock()
            .map_err(|_| OxiError::Storage("备份任务互斥锁异常".into()))?;
        if !set.insert(job_id.to_string()) {
            return Err(OxiError::Validation(
                "该备份任务正在执行中，请等待当前任务完成后再试".into(),
            ));
        }
        let lock_result = (|| -> OxiResult<std::fs::File> {
            let lock_dir = PathBuf::from(self.vault_status()?.data_dir).join("backup_locks");
            fs::create_dir_all(&lock_dir)
                .map_err(|e| OxiError::Storage(format!("创建备份任务锁目录失败: {e}")))?;
            let safe_id: String = job_id
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let lock_path = lock_dir.join(format!("{safe_id}.lock"));
            let file = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&lock_path)
                .map_err(|e| OxiError::Storage(format!("打开备份任务锁文件失败: {e}")))?;
            match file.try_lock() {
                Ok(()) => Ok(file),
                Err(std::fs::TryLockError::WouldBlock) => Err(OxiError::Validation(
                    "该备份任务正在执行中，请等待当前任务完成后再试".into(),
                )),
                Err(std::fs::TryLockError::Error(e)) => {
                    Err(OxiError::Storage(format!("获取备份任务文件锁失败: {e}")))
                }
            }
        })();
        match lock_result {
            Ok(lock_file) => Ok(crate::BackupInflightGuard {
                set: std::sync::Arc::clone(&self.backup_inflight),
                job_id: job_id.to_string(),
                _lock_file: lock_file,
            }),
            Err(err) => {
                set.remove(job_id);
                Err(err)
            }
        }
    }

    /// 区分结构化「任务不存在」与其他失败：
    /// - 明确 Validation（任务不存在）：清除预写栅栏并返回原错误；
    /// - 任务存在，或 VaultLocked/Storage 等无法确认任务状态（如锁库+清理失败返回 Storage）：
    ///   保守保留/写入退避栅栏，绝不因把锁库误判成删除而清栅栏导致解锁后重复备份。
    pub(crate) fn handle_backup_job_failure(&self, job_id: &str, err: OxiError) -> OxiError {
        match self.load_backup_job(job_id) {
            Err(OxiError::Validation(_)) => {
                let _ = self.clear_backup_failure(job_id);
                err
            }
            _ => self.mark_backup_failure(job_id).err().unwrap_or(err),
        }
    }
}
