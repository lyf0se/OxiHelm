//! SQL Server 单次 TDS 请求的完整 token 流读取（独立小模块，避免撑大 `sqlserver.rs`）。
//!
//! 通过 `Client::query`（RPC `sp_executesql`）一次性执行整段批处理，并在同一 token 流中
//! 按序消费 `Metadata` / `Row` / `RowsAffected`：不拆段、不重放，完整保留 T-SQL 批次作用域
//! （`SCOPE_IDENTITY()`、变量、临时表、TRY/CATCH 均在同一次请求内生效）。

use futures_util::TryStreamExt;
use oxihelm_types::{OxiError, OxiResult};
use tiberius::QueryItem;

use crate::sqlserver::{row_to_json_vec, MssqlClient};
use crate::sqlserver_result::{normalize_mssql_columns, MssqlResultTracker};

/// 执行整段 T-SQL 并归集结果集与受影响行数。
pub(crate) async fn run_mssql_batch(
    client: &mut MssqlClient,
    sql: &str,
) -> OxiResult<(Vec<String>, Vec<Vec<serde_json::Value>>, bool, u64)> {
    let mut stream = client
        .query(sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 执行失败: {e}")))?;
    let mut tracker = MssqlResultTracker::new(sql);
    while let Some(item) = stream
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 结果集失败: {e}")))?
    {
        match item {
            QueryItem::Metadata(meta) => {
                let raw: Vec<String> = meta
                    .columns()
                    .iter()
                    .map(|c| c.name().to_string())
                    .collect();
                tracker.on_metadata(normalize_mssql_columns(&raw));
            }
            QueryItem::Row(row) => tracker.on_row(row_to_json_vec(row)),
            QueryItem::RowsAffected(rows) => tracker.on_rows_affected(rows),
        }
    }
    Ok(tracker.finish())
}
