//! 备份调度失败退避栅栏（`backup_retry_guard.json` + 进程内冷却）。
//!
//! 当 `record_backup_run` 写回 `sealed_configs` 失败（如数据库被触发器阻断）时，`next_run_at`
//! 无法持久化；本模块用独立于保险库的小型状态文件跨重启记录失败退避，防止重启后立即重复转储。

use std::fs;
use std::path::PathBuf;

use chrono::{Duration, Utc};
use oxihelm_types::OxiResult;
use serde::{Deserialize, Serialize};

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
    fn retry_store_path(&self) -> OxiResult<PathBuf> {
        Ok(PathBuf::from(self.vault_status()?.data_dir).join("backup_retry_guard.json"))
    }

    fn read_retry_store(&self) -> BackupRetryStore {
        self.retry_store_path()
            .ok()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn write_retry_store(&self, store: &BackupRetryStore) {
        let Ok(path) = self.retry_store_path() else {
            return;
        };
        let Ok(data) = serde_json::to_string_pretty(store) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, data).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }

    /// 状态写回失败（如 sealed_configs 被阻断/不可写）时的退避栅栏：
    /// 进程内冷却 + 独立持久文件 `backup_retry_guard.json` 双重兜底，跨重启仍然生效。
    pub(crate) fn backup_cooldown_active(&self, job_id: &str) -> bool {
        let memory_active = self
            .backup_failure_cooldowns
            .lock()
            .map(|map| {
                map.get(job_id)
                    .is_some_and(|(until, _)| std::time::Instant::now() < *until)
            })
            .unwrap_or(false);
        if memory_active {
            return true;
        }
        self.read_retry_store()
            .guards
            .get(job_id)
            .and_then(|guard| chrono::DateTime::parse_from_rfc3339(&guard.next_retry_at).ok())
            .is_some_and(|until| until.with_timezone(&Utc) > Utc::now())
    }

    pub(crate) fn mark_backup_failure(&self, job_id: &str) {
        let memory_count = self
            .backup_failure_cooldowns
            .lock()
            .ok()
            .and_then(|map| map.get(job_id).map(|(_, count)| *count))
            .unwrap_or(0);
        let mut store = self.read_retry_store();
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
        self.write_retry_store(&store);
    }

    pub(crate) fn clear_backup_failure(&self, job_id: &str) {
        if let Ok(mut map) = self.backup_failure_cooldowns.lock() {
            map.remove(job_id);
        }
        let mut store = self.read_retry_store();
        if store.guards.remove(job_id).is_some() {
            self.write_retry_store(&store);
        }
    }
}
