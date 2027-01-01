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
/// 归一化后的 TLS 决策（MySQL / Redis 共用，便于单测穷举全部模式 × 自定义 CA 组合）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SslPlan {
    /// 明文直连（忽略自定义 CA）。
    Plaintext,
    /// 优先 TLS，服务端不支持或握手失败时自动降级明文。
    Opportunistic { use_custom_ca: bool },
    /// 强制 TLS；`verify_chain` 为 false 时允许自签名。
    Required {
        verify_chain: bool,
        use_custom_ca: bool,
    },
}
/// 依据 `DbSslMode` 与是否配置自定义 CA 计算 TLS 策略。
pub(crate) fn effective_ssl_plan(mode: Option<DbSslMode>, has_custom_ca: bool) -> SslPlan {
    match mode.unwrap_or(DbSslMode::Preferred) {
        DbSslMode::Disabled => SslPlan::Plaintext,
        DbSslMode::Preferred => SslPlan::Opportunistic {
            use_custom_ca: has_custom_ca,
        },
        DbSslMode::Required => SslPlan::Required {
            verify_chain: has_custom_ca,
            use_custom_ca: has_custom_ca,
        },
        DbSslMode::VerifyCa => SslPlan::Required {
            verify_chain: true,
            use_custom_ca: has_custom_ca,
        },
    }
}
/// 将归一化策略转换为 MySQL `SslOpts`（Plaintext 返回 None）。
pub(crate) fn mysql_ssl_opts(plan: SslPlan, custom_ca: Option<&str>) -> Option<SslOpts> {
    let mut opts = SslOpts::default();
    let (verify_chain, use_custom_ca) = match plan {
        SslPlan::Plaintext => return None,
        // Preferred：配置自定义 CA 时按 CA 严格校验证书链与域名；未配置时才允许自签名
        SslPlan::Opportunistic { use_custom_ca } => (use_custom_ca, use_custom_ca),
        SslPlan::Required {
            verify_chain,
            use_custom_ca,
        } => (verify_chain, use_custom_ca),
    };
    if !verify_chain {
        opts = opts
            .with_danger_accept_invalid_certs(true)
            .with_danger_skip_domain_validation(true);
    }
    if use_custom_ca {
        if let Some(ca) = custom_ca {
            opts = opts.with_root_certs(vec![ca.as_bytes().to_vec().into()]);
        }
    }
    Some(opts)
}

fn build_mysql_pool(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    effective_db: Option<&str>,
    plan: SslPlan,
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
    if let Some(opts) = mysql_ssl_opts(plan, custom_ca) {
        builder = builder.ssl_opts(opts);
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
    let has_custom_ca = conn_info
        .ssl_ca_pem
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let plan = effective_ssl_plan(conn_info.ssl_mode, has_custom_ca);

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
                let p = build_mysql_pool(conn_info, password, effective_db, plan);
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
            let p = build_mysql_pool(conn_info, password, effective_db, plan);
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

    let timeout_err = || {
        OxiError::Execution(format!(
            "连接 MySQL {}:{} 超时（{}秒）",
            conn_info.host,
            conn_info.port,
            CONNECT_TIMEOUT.as_secs()
        ))
    };
    let replace_cached_pool = |new_pool: Pool| {
        if let Ok(mut guard) = mysql_map().lock() {
            if let Some(old) = guard.insert(
                cache_key.clone(),
                CachedMysqlPool {
                    conn_id: conn_info.id.clone(),
                    fingerprint: fingerprint.clone(),
                    pool: new_pool.clone(),
                    last_used: Instant::now(),
                },
            ) {
                tokio::spawn(async move {
                    let _ = old.pool.disconnect().await;
                });
            }
        }
    };

    // `None` 表示超时，`Some(msg)` 表示连接/握手/认证错误文本
    let mut last_error: Option<String> =
        match tokio::time::timeout(CONNECT_TIMEOUT, pool.get_conn()).await {
            Ok(Ok(conn)) => return Ok(conn),
            Ok(Err(e)) => Some(e.to_string()),
            Err(_) => None,
        };

    // 复用池失效（服务端重启/断连）：按同一 TLS 计划重建并重试一次
    if was_cached {
        let fresh_pool = build_mysql_pool(conn_info, password, effective_db, plan);
        replace_cached_pool(fresh_pool.clone());
        match tokio::time::timeout(CONNECT_TIMEOUT, fresh_pool.get_conn()).await {
            Ok(Ok(conn)) => return Ok(conn),
            Ok(Err(e)) => last_error = Some(e.to_string()),
            Err(_) => last_error = None,
        }
    }

    // Preferred 降级仅限「未配置自定义 CA 且错误明确为服务端不支持 SSL」：
    // 证书校验失败、主机名不匹配、认证失败、超时一律不得降级明文重发密码。
    if let Some(err_text) = last_error.as_deref() {
        if should_fallback_to_plaintext(plan, err_text) {
            let plain_pool =
                build_mysql_pool(conn_info, password, effective_db, SslPlan::Plaintext);
            replace_cached_pool(plain_pool.clone());
            return tokio::time::timeout(CONNECT_TIMEOUT, plain_pool.get_conn())
                .await
                .map_err(|_| timeout_err())?
                .map_err(|e| OxiError::Execution(format!("连接 MySQL 失败: {e}")));
        }
    }
    match last_error {
        Some(msg) => Err(OxiError::Execution(format!("连接 MySQL 失败: {msg}"))),
        None => Err(timeout_err()),
    }
}
/// Preferred 模式是否允许降级明文：仅限未配置自定义 CA 且服务端明确不支持 SSL 能力。
pub(crate) fn should_fallback_to_plaintext(plan: SslPlan, error_text: &str) -> bool {
    let SslPlan::Opportunistic {
        use_custom_ca: false,
    } = plan
    else {
        return false;
    };
    let lower = error_text.to_ascii_lowercase();
    let server_lacks_tls = lower.contains("server does not have this capability")
        || lower.contains("does not support ssl")
        || lower.contains("does not support tls")
        || lower.contains("ssl is not supported")
        || lower.contains("tls is not supported");
    if !server_lacks_tls {
        return false;
    }
    // 双重防护：任何证书/认证/握手错误即使文案相似也绝不降级
    let deny_markers = [
        "certificate",
        "access denied",
        "authentication",
        "password",
        "hostname",
        "handshake",
        "verify",
    ];
    !deny_markers.iter().any(|marker| lower.contains(marker))
}

fn build_redis_client(
    conn_info: &ConnectionSummary,
    rci: &RedisConnectionInfo,
    port: u16,
    tls: bool,
    insecure: bool,
    custom_ca: Option<Vec<u8>>,
) -> OxiResult<Client> {
    let info: ConnectionInfo = if tls {
        ConnectionAddr::TcpTls {
            host: conn_info.host.clone(),
            port,
            insecure,
            tls_params: None,
        }
        .into_connection_info()
        .map_err(|e| OxiError::Execution(format!("构造 Redis TLS 连接地址失败: {e}")))?
        .set_redis_settings(rci.clone())
    } else {
        (conn_info.host.clone(), port)
            .into_connection_info()
            .map_err(|e| OxiError::Execution(format!("构造 Redis 连接地址失败: {e}")))?
            .set_redis_settings(rci.clone())
    };

    let build_res = if tls {
        if let Some(root_cert) = custom_ca {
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
    } else {
        Client::open(info)
    };
    build_res.map_err(|e| OxiError::Execution(format!("构造 Redis 客户端失败: {e}")))
}

async fn try_connect_redis(
    conn_info: &ConnectionSummary,
    rci: &RedisConnectionInfo,
    port: u16,
    tls: bool,
    insecure: bool,
    custom_ca: Option<Vec<u8>>,
) -> OxiResult<MultiplexedConnection> {
    let client = build_redis_client(conn_info, rci, port, tls, insecure, custom_ca)?;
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
    let plan = effective_ssl_plan(conn_info.ssl_mode, custom_ca.is_some());
    let (tls, insecure, ca_for_tls) = match plan {
        SslPlan::Plaintext => (false, false, None),
        SslPlan::Opportunistic { use_custom_ca } => (
            true,
            !use_custom_ca,
            if use_custom_ca { custom_ca } else { None },
        ),
        SslPlan::Required {
            verify_chain,
            use_custom_ca,
        } => (
            true,
            !verify_chain,
            if use_custom_ca { custom_ca } else { None },
        ),
    };
    let first = try_connect_redis(conn_info, &rci, port, tls, insecure, ca_for_tls).await;
    if first.is_ok() || !matches!(plan, SslPlan::Opportunistic { .. }) {
        return first;
    }
    // Preferred/None：TLS 握手或协商失败时自动降级明文
    try_connect_redis(conn_info, &rci, port, false, false, None).await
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
    crate::managed_pools::invalidate_connection(conn_id);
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
    crate::managed_pools::clear_all_pools();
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
