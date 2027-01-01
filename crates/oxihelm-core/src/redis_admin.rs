//! Redis 管理能力编排（迭代 C P1-7）：游标分页扫描、批量删键、直接改 TTL 与慢日志读取。
//!
//! 所有写操作统一经 `enforce_risk_guard` 服务端风控复核（只读连接会被拦截），
//! 底层复用 `oxihelm_db::engine_depth::redis_ext` 的限长/分批实现。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, DbSqlIoProgress, OxiError, OxiResult,
    RedisBackupInput, RedisBatchDeleteInput, RedisDataIoResult, RedisRestoreInput, RedisScanInput,
    RedisScanPage, RedisSetTtlInput, RedisTransferInput,
};

use crate::OxiHelmCore;

/// 慢日志单次读取上限（与 `redis_ext::MAX_SLOWLOG_ITEMS` 对齐）。
const MAX_SLOWLOG_ITEMS: usize = 128;

impl OxiHelmCore {
    /// 以显式游标分页扫描 Redis 键空间；`next_cursor == 0` 表示已遍历完毕。
    pub async fn redis_scan_keys_page(
        &self,
        input: RedisScanInput,
        cursor: u64,
    ) -> OxiResult<RedisScanPage> {
        let (mut conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        if let Some(db) = input.db {
            conn.database = Some(db.max(0).to_string());
        }
        let (entries, next_cursor) = oxihelm_db::engine_depth::redis_ext::scan_keys_page(
            &conn,
            secret.as_deref(),
            &input.pattern,
            input.count,
            cursor,
        )
        .await?;
        Ok(RedisScanPage {
            entries,
            next_cursor,
        })
    }

    /// 批量删除 Redis 键（服务端风控复核；只读连接拒绝写入）。
    pub async fn redis_delete_keys(&self, input: RedisBatchDeleteInput) -> OxiResult<u64> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let keys: Vec<String> = input
            .keys
            .into_iter()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect();
        if keys.is_empty() {
            return Err(OxiError::Validation("待删除键列表不能为空".into()));
        }
        let preview: Vec<&str> = keys.iter().take(20).map(String::as_str).collect();
        let pseudo_cmd = format!("DEL {}", preview.join(" "));
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::engine_depth::redis_ext::delete_keys(&conn, secret.as_deref(), &keys).await
    }

    /// 直接修改 Redis 键 TTL（正数秒数 → `EXPIRE`；`-1`/空 → `PERSIST`），经服务端风控复核。
    pub async fn redis_set_key_ttl(&self, input: RedisSetTtlInput) -> OxiResult<bool> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let key = input.key.trim();
        if key.is_empty() {
            return Err(OxiError::Validation("键名不能为空".into()));
        }
        let pseudo_cmd = match input.expire_secs {
            Some(secs) if secs > 0 => format!("EXPIRE {key} {secs}"),
            None | Some(-1) => format!("PERSIST {key}"),
            _ => {
                return Err(OxiError::Validation(
                    "TTL 必须为正整数秒，或 -1/留空表示永久".into(),
                ))
            }
        };
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::engine_depth::redis_ext::set_key_ttl(
            &conn,
            secret.as_deref(),
            key,
            input.expire_secs,
        )
        .await
    }

    /// 读取 Redis 慢日志（`SLOWLOG GET`，只读；仍走统一风控评估）。
    pub async fn redis_slowlog(
        &self,
        connection_id: &str,
        db: Option<i64>,
        count: usize,
    ) -> OxiResult<serde_json::Value> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(connection_id)?;
        if let Some(idx) = db {
            raw_conn.database = Some(idx.max(0).to_string());
        }
        let n = count.clamp(1, MAX_SLOWLOG_ITEMS);
        let pseudo_cmd = format!("SLOWLOG GET {n}");
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            false,
            None,
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::engine_depth::redis_ext::fetch_slowlog(&conn, secret.as_deref(), n).await
    }

    /// Redis 逻辑库索引（显式覆盖优先；连接默认库名可解析为整数，否则回落 db0）。
    fn redis_effective_db(conn: &ConnectionSummary, override_db: Option<i64>) -> i64 {
        override_db
            .or_else(|| {
                conn.database
                    .as_deref()
                    .and_then(|s| s.trim().parse::<i64>().ok())
            })
            .unwrap_or(0)
            .max(0)
    }

    fn register_redis_cancel(&self, task_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.to_owned(), Arc::clone(&flag));
        }
        flag
    }

    fn clear_redis_cancel(&self, task_id: &str) {
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(task_id);
        }
    }

    /// 取消正在运行的 Redis 备份 / 还原 / 跨库迁移任务。
    pub fn redis_cancel_task(&self, task_id: &str) -> bool {
        let key = task_id.trim();
        if key.is_empty() {
            return false;
        }
        if let Ok(guard) = self.sql_io_cancels.lock() {
            if let Some(flag) = guard.get(key) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    /// 校验连接类型为 Redis（避免将 SQL/Mongo 连接误用于 Redis 管理操作）。
    fn ensure_redis_kind(conn: &ConnectionSummary, label: &str) -> OxiResult<()> {
        if conn.kind == ConnectionKind::Redis {
            Ok(())
        } else {
            Err(OxiError::Validation(format!(
                "{label}必须选择 Redis 连接（当前类型：{:?}）",
                conn.kind
            )))
        }
    }

    /// 备份 Redis 匹配 `pattern` 的键到本地文件（`DUMP` 原样保真，`.part` 原子落盘）。
    pub async fn redis_backup_to_file<F>(
        &self,
        input: RedisBackupInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<RedisDataIoResult>
    where
        F: FnMut(DbSqlIoProgress) + Send,
    {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_redis_kind(&raw_conn, "备份源连接")?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let pattern = if input.pattern.trim().is_empty() {
            "*"
        } else {
            input.pattern.trim()
        };
        // 只读 SCAN（L0），仍走统一风控守卫与审计链路
        let pseudo_cmd = format!("SCAN 0 MATCH {pattern} COUNT 1000");
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            false,
            None,
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel = self.register_redis_cancel(&task_id);
        let result = oxihelm_db::redis_backup::backup_keys_to_file(
            &conn,
            secret.as_deref(),
            pattern,
            &input.output_path,
            &task_id,
            cancel,
            on_progress,
        )
        .await;
        self.clear_redis_cancel(&task_id);
        result
    }

    /// 从本地备份文件还原 Redis 键（`RESTORE` 写入，`replace` 决定是否覆盖已存在键，强制 L2 风控确认）。
    pub async fn redis_restore_from_file<F>(
        &self,
        input: RedisRestoreInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<RedisDataIoResult>
    where
        F: FnMut(DbSqlIoProgress) + Send,
    {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_redis_kind(&raw_conn, "还原目标连接")?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let file_label = std::path::Path::new(input.file_path.trim())
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("redis-backup");
        let pseudo_cmd = if input.replace {
            format!("RESTORE {file_label} 0 payload REPLACE")
        } else {
            format!("RESTORE {file_label} 0 payload")
        };
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel = self.register_redis_cancel(&task_id);
        let result = oxihelm_db::redis_backup::restore_keys_from_file(
            &conn,
            secret.as_deref(),
            &input.file_path,
            input.replace,
            &task_id,
            cancel,
            on_progress,
        )
        .await;
        self.clear_redis_cancel(&task_id);
        result
    }

    /// 跨逻辑库 / 跨实例迁移 Redis 键（`DUMP` + `RESTORE` 保真，可选迁移后删除源键；强制 L2 风控确认）。
    pub async fn redis_transfer_keys<F>(
        &self,
        input: RedisTransferInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<RedisDataIoResult>
    where
        F: FnMut(DbSqlIoProgress) + Send,
    {
        let (mut source_raw, source_secret) =
            self.load_conn_with_secret(&input.source_connection_id)?;
        let (mut target_raw, target_secret) =
            self.load_conn_with_secret(&input.target_connection_id)?;
        Self::ensure_redis_kind(&source_raw, "迁移源连接")?;
        Self::ensure_redis_kind(&target_raw, "迁移目标连接")?;
        if let Some(db) = input.source_db {
            source_raw.database = Some(db.max(0).to_string());
        }
        if let Some(db) = input.target_db {
            target_raw.database = Some(db.max(0).to_string());
        }
        let source_db = Self::redis_effective_db(&source_raw, input.source_db);
        let target_db = Self::redis_effective_db(&target_raw, input.target_db);
        if source_raw.id == target_raw.id && source_db == target_db {
            return Err(OxiError::Validation(
                "源与目标是同一 Redis 连接的同一逻辑库，无需迁移；请选择其他逻辑库或目标连接"
                    .into(),
            ));
        }
        let pattern = if input.pattern.trim().is_empty() {
            "*"
        } else {
            input.pattern.trim()
        };
        let mut pseudo_cmd = if input.replace {
            format!("RESTORE {pattern} 0 payload REPLACE")
        } else {
            format!("RESTORE {pattern} 0 payload")
        };
        if input.delete_source {
            pseudo_cmd.push_str(&format!("\nDEL {pattern}"));
        }
        // 删除源键且源端为生产环境时按源端语境评估（确认口令对应源连接名）；
        // 其余以目标端语境评估，与前端风控预评估保持同一规则。
        let risk_ctx = if input.delete_source && source_raw.env.is_production() {
            &source_raw
        } else {
            &target_raw
        };
        // 无论风控语境落在源端还是目标端，写入目标连接都必须可写（只读目标禁止穿透写入/覆盖）；
        // delete_source 时源连接同样必须可写。两项校验先于风控与网络 I/O。
        self.ensure_connection_writable(&target_raw.id)?;
        if input.delete_source {
            self.ensure_connection_writable(&source_raw.id)?;
        }
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            risk_ctx.env,
            &risk_ctx.name,
            Some(&risk_ctx.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let source_conn = self.resolve_tunneled_db_conn(source_raw).await?;
        let target_conn = self.resolve_tunneled_db_conn(target_raw).await?;
        let cancel = self.register_redis_cancel(&task_id);
        let result = oxihelm_db::redis_transfer::transfer_keys(
            &source_conn,
            source_secret.as_deref(),
            pattern,
            &target_conn,
            target_secret.as_deref(),
            input.replace,
            input.delete_source,
            &task_id,
            cancel,
            on_progress,
        )
        .await;
        self.clear_redis_cancel(&task_id);
        result
    }
}
