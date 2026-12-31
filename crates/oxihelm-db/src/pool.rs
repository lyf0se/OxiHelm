//! MySQL 连接池与 Redis 多路复用连接缓存。
//!
//! 设计要点：
//! - 缓存 Key 绑定 `connection_id` 与目标库，同时携带主机/端口/账号与密文 SHA-256 指纹；
//! - 连接配置或密码一旦修改立即自动失效重建，避免串连旧凭证；
//! - Redis 借用前执行 1.5s 轻量 `PING` 探活，断线透明重建；
//! - 保险库锁定、删除连接或应用退出时显式回收全部连接池与句柄。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use mysql_async::{Conn, OptsBuilder, Pool, PoolConstraints, PoolOpts, SslOpts};
use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};
use redis::aio::MultiplexedConnection;
use redis::{Client, ConnectionAddr, ConnectionInfo, IntoConnectionInfo, RedisConnectionInfo};
use sha2::{Digest, Sha256};

/// 最大缓存连接池/复用连接数量，防止多实例长期驻留占用过多描述符。
const MAX_POOLS: usize = 32;
/// 建连超时。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 复用 Redis 连接前的探活超时。
const REDIS_PING_TIMEOUT: Duration = Duration::from_millis(1500);
/// 池闲置回收阈值（5 分钟未访问在下次借用或淘汰时清理）。
const IDLE_EVICT_AFTER: Duration = Duration::from_secs(300);

struct CachedMysqlPool {
    conn_id: String,
    fingerprint: String,
    pool: Pool,
    last_used: Instant,
}

struct CachedRedisConn {
    conn_id: String,
    fingerprint: String,
    conn: MultiplexedConnection,
    last_used: Instant,
}

static MYSQL_POOLS: OnceLock<Mutex<HashMap<String, CachedMysqlPool>>> = OnceLock::new();
static REDIS_CONNS: OnceLock<Mutex<HashMap<String, CachedRedisConn>>> = OnceLock::new();

fn mysql_map() -> &'static Mutex<HashMap<String, CachedMysqlPool>> {
    MYSQL_POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn redis_map() -> &'static Mutex<HashMap<String, CachedRedisConn>> {
    REDIS_CONNS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 计算连接目标与密文的不可逆 SHA-256 指纹（用于缓存一致性校验，不留明文密码）。
pub(crate) fn compute_conn_fingerprint(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_scope: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(conn_info.id.as_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.host.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.port.to_be_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.username.as_deref().unwrap_or("").as_bytes());
    hasher.update([0u8]);
    hasher.update(db_scope.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(
        conn_info
            .ssh_tunnel_connection_id
            .as_deref()
            .unwrap_or("")
            .as_bytes(),
    );
    hasher.update([0u8]);
    let ssl_tag = match conn_info.ssl_mode {
        Some(DbSslMode::Disabled) => "disabled",
        Some(DbSslMode::Preferred) | None => "preferred",
        Some(DbSslMode::Required) => "required",
        Some(DbSslMode::VerifyCa) => "verify_ca",
    };
    hasher.update(ssl_tag.as_bytes());
    hasher.update([0u8]);
    for pem in [
        conn_info.ssl_ca_pem.as_deref(),
        conn_info.ssl_cert_pem.as_deref(),
        conn_info.ssl_key_pem.as_deref(),
    ] {
        let digest = Sha256::digest(pem.unwrap_or("").trim().as_bytes());
        hasher.update(digest);
        hasher.update([0u8]);
    }
    hasher.update(secret.unwrap_or("").as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn build_mysql_pool(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    effective_db: Option<&str>,
) -> Pool {
    let constraints = PoolConstraints::new(0, 6).expect("有效的连接池上下限");
    let pool_opts = PoolOpts::default()
        .with_constraints(constraints)
        .with_inactive_connection_ttl(Duration::from_secs(90))
        .with_ttl_check_interval(Duration::from_secs(30));

    let mut builder = OptsBuilder::default()
        .ip_or_hostname(conn_info.host.clone())
        .tcp_port(if conn_info.port == 0 {
            3306
        } else {
            conn_info.port
        })
        .pool_opts(pool_opts);

    if let Some(user) = conn_info.username.as_deref().filter(|s| !s.is_empty()) {
        builder = builder.user(Some(user.to_string()));
    }
    if let Some(pass) = password.filter(|s| !s.is_empty()) {
        builder = builder.pass(Some(pass.to_string()));
    }
    if let Some(db) = effective_db.filter(|s| !s.trim().is_empty()) {
        builder = builder.db_name(Some(db.to_string()));
    }
    let custom_ca = conn_info
        .ssl_ca_pem
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match conn_info.ssl_mode {
        Some(DbSslMode::Required) => {
            let mut opts = SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true);
            if let Some(ca) = custom_ca {
                // 自定义 CA 优先于跳过证书校验，确保自签证书链真实生效
                opts = SslOpts::default().with_root_certs(vec![ca.as_bytes().to_vec().into()]);
            }
            builder = builder.ssl_opts(opts);
        }
        Some(DbSslMode::VerifyCa) => {
            let mut opts = SslOpts::default();
            if let Some(ca) = custom_ca {
                opts = opts.with_root_certs(vec![ca.as_bytes().to_vec().into()]);
            }
            builder = builder.ssl_opts(opts);
        }
        Some(DbSslMode::Disabled) | Some(DbSslMode::Preferred) | None => {}
    }
    Pool::new(builder)
}

/// 获取（或按指纹创建）MySQL 复用连接；若复用池首次取连失败则自动淘汰并重连一次。
pub(crate) async fn acquire_mysql_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Conn> {
    let effective_db = db_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let db_scope = effective_db.unwrap_or("");
    let cache_key = format!("{}::{db_scope}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, db_scope);

    let (pool, was_cached) = {
        let mut guard = mysql_map()
            .lock()
            .map_err(|_| OxiError::Execution("MySQL 连接池锁异常".to_string()))?;
        let now = Instant::now();
        guard.retain(|_, v| now.duration_since(v.last_used) < IDLE_EVICT_AFTER);

        if let Some(entry) = guard.get_mut(&cache_key) {
            if entry.fingerprint == fingerprint {
                entry.last_used = now;
                (entry.pool.clone(), true)
            } else {
                let old = guard.remove(&cache_key);
                if let Some(o) = old {
                    tokio::spawn(async move {
                        let _ = o.pool.disconnect().await;
                    });
                }
                let p = build_mysql_pool(conn_info, password, effective_db);
                guard.insert(
                    cache_key.clone(),
                    CachedMysqlPool {
                        conn_id: conn_info.id.clone(),
                        fingerprint: fingerprint.clone(),
                        pool: p.clone(),
                        last_used: now,
                    },
                );
                (p, false)
            }
        } else {
            if guard.len() >= MAX_POOLS {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, v)| v.last_used)
                    .map(|(k, _)| k.clone())
                {
                    if let Some(evicted) = guard.remove(&oldest_key) {
                        tokio::spawn(async move {
                            let _ = evicted.pool.disconnect().await;
                        });
                    }
                }
            }
            let p = build_mysql_pool(conn_info, password, effective_db);
            guard.insert(
                cache_key.clone(),
                CachedMysqlPool {
                    conn_id: conn_info.id.clone(),
                    fingerprint: fingerprint.clone(),
                    pool: p.clone(),
                    last_used: now,
                },
            );
            (p, false)
        }
    };

    match tokio::time::timeout(CONNECT_TIMEOUT, pool.get_conn()).await {
        Ok(Ok(conn)) => Ok(conn),
        first_err if was_cached => {
            // 复用池失效（服务端重启或连接超时断连），自动淘汰并重建重试一次
            let fresh_pool = build_mysql_pool(conn_info, password, effective_db);
            if let Ok(mut guard) = mysql_map().lock() {
                if let Some(old) = guard.insert(
                    cache_key,
                    CachedMysqlPool {
                        conn_id: conn_info.id.clone(),
                        fingerprint,
                        pool: fresh_pool.clone(),
                        last_used: Instant::now(),
                    },
                ) {
                    tokio::spawn(async move {
                        let _ = old.pool.disconnect().await;
                    });
                }
            }
            let _ = first_err;
            tokio::time::timeout(CONNECT_TIMEOUT, fresh_pool.get_conn())
                .await
                .map_err(|_| {
                    OxiError::Execution(format!(
                        "连接 MySQL {}:{} 超时（{}秒）",
                        conn_info.host,
                        conn_info.port,
                        CONNECT_TIMEOUT.as_secs()
                    ))
                })?
                .map_err(|e| OxiError::Execution(format!("连接 MySQL 失败: {e}")))
        }
        Ok(Err(e)) => Err(OxiError::Execution(format!("连接 MySQL 失败: {e}"))),
        Err(_) => Err(OxiError::Execution(format!(
            "连接 MySQL {}:{} 超时（{}秒）",
            conn_info.host,
            conn_info.port,
            CONNECT_TIMEOUT.as_secs()
        ))),
    }
}

async fn connect_redis_fresh(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_index: i64,
) -> OxiResult<MultiplexedConnection> {
    let port = if conn_info.port == 0 {
        6379
    } else {
        conn_info.port
    };
    let mut rci = RedisConnectionInfo::default().set_db(db_index);
    if let Some(user) = conn_info.username.as_deref().filter(|s| !s.is_empty()) {
        rci = rci.set_username(user);
    }
    if let Some(pass) = password.filter(|s| !s.is_empty()) {
        rci = rci.set_password(pass);
    }

    let custom_ca = conn_info
        .ssl_ca_pem
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.as_bytes().to_vec());
    let use_tls = matches!(
        conn_info.ssl_mode,
        Some(DbSslMode::Required | DbSslMode::VerifyCa)
    ) || custom_ca.is_some();
    let info: ConnectionInfo = if use_tls {
        let insecure =
            matches!(conn_info.ssl_mode, Some(DbSslMode::Required)) && custom_ca.is_none();
        ConnectionAddr::TcpTls {
            host: conn_info.host.clone(),
            port,
            insecure,
            tls_params: None,
        }
        .into_connection_info()
        .map_err(|e| OxiError::Execution(format!("构造 Redis TLS 连接地址失败: {e}")))?
        .set_redis_settings(rci)
    } else {
        (conn_info.host.clone(), port)
            .into_connection_info()
            .map_err(|e| OxiError::Execution(format!("构造 Redis 连接地址失败: {e}")))?
            .set_redis_settings(rci)
    };

    let client = if let Some(root_cert) = custom_ca {
        Client::build_with_tls(
            info,
            redis::TlsCertificates {
                client_tls: None,
                root_cert: Some(root_cert),
            },
        )
    } else {
        Client::open(info)
    }
    .map_err(|e| OxiError::Execution(format!("构造 Redis 客户端失败: {e}")))?;

    tokio::time::timeout(CONNECT_TIMEOUT, client.get_multiplexed_async_connection())
        .await
        .map_err(|_| {
            OxiError::Execution(format!(
                "连接 Redis {}:{} 超时（{}秒）",
                conn_info.host,
                port,
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| OxiError::Execution(format!("连接 Redis 失败: {e}")))
}

/// 获取（或按指纹复用）Redis 多路复用异步连接，复用前执行 `PING` 探活并在断线时透明重连。
pub(crate) async fn acquire_redis_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<MultiplexedConnection> {
    let db_index: i64 = conn_info
        .database
        .as_deref()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0);
    let db_scope = db_index.to_string();
    let cache_key = format!("{}::{db_scope}", conn_info.id);
    let fingerprint = compute_conn_fingerprint(conn_info, password, &db_scope);

    let cached = {
        let mut guard = redis_map()
            .lock()
            .map_err(|_| OxiError::Execution("Redis 连接缓存锁异常".to_string()))?;
        let now = Instant::now();
        guard.retain(|_, v| now.duration_since(v.last_used) < IDLE_EVICT_AFTER);
        if let Some(entry) = guard.get_mut(&cache_key) {
            if entry.fingerprint == fingerprint {
                entry.last_used = now;
                Some(entry.conn.clone())
            } else {
                guard.remove(&cache_key);
                None
            }
        } else {
            None
        }
    };

    if let Some(mut conn) = cached {
        let alive = tokio::time::timeout(
            REDIS_PING_TIMEOUT,
            redis::cmd("PING").query_async::<String>(&mut conn),
        )
        .await
        .is_ok_and(|r| r.is_ok());
        if alive {
            return Ok(conn);
        }
        if let Ok(mut guard) = redis_map().lock() {
            guard.remove(&cache_key);
        }
    }

    let fresh = connect_redis_fresh(conn_info, password, db_index).await?;
    if let Ok(mut guard) = redis_map().lock() {
        if guard.len() >= MAX_POOLS {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            }
        }
        guard.insert(
            cache_key,
            CachedRedisConn {
                conn_id: conn_info.id.clone(),
                fingerprint,
                conn: fresh.clone(),
                last_used: Instant::now(),
            },
        );
    }
    Ok(fresh)
}

/// 按连接 ID 立即失效对应的 MySQL 池与 Redis 复用连接（编辑或删除连接时调用）。
pub fn invalidate_connection(conn_id: &str) {
    if let Ok(mut guard) = mysql_map().lock() {
        let keys: Vec<String> = guard
            .iter()
            .filter(|(_, v)| v.conn_id == conn_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            if let Some(removed) = guard.remove(&k) {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        let _ = removed.pool.disconnect().await;
                    });
                }
            }
        }
    }
    if let Ok(mut guard) = redis_map().lock() {
        guard.retain(|_, v| v.conn_id != conn_id);
    }
}

/// 清空全部数据库与 Redis 复用连接池（锁定保险库或退出应用时调用）。
pub fn clear_all_pools() {
    if let Ok(mut guard) = mysql_map().lock() {
        let drained: Vec<CachedMysqlPool> = guard.drain().map(|(_, v)| v).collect();
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            for item in drained {
                rt.spawn(async move {
                    let _ = item.pool.disconnect().await;
                });
            }
        }
    }
    if let Ok(mut guard) = redis_map().lock() {
        guard.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn sample_conn(host: &str) -> ConnectionSummary {
        ConnectionSummary {
            id: "c-1".to_string(),
            name: "测试库".to_string(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host: host.to_string(),
            port: 3306,
            username: Some("root".to_string()),
            database: Some("app".to_string()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: true,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn test_fingerprint_changes_on_secret_or_host_or_db() {
        let c1 = sample_conn("127.0.0.1");
        let c2 = sample_conn("10.0.0.2");
        let f1 = compute_conn_fingerprint(&c1, Some("pass1"), "app");
        let f2 = compute_conn_fingerprint(&c1, Some("pass2"), "app");
        let f3 = compute_conn_fingerprint(&c2, Some("pass1"), "app");
        let f4 = compute_conn_fingerprint(&c1, Some("pass1"), "other");
        let f1_again = compute_conn_fingerprint(&c1, Some("pass1"), "app");

        assert_eq!(f1, f1_again);
        assert_ne!(f1, f2);
        assert_ne!(f1, f3);
        assert_ne!(f1, f4);
        assert!(!f1.contains("pass1"));

        let mut with_ca = sample_conn("127.0.0.1");
        with_ca.ssl_ca_pem =
            Some("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----".to_string());
        assert_ne!(f1, compute_conn_fingerprint(&with_ca, Some("pass1"), "app"));
        with_ca.ssl_ca_pem = None;
        with_ca.read_only = true;
        assert_eq!(f1, compute_conn_fingerprint(&with_ca, Some("pass1"), "app"));
    }
}
