//! 受管连接池（迭代 C P1-1，审查修复版）：PostgreSQL / SQL Server / Oracle 独占租借池 +
//! ClickHouse / MongoDB 客户端复用缓存。
//!
//! 设计要点：
//! - 缓存键绑定连接 ID、目标库与连接指纹（主机/端口/账号/TLS PEM/密文 SHA-256），配置或凭证变化立即失效；
//! - **独占会话**：PostgreSQL / SQL Server / Oracle 每次借出都是独立后端会话（租借 `Lease<T>`，归还后
//!   下次借出前重置/探活；并发请求各自拿到不同连接），不再共享同一个 `Client`/互斥连接，
//!   避免事务、`SET`、临时表或失败事务状态跨标签泄漏；PG 出名后可能残留的状态由归还校验时
//!   `DISCARD ALL` 彻底清理（失败则丢弃重建），并发 PG 查询的 `CancelToken` 也天然隔离；
//! - SQL Server / Oracle 的租借池仅服务只读元数据查询（连接从不执行用户语句，无会话状态残留）；
//!   用户 SQL 执行走独立新连接，不在标签间复用会话；
//! - `invalidate_connection` / `clear_all_pools` 递增池代际（在途租借归还时直接丢弃）并清空闲置连接。

use std::collections::HashMap;
use std::future::Future;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use oxihelm_types::{ConnectionSummary, OxiResult};

use crate::pool::compute_conn_fingerprint;

/// 每引擎闲置连接上限，防止长期驻留占用过多描述符。
const MAX_IDLE_PER_ENGINE: usize = 32;
/// 闲置回收阈值（5 分钟未访问在借用/归还时清理）。
const IDLE_EVICT_AFTER: Duration = Duration::from_secs(300);

// ============================ 独占租借池 ============================

struct IdleEntry<T> {
    key: String,
    conn_id: String,
    fingerprint: String,
    value: T,
    last_used: Instant,
}

/// 按连接指纹分桶的独占连接闲置池：借出即移除，归还后可供下次借出（归还时校验代际）。
pub(crate) struct LeasePool<T> {
    idle: StdMutex<Vec<IdleEntry<T>>>,
    generation: AtomicU64,
}

impl<T> LeasePool<T> {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            idle: StdMutex::new(Vec::new()),
            generation: AtomicU64::new(0),
        })
    }

    fn take_idle(&self, key: &str, conn_id: &str, fingerprint: &str) -> Option<T> {
        let mut idle = self.idle.lock().ok()?;
        let now = Instant::now();
        idle.retain(|entry| now.duration_since(entry.last_used) < IDLE_EVICT_AFTER);
        let pos = idle.iter().position(|entry| {
            entry.key == key && entry.conn_id == conn_id && entry.fingerprint == fingerprint
        })?;
        Some(idle.swap_remove(pos).value)
    }

    fn put_back(
        &self,
        generation: u64,
        key: String,
        conn_id: String,
        fingerprint: String,
        value: T,
    ) {
        // 已被 invalidate/clear（连接配置变更、锁库、detach 失效）：在途连接归还时直接丢弃
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        let Ok(mut idle) = self.idle.lock() else {
            return;
        };
        let now = Instant::now();
        idle.retain(|entry| now.duration_since(entry.last_used) < IDLE_EVICT_AFTER);
        while idle.len() >= MAX_IDLE_PER_ENGINE {
            let Some(oldest) = idle
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(idx, _)| idx)
            else {
                break;
            };
            idle.remove(oldest);
        }
        idle.push(IdleEntry {
            key,
            conn_id,
            fingerprint,
            value,
            last_used: now,
        });
    }

    fn invalidate_conn(&self, conn_id: &str) {
        if let Ok(mut idle) = self.idle.lock() {
            idle.retain(|entry| entry.conn_id != conn_id);
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn clear(&self) {
        if let Ok(mut idle) = self.idle.lock() {
            idle.clear();
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
}

/// 独占连接租借凭证：`Deref` 访问底层连接，离开作用域时按代际归还闲置池（或直接丢弃）。
pub(crate) struct Lease<T> {
    pool: Arc<LeasePool<T>>,
    generation: u64,
    key: String,
    conn_id: String,
    fingerprint: String,
    value: Option<T>,
}

impl<T> Deref for Lease<T> {
    type Target = T;

    fn deref(&self) -> &T {
        self.value
            .as_ref()
            .expect("connection lease value is present until drop")
    }
}

impl<T> DerefMut for Lease<T> {
    fn deref_mut(&mut self) -> &mut T {
        self.value
            .as_mut()
            .expect("connection lease value is present until drop")
    }
}

impl<T> Drop for Lease<T> {
    fn drop(&mut self) {
        if let Some(value) = self.value.take() {
            self.pool.put_back(
                self.generation,
                self.key.clone(),
                self.conn_id.clone(),
                self.fingerprint.clone(),
                value,
            );
        }
    }
}

/// 借出独占连接：命中闲置连接时先执行引擎特定的重置/探活（返回 `(连接, 是否可用)`），
/// 失败则丢弃并新建；未命中直接新建。
async fn checkout_lease<T, F, Fut, R, RFut>(
    pool: &Arc<LeasePool<T>>,
    key: &str,
    conn_id: &str,
    fingerprint: &str,
    connect: F,
    reset: R,
) -> OxiResult<Lease<T>>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = OxiResult<T>>,
    R: FnOnce(T) -> RFut,
    RFut: Future<Output = (T, bool)>,
{
    let generation = pool.generation.load(Ordering::SeqCst);
    if let Some(candidate) = pool.take_idle(key, conn_id, fingerprint) {
        let (existing, healthy) = reset(candidate).await;
        if healthy {
            return Ok(Lease {
                pool: pool.clone(),
                generation,
                key: key.to_owned(),
                conn_id: conn_id.to_owned(),
                fingerprint: fingerprint.to_owned(),
                value: Some(existing),
            });
        }
        // 重置/探活失败：旧连接已不可安全复用，直接丢弃并重建
    }
    let fresh = connect().await?;
    Ok(Lease {
        pool: pool.clone(),
        generation,
        key: key.to_owned(),
        conn_id: conn_id.to_owned(),
        fingerprint: fingerprint.to_owned(),
        value: Some(fresh),
    })
}

// ============================ 简单客户端缓存（无会话状态） ============================

struct Slot<T> {
    conn_id: String,
    fingerprint: String,
    value: T,
    last_used: Instant,
}

/// 无会话状态的客户端复用缓存（ClickHouse HTTP 客户端 / MongoDB 拓扑客户端）。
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
            if !slots.contains_key(&key) && slots.len() >= MAX_IDLE_PER_ENGINE {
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
                    conn_id: conn_id.to_owned(),
                    fingerprint: fingerprint.to_owned(),
                    value,
                    last_used: now,
                },
            );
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

// ============================ PostgreSQL（独占会话 + DISCARD ALL 重置） ============================

type PgClient = Arc<tokio_postgres::Client>;

static PG_POOL: OnceLock<Arc<LeasePool<PgClient>>> = OnceLock::new();

fn pg_pool() -> &'static Arc<LeasePool<PgClient>> {
    PG_POOL.get_or_init(LeasePool::new)
}

/// 借出受管 PostgreSQL 独占连接：归还后再次借出前执行 `DISCARD ALL` 清空会话状态
/// （`SET` / 临时表 / 预备语句 / 未提交事务等）；若连接处于失败事务或已断开则重置失败并重建。
pub(crate) async fn postgres_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Lease<PgClient>> {
    let db_scope = effective_db(conn_info, db_override, "postgres");
    let key = format!("{}::pg::{db_scope}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, &format!("pg::{db_scope}"));
    checkout_lease(
        pg_pool(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async {
            crate::pg_tls::open_client(conn_info, password, db_override)
                .await
                .map(Arc::new)
        },
        |client: PgClient| async move {
            let healthy = client.batch_execute("DISCARD ALL").await.is_ok();
            (client, healthy)
        },
    )
    .await
}

// ============================ ClickHouse（HTTP 客户端内部连接池，无会话状态） ============================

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

// ============================ SQL Server（元数据独占租借池） ============================

type MssqlT = crate::sqlserver::MssqlClient;

static MSSQL_POOL: OnceLock<Arc<LeasePool<MssqlT>>> = OnceLock::new();

fn mssql_pool() -> &'static Arc<LeasePool<MssqlT>> {
    MSSQL_POOL.get_or_init(LeasePool::new)
}

/// 借出仅用于只读元数据查询的 SQL Server 独占连接（并发各自独立会话；借出前 `SELECT 1` 探活）。
/// 用户 SQL 执行路径不使用本池，避免会话状态（事务/SET/临时表）跨标签泄漏。
pub(crate) async fn sqlserver_metadata_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Lease<MssqlT>> {
    let db_scope = effective_db(conn_info, db_override, "");
    let key = format!("{}::mssql-meta::{db_scope}", conn_info.id);
    let fingerprint =
        compute_conn_fingerprint(conn_info, password, &format!("mssql-meta::{db_scope}"));
    checkout_lease(
        mssql_pool(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async { crate::sqlserver::open_client(conn_info, password, db_override).await },
        |mut client: MssqlT| async move {
            let alive = match client.simple_query("SELECT 1").await {
                Ok(stream) => stream.into_row().await.is_ok(),
                Err(_) => false,
            };
            (client, alive)
        },
    )
    .await
}

// ============================ MongoDB（驱动内部自带连接池与拓扑重连） ============================

static MONGO_CACHE: OnceLock<ConnCache<mongodb::Client>> = OnceLock::new();

fn mongo_cache() -> &'static ConnCache<mongodb::Client> {
    MONGO_CACHE.get_or_init(ConnCache::new)
}

/// 获取受管缓存的 MongoDB 客户端（驱动内部按操作取用独立连接，无跨标签会话共享）。
pub(crate) async fn mongo_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<mongodb::Client> {
    let key = format!("{}::mongo", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, "mongo");
    if let Some(client) = mongo_cache().lookup(&key, &conn_info.id, &fingerprint) {
        return Ok(client);
    }
    let fresh = crate::mongodb_driver::open_fresh(conn_info, password).await?;
    mongo_cache().store(key, &conn_info.id, &fingerprint, fresh.clone());
    Ok(fresh)
}

// ============================ Oracle（元数据独占租借池） ============================

type OracleT = oracle_rs::Connection;

static ORACLE_POOL: OnceLock<Arc<LeasePool<OracleT>>> = OnceLock::new();

fn oracle_pool() -> &'static Arc<LeasePool<OracleT>> {
    ORACLE_POOL.get_or_init(LeasePool::new)
}

/// 借出仅用于只读元数据查询的 Oracle 独占连接（并发各自独立会话；借出前 `SELECT 1 FROM DUAL` 探活）。
/// 用户 SQL 执行路径保持独立新建连接，避免 `ALTER SESSION` 等会话状态跨标签泄漏。
pub(crate) async fn oracle_metadata_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<Lease<OracleT>> {
    let key = format!("{}::oracle-meta", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, "oracle-meta");
    checkout_lease(
        oracle_pool(),
        &key,
        &conn_info.id,
        &fingerprint,
        || async { crate::oracle_driver::open_conn(conn_info, password).await },
        |client: OracleT| async move {
            let alive = client.query("SELECT 1 FROM DUAL", &[]).await.is_ok();
            (client, alive)
        },
    )
    .await
}

/// 按连接 ID 失效全部受管池中的闲置连接，并递增代际让在途租借在归还时直接丢弃（编辑或删除连接时调用）。
pub fn invalidate_connection(conn_id: &str) {
    pg_pool().invalidate_conn(conn_id);
    clickhouse_cache().retain_conn(conn_id);
    mssql_pool().invalidate_conn(conn_id);
    mongo_cache().retain_conn(conn_id);
    crate::mongo_tls::cleanup_mongo_tls(conn_id);
    oracle_pool().invalidate_conn(conn_id);
}

/// 清空全部受管池（保险库锁定、退出应用或写操作 detach 后调用）。
pub fn clear_all_pools() {
    pg_pool().clear();
    clickhouse_cache().clear();
    mssql_pool().clear();
    mongo_cache().clear();
    crate::mongo_tls::cleanup_all_mongo_tls();
    oracle_pool().clear();
}

#[cfg(test)]
mod tests;
