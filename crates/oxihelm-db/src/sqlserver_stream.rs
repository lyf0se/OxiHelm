//! SQL Server `simple_query` 流式结果读取辅助（独立小模块，避免撑大 `sqlserver.rs` 与 `sqlserver_result.rs`）。

use futures_util::TryStreamExt;
use oxihelm_types::{OxiError, OxiResult};
use tiberius::QueryItem;

use crate::sqlserver::{row_to_json_vec, MssqlClient};
use crate::sqlserver_result::{normalize_mssql_columns, MssqlResultCollector};

/// 在已建立的连接上流式执行一条可能返回结果集的 T-SQL，并把每个结果集喂给归集器（新元数据重置边界）。
pub(crate) async fn stream_mssql_query(
    client: &mut MssqlClient,
    sql: &str,
    collector: &mut MssqlResultCollector,
) -> OxiResult<()> {
    let mut stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 执行失败: {e}")))?;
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
                collector.start_result_set(normalize_mssql_columns(&raw));
            }
            QueryItem::Row(row) => collector.push_row(row_to_json_vec(row)),
        }
    }
    Ok(())
}
