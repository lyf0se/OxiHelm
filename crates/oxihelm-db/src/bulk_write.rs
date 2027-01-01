//! 批量写入加速通道（迭代 E）：PostgreSQL `COPY ... FROM STDIN` 文本流批写器。
//!
//! 与逐批多行 `INSERT` 相比，`COPY` 单条语句原子写入一批行并省去逐行 SQL 解析开销；
//! 写入器在单次传输内复用同一条专用连接，避免每批重新握手。

use futures_util::SinkExt;
use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};

/// PostgreSQL COPY 文本格式批写器（单连接复用，逐批 `COPY ... FROM STDIN` 原子写入）。
pub struct PgCopyWriter {
    client: tokio_postgres::Client,
}

impl PgCopyWriter {
    /// 建立专用写入连接（复用与常规查询一致的 TLS / mTLS / 超时配置）。
    pub async fn connect(
        conn_info: &ConnectionSummary,
        password: Option<&str>,
        database: Option<&str>,
    ) -> OxiResult<Self> {
        let client = crate::pg_tls::open_client(conn_info, password, database).await?;
        Ok(Self { client })
    }

    /// 执行一条 `COPY <table> (<cols>) FROM STDIN` 并发送文本格式载荷，返回服务端确认写入的行数。
    pub async fn copy_text(&self, copy_sql: &str, payload: String) -> OxiResult<u64> {
        let sink = self
            .client
            .copy_in::<_, bytes::Bytes>(copy_sql)
            .await
            .map_err(|e| {
                OxiError::Execution(format!("PostgreSQL COPY 启动失败: {}", format_err(&e)))
            })?;
        futures_util::pin_mut!(sink);
        if !payload.is_empty() {
            sink.send(bytes::Bytes::from(payload)).await.map_err(|e| {
                OxiError::Execution(format!("PostgreSQL COPY 写入失败: {}", format_err(&e)))
            })?;
        }
        sink.finish().await.map_err(|e| {
            OxiError::Execution(format!("PostgreSQL COPY 提交失败: {}", format_err(&e)))
        })
    }
}

fn format_err(err: &tokio_postgres::Error) -> String {
    crate::postgres::format_pg_error(err)
}
