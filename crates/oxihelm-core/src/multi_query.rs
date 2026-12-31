//! 原生多结果集与手动事务会话的核心编排（统一走服务端 L0/L1/L2 风控）。

use std::time::Instant;

use oxihelm_types::{
    ActionDomain, DbMultiQueryInput, DbMultiQueryResult, DbTxActionResult, DbTxExecuteInput,
    DbTxSessionInfo,
};

use crate::OxiHelmCore;

impl OxiHelmCore {
    /// 在后端单次执行多语句并返回全部结果集（经 L0/L1/L2 风控复核）。
    pub async fn db_execute_multi_result(
        &self,
        input: DbMultiQueryInput,
    ) -> Result<DbMultiQueryResult, oxihelm_types::OxiError> {
        let start = Instant::now();
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &input.sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let results = oxihelm_db::multi_query::execute_multi_query(
            &conn,
            secret.as_deref(),
            input.database.as_deref(),
            &input.sql,
        )
        .await?;
        let n = results.len();
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbMultiQueryResult {
            results,
            elapsed_ms,
            message: format!("原生执行完成，共 {n} 个结果集（{elapsed_ms} ms）"),
        })
    }

    /// 开启手动事务会话（连接独立持有，闲置 15 分钟自动回滚回收；只读连接直接拒绝）。
    pub async fn db_begin_transaction(
        &self,
        connection_id: &str,
        database: Option<String>,
    ) -> Result<DbTxSessionInfo, oxihelm_types::OxiError> {
        let (raw_conn, secret) = self.load_conn_with_secret(connection_id)?;
        self.ensure_connection_writable(&raw_conn.id)?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let tx_id =
            oxihelm_db::multi_query::begin_session(&conn, secret.as_deref(), database.as_deref())
                .await?;
        Ok(DbTxSessionInfo {
            tx_id,
            connection_id: connection_id.to_string(),
            database,
        })
    }

    /// 在已开启的手动事务会话中执行 SQL（写操作仍需 L1/L2 确认，返回全部结果集）。
    ///
    /// 事务会话必须与请求声明的 `connection_id` 严格一致，杜绝切换连接后用错误上下文操作旧事务。
    pub async fn db_execute_in_transaction(
        &self,
        input: DbTxExecuteInput,
    ) -> Result<DbMultiQueryResult, oxihelm_types::OxiError> {
        let start = Instant::now();
        let conn_id = oxihelm_db::multi_query::session_connection_id(&input.tx_id)?;
        if conn_id != input.connection_id {
            return Err(oxihelm_types::OxiError::Validation(
                "事务会话不属于当前连接，请勿跨连接执行未提交事务".into(),
            ));
        }
        let (raw_conn, _) = self.load_conn_with_secret(&conn_id)?;
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &input.sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let results = oxihelm_db::multi_query::exec_in_session(&input.tx_id, &input.sql).await?;
        let n = results.len();
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbMultiQueryResult {
            results,
            elapsed_ms,
            message: format!("事务内执行完成（未提交，共 {n} 个结果集，{elapsed_ms} ms）"),
        })
    }

    pub async fn db_commit_transaction(
        &self,
        tx_id: &str,
    ) -> Result<DbTxActionResult, oxihelm_types::OxiError> {
        let message = oxihelm_db::multi_query::end_session(tx_id, true).await?;
        Ok(DbTxActionResult {
            tx_id: tx_id.to_string(),
            action: "commit".into(),
            message,
        })
    }

    pub async fn db_rollback_transaction(
        &self,
        tx_id: &str,
    ) -> Result<DbTxActionResult, oxihelm_types::OxiError> {
        let message = oxihelm_db::multi_query::end_session(tx_id, false).await?;
        Ok(DbTxActionResult {
            tx_id: tx_id.to_string(),
            action: "rollback".into(),
            message,
        })
    }
}
