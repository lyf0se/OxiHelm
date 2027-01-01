//! Redis TLS 客户端构建与多路复用连接（独立模块，避免撑大 `pool.rs`）。
//!
//! 支持 `DbSslMode`（`Disabled` / `Preferred` / `Required` / `VerifyCa`）、自定义 CA PEM
//! 与 mTLS 客户端证书/私钥（PEM + PKCS#8）；`Preferred` 仅在未配置自定义 PEM 且 TLS 握手
//! 失败时降级明文，配置了自定义 CA/客户端证书时绝不静默降级。

use std::time::Duration;

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};
use redis::aio::MultiplexedConnection;
use redis::{Client, ConnectionAddr, ConnectionInfo, IntoConnectionInfo, RedisConnectionInfo};

use crate::tls_policy::{SslPlan, TlsMaterial};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

fn build_redis_client(
    conn_info: &ConnectionSummary,
    rci: &RedisConnectionInfo,
    port: u16,
    tls: bool,
    insecure: bool,
    custom_ca: Option<Vec<u8>>,
    client_tls: Option<(Vec<u8>, Vec<u8>)>,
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

    let build_res = if tls && (custom_ca.is_some() || client_tls.is_some()) {
        let certs = redis::TlsCertificates {
            client_tls: client_tls.map(|(client_cert, client_key)| redis::ClientTlsConfig {
                client_cert,
                client_key,
            }),
            root_cert: custom_ca,
        };
        Client::build_with_tls(info, certs)
    } else {
        Client::open(info)
    };
    build_res.map_err(|e| OxiError::Execution(format!("构造 Redis 客户端失败: {e}")))
}

#[allow(clippy::too_many_arguments)]
async fn try_connect_redis(
    conn_info: &ConnectionSummary,
    rci: &RedisConnectionInfo,
    port: u16,
    tls: bool,
    insecure: bool,
    custom_ca: Option<Vec<u8>>,
    client_tls: Option<(Vec<u8>, Vec<u8>)>,
) -> OxiResult<MultiplexedConnection> {
    let client = build_redis_client(conn_info, rci, port, tls, insecure, custom_ca, client_tls)?;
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

/// 将归一化 TLS 策略映射为 Redis 连接参数：`(启用 TLS, insecure 跳过校验, 自定义 CA)`。
///
/// 与 `pool.rs` 原有语义保持一致：`Opportunistic` 仅在配置自定义 CA 时严格校验，
/// 未配置 CA（含仅配置 mTLS 客户端证书）时允许自签证书；`Required` 由 `verify_chain` 决定。
fn redis_ssl_transport(plan: SslPlan, custom_ca: Option<Vec<u8>>) -> (bool, bool, Option<Vec<u8>>) {
    match plan {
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
    }
}

/// `Preferred/Opportunistic` 且未配置任何自定义 PEM 时才允许 TLS 失败后降级明文。
fn allows_plaintext_fallback(plan: SslPlan, has_custom_pem: bool) -> bool {
    !has_custom_pem
        && matches!(
            plan,
            SslPlan::Opportunistic {
                use_custom_ca: false
            }
        )
}

pub(crate) async fn connect_redis_fresh(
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

    // 成对校验客户端证书/私钥（只填一半直接报错）；Disabled 模式忽略自定义 PEM
    let mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    let material = TlsMaterial::load_for_mode(conn_info, mode)?;
    let client_tls: Option<(Vec<u8>, Vec<u8>)> = material
        .identity
        .map(|(cert, key)| (cert.as_bytes().to_vec(), key.as_bytes().to_vec()));
    let custom_ca = material.ca.map(|s| s.as_bytes().to_vec());
    let has_custom_pem = material.has_custom_pem();
    // 仅自定义 CA 参与证书链策略判定（mTLS 客户端证书不影响是否校验服务端证书）
    let plan = material.plan(conn_info.ssl_mode);
    let (tls, insecure, ca_for_tls) = redis_ssl_transport(plan, custom_ca);
    // 明文模式忽略自定义 PEM
    let tls_identity = if tls { client_tls } else { None };
    let first = try_connect_redis(
        conn_info,
        &rci,
        port,
        tls,
        insecure,
        ca_for_tls,
        tls_identity.clone(),
    )
    .await;
    if first.is_ok() || !allows_plaintext_fallback(plan, has_custom_pem) {
        return first;
    }
    // Preferred/None：未配置自定义 PEM 时，TLS 握手或协商失败自动降级明文
    try_connect_redis(conn_info, &rci, port, false, false, None, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tls_policy::effective_ssl_plan;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, DbSslMode, EnvironmentTag};

    fn conn(mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "r-1".into(),
            name: "redis".into(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 6379,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(mode),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn redis_tls_client_accepts_custom_ca_and_mtls_pems() {
        // Windows SChannel `Identity::from_pkcs8` 仅支持 RSA 私钥，使用固定测试夹具（自签名，仅测试用）
        let client_cert_pem = include_str!("tests/fixtures/test-client-cert.pem.txt");
        let client_key_pem = include_str!("tests/fixtures/test-client-key.pem.txt");
        let rci = RedisConnectionInfo::default();
        let c = conn(DbSslMode::VerifyCa);

        // 自定义 CA + mTLS 客户端证书/私钥：PEM 在构建客户端时被真实解析
        let built = build_redis_client(
            &c,
            &rci,
            6380,
            true,
            false,
            Some(client_cert_pem.as_bytes().to_vec()),
            Some((
                client_cert_pem.as_bytes().to_vec(),
                client_key_pem.as_bytes().to_vec(),
            )),
        );
        assert!(
            built.is_ok(),
            "合法 CA + mTLS 应构建成功: {:?}",
            built.err()
        );

        // 非法 CA PEM 必须报错（证明自定义 CA 真正生效）
        let bad_ca = build_redis_client(
            &c,
            &rci,
            6380,
            true,
            false,
            Some(b"not-a-cert".to_vec()),
            None,
        );
        assert!(bad_ca.is_err());

        // 非法客户端私钥必须报错
        let bad_key = build_redis_client(
            &c,
            &rci,
            6380,
            true,
            false,
            Some(client_cert_pem.as_bytes().to_vec()),
            Some((client_cert_pem.as_bytes().to_vec(), b"not-a-key".to_vec())),
        );
        assert!(bad_key.is_err());
    }

    #[tokio::test]
    async fn redis_pairing_validation_rejects_half_identity() {
        let mut c = conn(DbSslMode::Required);
        c.ssl_cert_pem = Some("CERT".into());
        let err = connect_redis_fresh(&c, None, 0).await.unwrap_err();
        assert!(err.to_string().contains("sslKeyPem"), "{err}");

        // 明文模式忽略自定义 PEM（不校验半对身份），与 Mongo / Oracle 语义一致
        let mut plain = conn(DbSslMode::Disabled);
        plain.ssl_key_pem = Some("KEY".into());
        let material = TlsMaterial::load_for_mode(&plain, DbSslMode::Disabled).unwrap();
        assert!(material.identity.is_none() && material.ca.is_none());
        assert!(TlsMaterial::load_for_mode(&plain, DbSslMode::Preferred).is_err());
    }

    #[test]
    fn redis_ssl_plan_restores_opportunistic_and_mtls_semantics() {
        let ca = b"ca-bytes".to_vec();
        // Preferred 未配置 CA：允许自签（insecure=true），不降级前先走 TLS
        let plan_pref = effective_ssl_plan(Some(DbSslMode::Preferred), false);
        assert_eq!(redis_ssl_transport(plan_pref, None), (true, true, None));
        // Preferred + 自定义 CA：严格校验并携带 CA
        let plan_pref_ca = effective_ssl_plan(Some(DbSslMode::Preferred), true);
        let (tls, insecure, ca_opt) = redis_ssl_transport(plan_pref_ca, Some(ca.clone()));
        assert!(tls && !insecure);
        assert_eq!(ca_opt.as_deref(), Some(ca.as_slice()));
        // Required + 仅 mTLS（无自定义 CA）：历史策略 verify_chain=false → 允许自签
        let plan_req_mtls = effective_ssl_plan(Some(DbSslMode::Required), false);
        assert_eq!(redis_ssl_transport(plan_req_mtls, None), (true, true, None));
        // VerifyCa：始终严格校验
        let plan_verify = effective_ssl_plan(Some(DbSslMode::VerifyCa), false);
        assert_eq!(redis_ssl_transport(plan_verify, None), (true, false, None));
        // Disabled：明文
        let plan_plain = effective_ssl_plan(Some(DbSslMode::Disabled), true);
        assert_eq!(
            redis_ssl_transport(plan_plain, Some(ca.clone())),
            (false, false, None)
        );

        // 降级策略：仅 Preferred 且未配置任何自定义 PEM 时允许
        assert!(allows_plaintext_fallback(plan_pref, false));
        assert!(!allows_plaintext_fallback(plan_pref, true)); // 含 mTLS 客户端证书
        assert!(!allows_plaintext_fallback(plan_pref_ca, false));
        assert!(!allows_plaintext_fallback(plan_req_mtls, false));
    }
}
