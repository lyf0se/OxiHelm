//! Redis 管理能力编排（迭代 C P1-7）：游标分页扫描、批量删键、直接改 TTL 与慢日志读取。
//!
//! 所有写操作统一经 `enforce_risk_guard` 服务端风控复核（只读连接会被拦截），
//! 底层复用 `oxihelm_db::engine_depth::redis_ext` 的限长/分批实现。

use oxihelm_types::{
    ActionDomain, OxiError, OxiResult, RedisBatchDeleteInput, RedisScanInput, RedisScanPage,
    RedisSetTtlInput,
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
}
