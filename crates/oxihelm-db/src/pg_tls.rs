//! PostgreSQL 建连与 `CancelToken` 共享的 TLS 构建器。
//!
//! 取消查询（`CancelToken::cancel_query`）必须与主连接使用完全一致的 TLS 策略：
//! - `Disabled` 模式走 `NoTls`（旧实现裸建 TLS 连接器会导致明文 PG 取消失败）；
//! - `Preferred` / `Required` / `VerifyCa` 模式复用 `build_tls_connector`（含自定义 CA 与 PKCS#8 客户端证书），
//!   避免自签证书/自定义 CA 场景下取消报文被 TLS 握手拒绝。

use std::time::Duration;

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiError, OxiResult};
use postgres_native_tls::MakeTlsConnector;
use tokio_postgres::config::SslMode;
use tokio_postgres::{Client, Config, NoTls};

/// 默认建连超时时间。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// 取消查询连接的 TLS 策略（与主连接同源）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PgCancelPlan {
    Plaintext,
    Tls,
}

/// 依据 `DbSslMode` 判定取消连接是否启用 TLS。
pub(crate) fn cancel_plan(mode: DbSslMode) -> PgCancelPlan {
    match mode {
        DbSslMode::Disabled => PgCancelPlan::Plaintext,
        DbSslMode::Preferred | DbSslMode::Required | DbSslMode::VerifyCa => PgCancelPlan::Tls,
    }
}

/// 将 `DbSslMode` 映射为 `tokio_postgres` 的 SSL 协商模式。
pub(crate) fn pg_ssl_mode(mode: DbSslMode) -> SslMode {
    match mode {
        DbSslMode::Disabled => SslMode::Disable,
        DbSslMode::Preferred => SslMode::Prefer,
        DbSslMode::Required | DbSslMode::VerifyCa => SslMode::Require,
    }
}

/// 依据连接 TLS 配置构建连接器（供建连与 `CancelToken` 取消共用）。
pub(crate) fn build_tls_connector(
    conn_info: &ConnectionSummary,
    ssl_mode: DbSslMode,
) -> OxiResult<MakeTlsConnector> {
    let mut tls_builder = native_tls::TlsConnector::builder();
    let custom_ca = conn_info
        .ssl_ca_pem
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if matches!(ssl_mode, DbSslMode::Preferred | DbSslMode::Required) && custom_ca.is_none() {
        tls_builder.danger_accept_invalid_certs(true);
        tls_builder.danger_accept_invalid_hostnames(true);
    }
    if let Some(ca_pem) = custom_ca {
        let cert = native_tls::Certificate::from_pem(ca_pem.as_bytes())
            .map_err(|e| OxiError::Execution(format!("解析自定义 PostgreSQL CA 证书失败: {e}")))?;
        tls_builder.add_root_certificate(cert);
    }
    if let (Some(cert_pem), Some(key_pem)) = (
        conn_info
            .ssl_cert_pem
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        conn_info
            .ssl_key_pem
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        let identity = native_tls::Identity::from_pkcs8(cert_pem.as_bytes(), key_pem.as_bytes())
            .map_err(|e| {
                OxiError::Execution(format!(
                    "解析 PostgreSQL 客户端 PKCS#8 证书/私钥失败（需 PEM 格式）: {e}"
                ))
            })?;
        tls_builder.identity(identity);
    }
    let tls_connector = tls_builder
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 PostgreSQL TLS 连接器失败: {e}")))?;
    Ok(MakeTlsConnector::new(tls_connector))
}

/// 建立单个 PostgreSQL 异步连接（自动驱动后台 I/O 任务）。
pub(crate) async fn open_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Client> {
    let ssl_mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    let mut cfg = Config::new();
    cfg.host(conn_info.host.trim())
        .port(if conn_info.port == 0 {
            5432
        } else {
            conn_info.port
        })
        .connect_timeout(CONNECT_TIMEOUT)
        .application_name("OxiHelm")
        .ssl_mode(pg_ssl_mode(ssl_mode));

    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("postgres");
    cfg.user(user);

    if let Some(pass) = password.filter(|s| !s.is_empty()) {
        cfg.password(pass);
    }

    let dbname = db_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("postgres");
    cfg.dbname(dbname);

    let connect_timeout_err = || {
        OxiError::Execution(format!(
            "连接 PostgreSQL {}:{} 超时（{}秒）",
            conn_info.host,
            conn_info.port,
            CONNECT_TIMEOUT.as_secs()
        ))
    };

    let client = if matches!(ssl_mode, DbSslMode::Disabled) {
        let (client, connection) = tokio::time::timeout(CONNECT_TIMEOUT, cfg.connect(NoTls))
            .await
            .map_err(|_| connect_timeout_err())?
            .map_err(|e| OxiError::Execution(format!("连接 PostgreSQL 失败: {e}")))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        client
    } else {
        let tls = build_tls_connector(conn_info, ssl_mode)?;
        let (client, connection) = tokio::time::timeout(CONNECT_TIMEOUT, cfg.connect(tls))
            .await
            .map_err(|_| connect_timeout_err())?
            .map_err(|e| OxiError::Execution(format!("连接 PostgreSQL 失败: {e}")))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        client
    };

    Ok(client)
}

/// 使用与主连接一致的 TLS 策略向服务端发送取消报文。
pub(crate) async fn cancel_query(
    token: tokio_postgres::CancelToken,
    conn_info: &ConnectionSummary,
) {
    let ssl_mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    match cancel_plan(ssl_mode) {
        PgCancelPlan::Plaintext => {
            let _ = token.cancel_query(NoTls).await;
        }
        PgCancelPlan::Tls => match build_tls_connector(conn_info, ssl_mode) {
            Ok(tls) => {
                let _ = token.cancel_query(tls).await;
            }
            Err(_) => {
                // 自定义证书解析失败时退回默认系统信任连接器，避免取消链路彻底失效
                if let Ok(connector) = native_tls::TlsConnector::builder().build() {
                    let _ = token.cancel_query(MakeTlsConnector::new(connector)).await;
                }
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn sample_conn(mode: DbSslMode) -> ConnectionSummary {
        ConnectionSummary {
            id: "pg-tls".into(),
            name: "pg-tls".into(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 5432,
            username: Some("postgres".into()),
            database: Some("postgres".into()),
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
    fn test_pg_ssl_mode_and_cancel_plan_matrix() {
        assert_eq!(pg_ssl_mode(DbSslMode::Disabled), SslMode::Disable);
        assert_eq!(pg_ssl_mode(DbSslMode::Preferred), SslMode::Prefer);
        assert_eq!(pg_ssl_mode(DbSslMode::Required), SslMode::Require);
        assert_eq!(pg_ssl_mode(DbSslMode::VerifyCa), SslMode::Require);
        assert_eq!(cancel_plan(DbSslMode::Disabled), PgCancelPlan::Plaintext);
        assert_eq!(cancel_plan(DbSslMode::Preferred), PgCancelPlan::Tls);
        assert_eq!(cancel_plan(DbSslMode::Required), PgCancelPlan::Tls);
        assert_eq!(cancel_plan(DbSslMode::VerifyCa), PgCancelPlan::Tls);
    }

    #[test]
    fn test_tls_connector_reads_custom_ca_and_client_cert() {
        // 无 CA：Preferred/Required 允许自签，VerifyCa 使用系统根证书
        assert!(
            build_tls_connector(&sample_conn(DbSslMode::Preferred), DbSslMode::Preferred).is_ok()
        );
        assert!(
            build_tls_connector(&sample_conn(DbSslMode::Required), DbSslMode::Required).is_ok()
        );
        assert!(
            build_tls_connector(&sample_conn(DbSslMode::VerifyCa), DbSslMode::VerifyCa).is_ok()
        );

        // 非法 CA PEM 必须报错（证明自定义 CA 被真正读取，而不是静默忽略）
        let mut bad_ca = sample_conn(DbSslMode::VerifyCa);
        bad_ca.ssl_ca_pem = Some("not-a-pem-cert".into());
        assert!(build_tls_connector(&bad_ca, DbSslMode::VerifyCa).is_err());

        // 自签证书作为自定义 CA：解析成功（与取消链路复用同一构建器）
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let ca_pem = certified.cert.pem();
        let mut with_ca = sample_conn(DbSslMode::VerifyCa);
        with_ca.ssl_ca_pem = Some(ca_pem.clone());
        let ca_only = build_tls_connector(&with_ca, DbSslMode::VerifyCa);
        assert!(ca_only.is_ok(), "自定义 CA 解析失败: {:?}", ca_only.err());

        // 客户端证书/私钥字段必须被真正读取并校验（非法 PKCS#8 报明确错误）
        let mut bad_key = sample_conn(DbSslMode::Required);
        bad_key.ssl_cert_pem = Some(ca_pem);
        bad_key.ssl_key_pem = Some("not-a-pkcs8-key".into());
        let err = match build_tls_connector(&bad_key, DbSslMode::Required) {
            Err(e) => e,
            Ok(_) => panic!("非法客户端私钥必须报错"),
        };
        assert!(
            err.to_string().contains("PKCS#8"),
            "错误信息应指向客户端证书/私钥解析: {err}"
        );
    }
}
