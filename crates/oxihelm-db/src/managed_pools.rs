//! 受管连接池（迭代 C P1-1）：PostgreSQL / ClickHouse / SQL Server / MongoDB / Oracle。
//!
//! - 缓存键绑定连接 ID、目标库与连接指纹（主机/端口/账号/TLS PEM/密文 SHA-256），
//!   连接配置或凭证变化立即失效重建，避免串连旧连接；
//! - 复用前做轻量存活校验（PG `is_closed`、SQL Server/Oracle `SELECT 1` 探活），
//!   失效句柄自动淘汰并重建；MongoDB 客户端由驱动内部拓扑重连；
//! - 每引擎最多缓存 32 个句柄，闲置超过 5 分钟自动回收；
//! - `invalidate_connection` / `clear_all_pools` 由 `pool.rs` 统一入口联动调用。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use oxihelm_types::{ConnectionSummary, OxiResult};
use tokio::sync::Mutex as AsyncMutex;

use crate::pool::compute_conn_fingerprint;

/// 每引擎最大缓存连接数，防止长期驻留占用过多描述符。
const MAX_POOLED_PER_ENGINE: usize = 32;
/// 闲置回收阈值（5 分钟未访问在下次借用或写入时清理）。
const IDLE_EVICT_AFTER: Duration = Duration::from_secs(300);

struct Slot<T> {
    conn_id: String,
    fingerprint: String,
    value: T,
    last_used: Instant,
}

/// 通用带指纹校验与闲置回收的连接缓存。
pub(crate) struct ConnCache<T> {
    slots: StdMutex<HashMap<String, Slot<T>>>,
}

impl<T> ConnCache<T> {
    fn new() -> Self {
        Self {
            slots: StdMutex::new(HashMap::new()),
        }
    }

    fn evict_idle(slots: &mut HashMap<String, Slot<T>>, now: Instant) {
        slots.retain(|_, slot| now.duration_since(slot.last_used) < IDLE_EVICT_AFTER);
    }

    fn lookup(&self, key: &str, conn_id: &str, fingerprint: &str) -> Option<T>
    where
        T: Clone,
    {
        let mut slots = self.slots.lock().ok()?;
        let now = Instant::now();
        Self::evict_idle(&mut slots, now);
        match slots.get_mut(key) {
            Some(slot) if slot.conn_id == conn_id && slot.fingerprint == fingerprint => {
                slot.last_used = now;
                Some(slot.value.clone())
            }
            Some(_) => {
                // 指纹不匹配：连接配置或凭证已变化，淘汰旧句柄
                slots.remove(key);
                None
            }
            None => None,
        }
    }

    fn store(&self, key: String, conn_id: &str, fingerprint: &str, value: T) {
        if let Ok(mut slots) = self.slots.lock() {
            let now = Instant::now();
            Self::evict_idle(&mut slots, now);
            if !slots.contains_key(&key) && slots.len() >= MAX_POOLED_PER_ENGINE {
                if let Some(oldest) = slots
                    .iter()
                    .min_by_key(|(_, slot)| slot.last_used)
                    .map(|(k, _)| k.clone())
                {
                    slots.remove(&oldest);
                }
            }
            slots.insert(
                key,
                Slot {
                    conn_id: conn_id.to_string(),
                    fingerprint: fingerprint.to_string(),
                    value,
                    last_used: now,
                },
            );
        }
    }

    fn remove(&self, key: &str) {
        if let Ok(mut slots) = self.slots.lock() {
            slots.remove(key);
        }
    }

    fn retain_conn(&self, conn_id: &str) {
        if let Ok(mut slots) = self.slots.lock() {
            slots.retain(|_, slot| slot.conn_id != conn_id);
        }
    }

    fn clear(&self) {
        if let Ok(mut slots) = self.slots.lock() {
            slots.clear();
        }
    }
}

/// 缓存获取统一流程：命中且存活校验通过则复用；失效/未命中则建连并写入缓存。
async fn acquire_cached<T, F, Fut, V, VFut>(
    cache: &ConnCache<T>,
    key: &str,
    conn_id: &str,
    fingerprint: &str,
    connect: F,
    validate: V,
) -> OxiResult<T>
where
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: Future<Output = OxiResult<T>>,
    V: FnOnce(&T) -> VFut,
    VFut: Future<Output = bool>,
{
    let mut stale_hit = false;
    if let Some(existing) = cache.lookup(key, conn_id, fingerprint) {
        if validate(&existing).await {
            return Ok(existing);
        }
        stale_hit = true;
    }
    if stale_hit {
        cache.remove(key);
    }
    let fresh = connect().await?;
    cache.store(key.to_string(), conn_id, fingerprint, fresh.clone());
    Ok(fresh)
}

fn effective_db<'a>(
    conn_info: &'a ConnectionSummary,
    db_override: Option<&'a str>,
    fallback: &'a str,
) -> &'a str {
    db_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(fallback)
}

// ============================ PostgreSQL ============================

static PG_CACHE: OnceLock<ConnCache<Arc<tokio_postgres::Client>>> = OnceLock::new();

fn pg_cache() -> &'static ConnCache<Arc<tokio_postgres::Client>> {
    PG_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 PostgreSQL 共享连接（`Arc<Client>` 支持并发查询，取消令牌可派生）。
pub(crate) async fn postgres_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Arc<tokio_postgres::Client>> {
    let db_scope = effective_db(conn_info, db_override, "postgres");
    let key = format!("{}::pg::{db_scope}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, &format!("pg::{db_scope}"));
    acquire_cached(
        pg_cache(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async {
            crate::pg_tls::open_client(conn_info, password, db_override)
                .await
                .map(Arc::new)
        },
        |client| std::future::ready(!client.is_closed()),
    )
    .await
}

// ============================ ClickHouse ============================

static CLICKHOUSE_CACHE: OnceLock<ConnCache<reqwest::Client>> = OnceLock::new();

fn clickhouse_cache() -> &'static ConnCache<reqwest::Client> {
    CLICKHOUSE_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 ClickHouse HTTP 客户端（内部连接池复用）及当前 base URL。
pub(crate) fn clickhouse_client_and_url(
    conn_info: &ConnectionSummary,
) -> OxiResult<(reqwest::Client, String)> {
    let (base_url, _) = crate::clickhouse::build_base_url(conn_info)?;
    let key = format!("{}::ch::{base_url}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, None, &format!("ch::{base_url}"));
    if let Some(client) = clickhouse_cache().lookup(&key, &conn_info.id, &fingerprint) {
        return Ok((client, base_url));
    }
    let (client, _) = crate::clickhouse::build_client_and_url(conn_info)?;
    clickhouse_cache().store(key, &conn_info.id, &fingerprint, client.clone());
    Ok((client, base_url))
}

// ============================ SQL Server ============================

pub(crate) type MssqlPoolHandle = Arc<AsyncMutex<crate::sqlserver::MssqlClient>>;

static MSSQL_CACHE: OnceLock<ConnCache<MssqlPoolHandle>> = OnceLock::new();

fn mssql_cache() -> &'static ConnCache<MssqlPoolHandle> {
    MSSQL_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 SQL Server 连接句柄（TDS 连接串行复用，复用前执行 `SELECT 1` 探活）。
pub(crate) async fn sqlserver_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<MssqlPoolHandle> {
    let db_scope = effective_db(conn_info, db_override, "");
    let key = format!("{}::mssql::{db_scope}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, &format!("mssql::{db_scope}"));
    acquire_cached(
        mssql_cache(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async {
            crate::sqlserver::open_client(conn_info, password, db_override)
                .await
                .map(|client| Arc::new(AsyncMutex::new(client)))
        },
        |handle| {
            let handle = handle.clone();
            async move {
                let mut client = handle.lock().await;
                let alive = match client.simple_query("SELECT 1").await {
                    Ok(stream) => stream.into_row().await.is_ok(),
                    Err(_) => false,
                };
                alive
            }
        },
    )
    .await
}

// ============================ MongoDB ============================

static MONGO_CACHE: OnceLock<ConnCache<mongodb::Client>> = OnceLock::new();

fn mongo_cache() -> &'static ConnCache<mongodb::Client> {
    MONGO_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 MongoDB 客户端（驱动内部自带连接池与拓扑重连）。
pub(crate) async fn mongo_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<mongodb::Client> {
    let key = format!("{}::mongo", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, "mongo");
    acquire_cached(
        mongo_cache(),
        &key,
        &conn_info.id,
        &fingerprint,
        || crate::mongodb_driver::open_fresh(conn_info, password),
        |_client| std::future::ready(true),
    )
    .await
}

// ============================ Oracle ============================

pub(crate) type OraclePoolHandle = Arc<AsyncMutex<oracle_rs::Connection>>;

static ORACLE_CACHE: OnceLock<ConnCache<OraclePoolHandle>> = OnceLock::new();

fn oracle_cache() -> &'static ConnCache<OraclePoolHandle> {
    ORACLE_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 Oracle 连接句柄（TNS 连接串行复用，复用前 `SELECT 1 FROM DUAL` 探活）。
pub(crate) async fn oracle_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<OraclePoolHandle> {
    let key = format!("{}::oracle", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, "oracle");
    acquire_cached(
        oracle_cache(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async {
            crate::oracle_driver::open_conn(conn_info, password)
                .await
                .map(|conn| Arc::new(AsyncMutex::new(conn)))
        },
        |handle| {
            let handle = handle.clone();
            async move {
                let conn = handle.lock().await;
                conn.query("SELECT 1 FROM DUAL", &[]).await.is_ok()
            }
        },
    )
    .await
}

/// 按连接 ID 失效五个受管池中的全部连接（编辑或删除连接时由 `pool::invalidate_connection` 调用）。
pub fn invalidate_connection(conn_id: &str) {
    pg_cache().retain_conn(conn_id);
    clickhouse_cache().retain_conn(conn_id);
    mssql_cache().retain_conn(conn_id);
    mongo_cache().retain_conn(conn_id);
    oracle_cache().retain_conn(conn_id);
}

/// 清空五个受管池（保险库锁定或退出应用时由 `pool::clear_all_pools` 调用）。
pub fn clear_all_pools() {
    pg_cache().clear();
    clickhouse_cache().clear();
    mssql_cache().clear();
    mongo_cache().clear();
    oracle_cache().clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, DbSslMode, EnvironmentTag};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn sample_conn(id: &str) -> ConnectionSummary {
        ConnectionSummary {
            id: id.to_string(),
            name: id.to_string(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 5432,
            username: Some("u".into()),
            database: Some("app".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(DbSslMode::Preferred),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: true,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[tokio::test]
    async fn acquire_reuses_healthy_entry_and_reconnects_after_fingerprint_or_validation_failure() {
        let cache: ConnCache<Arc<AsyncMutex<u32>>> = ConnCache::new();
        let connects = Arc::new(AtomicUsize::new(0));
        let healthy = Arc::new(std::sync::atomic::AtomicBool::new(true));

        let connect = || {
            let connects = connects.clone();
            async move {
                let n = connects.fetch_add(1, Ordering::SeqCst) as u32 + 1;
                Ok(Arc::new(AsyncMutex::new(n)))
            }
        };
        let validate = |value: &Arc<AsyncMutex<u32>>| {
            let value = value.clone();
            let healthy = healthy.clone();
            async move {
                if !healthy.load(Ordering::SeqCst) {
                    return false;
                }
                let guard = value.lock().await;
                *guard > 0
            }
        };

        // 首次建连 + 二次命中复用
        let first = acquire_cached(&cache, "k", "conn-1", "fp-1", connect, validate)
            .await
            .unwrap();
        let second = acquire_cached(&cache, "k", "conn-1", "fp-1", connect, validate)
            .await
            .unwrap();
        assert_eq!(*first.lock().await, 1);
        assert_eq!(*second.lock().await, 1);
        assert_eq!(connects.load(Ordering::SeqCst), 1);

        // 指纹变化（密码/配置变更）→ 重建
        let third = acquire_cached(&cache, "k", "conn-1", "fp-2", connect, validate)
            .await
            .unwrap();
        assert_eq!(*third.lock().await, 2);
        assert_eq!(connects.load(Ordering::SeqCst), 2);

        // 存活校验失败（连接已断开）→ 淘汰重建
        healthy.store(false, Ordering::SeqCst);
        let fourth = acquire_cached(&cache, "k", "conn-1", "fp-2", connect, validate)
            .await
            .unwrap();
        assert_eq!(*fourth.lock().await, 3);
        assert_eq!(connects.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn cache_evicts_oldest_when_capacity_exceeded_and_supports_retention() {
        let cache: ConnCache<u32> = ConnCache::new();
        for idx in 0..(MAX_POOLED_PER_ENGINE + 1) {
            cache.store(format!("k-{idx}"), "conn-a", "fp", idx as u32);
        }
        assert!(cache.lookup("k-0", "conn-a", "fp").is_none());
        assert_eq!(cache.lookup("k-1", "conn-a", "fp"), Some(1));
        assert_eq!(
            cache.lookup(&format!("k-{}", MAX_POOLED_PER_ENGINE), "conn-a", "fp"),
            Some(MAX_POOLED_PER_ENGINE as u32)
        );

        // 归属连接失效只清理该连接
        cache.store("other".into(), "conn-b", "fp", 99);
        cache.retain_conn("conn-a");
        assert!(cache.lookup("k-1", "conn-a", "fp").is_none());
        assert_eq!(cache.lookup("other", "conn-b", "fp"), Some(99));
        cache.clear();
        assert!(cache.lookup("other", "conn-b", "fp").is_none());
    }

    #[test]
    fn fingerprint_changes_when_credentials_or_tls_change() {
        let base = sample_conn("conn-1");
        let fp = compute_conn_fingerprint(&base, Some("pw"), "pg::app");
        assert_ne!(fp, compute_conn_fingerprint(&base, Some("pw2"), "pg::app"));
        assert_ne!(fp, compute_conn_fingerprint(&base, Some("pw"), "pg::other"));
        let mut other_tls = base.clone();
        other_tls.ssl_mode = Some(DbSslMode::VerifyCa);
        assert_ne!(
            fp,
            compute_conn_fingerprint(&other_tls, Some("pw"), "pg::app")
        );
        let mut other_host = base.clone();
        other_host.host = "10.0.0.2".into();
        assert_ne!(
            fp,
            compute_conn_fingerprint(&other_host, Some("pw"), "pg::app")
        );
        assert_eq!(fp, compute_conn_fingerprint(&base, Some("pw"), "pg::app"));
    }
}
