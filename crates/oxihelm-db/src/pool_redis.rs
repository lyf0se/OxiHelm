//! Redis TLS 客户端构建与多路复用连接（独立模块，避免撑大 `pool.rs`）。
//!
//! 支持 `DbSslMode`（`Disabled` / `Preferred` / `Required` / `VerifyCa`）、自定义 CA PEM
//! 与 mTLS 客户端证书/私钥（PEM + PKCS#8）；`Preferred` 仅在未配置自定义 PEM 且 TLS 握手
//! 失败时降级明文，配置了自定义 CA/客户端证书时绝不静默降级。

use std::time::Duration;

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};
use redis::aio::MultiplexedConnection;
use redis::{Client, ConnectionAddr, ConnectionInfo, IntoConnectionInfo, RedisConnectionInfo};

use crate::pool::{effective_ssl_plan, SslPlan};
use crate::tls_pem;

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

    // 成对校验客户端证书/私钥（只填一半直接报错，不静默忽略）
    let client_tls: Option<(Vec<u8>, Vec<u8>)> = tls_pem::client_identity_pems(conn_info)?
        .map(|(cert, key)| (cert.as_bytes().to_vec(), key.as_bytes().to_vec()));
    let custom_ca = tls_pem::ca_pem(conn_info).map(|s| s.as_bytes().to_vec());
    let has_custom_pem = custom_ca.is_some() || client_tls.is_some();
    let plan = effective_ssl_plan(conn_info.ssl_mode, has_custom_pem);
    let (tls, insecure, ca_for_tls) = match plan {
        SslPlan::Plaintext => (false, false, None),
        SslPlan::Opportunistic { .. } => (true, false, custom_ca),
        SslPlan::Required {
            verify_chain,
            use_custom_ca,
        } => (
            true,
            !verify_chain,
            if use_custom_ca { custom_ca } else { None },
        ),
    };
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
    if first.is_ok() || has_custom_pem || !matches!(plan, SslPlan::Opportunistic { .. }) {
        return first;
    }
    // Preferred/None：未配置自定义 PEM 时，TLS 握手或协商失败自动降级明文
    try_connect_redis(conn_info, &rci, port, false, false, None, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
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

        // 明文模式忽略自定义 PEM，但仍必须成对校验
        let mut plain = conn(DbSslMode::Disabled);
        plain.ssl_key_pem = Some("KEY".into());
        assert!(connect_redis_fresh(&plain, None, 0).await.is_err());
    }
}
