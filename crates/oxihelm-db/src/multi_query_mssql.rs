//! SQL Server 原生多结果集归集与手动事务后端辅助（独立小模块，避免撑大 `multi_query.rs`）。
//!
//! 复用同一次 TDS token 流：每个 `QueryItem::Metadata` 开启一个新结果集，
//! `Row` 追加行数据（截断到 `MAX_RESULT_ROWS`），`RowsAffected` 归入当前结果集受影响行数；
//! 纯写批次（无元数据）按受影响行数生成空列结果集，与 MySQL/PG 的多结果语义保持一致。

use oxihelm_types::{DbResultSetItem, OxiError, OxiResult};
use serde_json::Value as JsonValue;
use tiberius::QueryItem;

use crate::sqlserver::MssqlClient;
use crate::sqlserver_result::{normalize_mssql_columns, MAX_PREVIEW_ROWS};

/// 纯状态归集器：与 TDS 流解耦，便于离线单测多结果集边界。
#[derive(Debug, Default)]
pub(crate) struct MssqlMultiCollector {
    sets: Vec<DbResultSetItem>,
    open: Option<DbResultSetItem>,
}

impl MssqlMultiCollector {
    pub(crate) fn on_metadata(&mut self, columns: Vec<String>) {
        self.flush_open();
        self.open = Some(DbResultSetItem {
            columns: normalize_mssql_columns(&columns),
            rows: Vec::new(),
            affected_rows: 0,
        });
    }

    pub(crate) fn on_row(&mut self, row: Vec<JsonValue>) {
        let open = self.open.get_or_insert_with(|| DbResultSetItem {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: 0,
        });
        if open.rows.len() < MAX_PREVIEW_ROWS {
            open.rows.push(row);
        }
    }

    pub(crate) fn on_rows_affected(&mut self, rows: u64) {
        match self.open.as_mut() {
            // 已有结果集：SELECT / OUTPUT DML 的 Done 行数不计入受影响行数，
            // 仅当结果集没有任何列（纯写批次）时才作为影响行数。
            Some(open) if !open.columns.is_empty() => {}
            Some(open) => open.affected_rows = open.affected_rows.saturating_add(rows),
            None if rows > 0 => self.sets.push(DbResultSetItem {
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: rows,
            }),
            None => {}
        }
    }

    fn flush_open(&mut self) {
        if let Some(set) = self.open.take() {
            // 丢弃完全空且无行数的占位结果集（如 SET / 空 Done）
            if !set.columns.is_empty() || !set.rows.is_empty() || set.affected_rows > 0 {
                self.sets.push(set);
            }
        }
    }

    pub(crate) fn finish(mut self) -> Vec<DbResultSetItem> {
        self.flush_open();
        if self.sets.is_empty() {
            self.sets.push(DbResultSetItem {
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: 0,
            });
        }
        self.sets
    }
}

/// 消费单次 SQL Batch 请求的全部 token，按序归集每个结果集（上限 2000 行/结果集）。
///
/// 使用 `simple_query`（TDS SQL Batch）而非 `query`（`sp_executesql` RPC）：`sp_executesql`
/// 是独立子作用域，其内部的 `SET` 选项（`SET IDENTITY_INSERT ... ON` / `SET NOCOUNT`）、
/// `USE db` 与 `#temp` 临时表会在 RPC 返回时复位或销毁；按表恢复与脚本导入逐条复用同一连接
/// 会话，必须走 SQL Batch 才能保持会话级状态。
pub(crate) async fn execute_mssql_multi(
    client: &mut MssqlClient,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    use crate::sqlserver::row_to_json_vec;
    use futures_util::TryStreamExt;

    let mut stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 多语句执行失败: {e}")))?;
    let mut collector = MssqlMultiCollector::default();
    while let Some(item) = stream
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 结果集失败: {e}")))?
    {
        match item {
            QueryItem::Metadata(meta) => {
                let cols: Vec<String> = meta
                    .columns()
                    .iter()
                    .map(|c| String::from(c.name()))
                    .collect();
                collector.on_metadata(cols);
            }
            QueryItem::Row(row) => collector.on_row(row_to_json_vec(row)),
            QueryItem::RowsAffected(rows) => collector.on_rows_affected(rows),
        }
    }
    Ok(collector.finish())
}

/// 执行不返回结果集的事务控制语句（`BEGIN TRANSACTION` / `COMMIT` / `ROLLBACK`）。
///
/// 与 `execute_mssql_multi` 一样走 SQL Batch（`simple_query`），避免 RPC 子作用域对事务/会话状态的影响。
pub(crate) async fn exec_control(client: &mut MssqlClient, sql: &str) -> OxiResult<()> {
    let stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 执行 `{sql}` 失败: {e}")))?;
    stream
        .into_results()
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 执行 `{sql}` 失败: {e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn multi_collector_splits_multiple_result_sets() {
        let mut c = MssqlMultiCollector::default();
        c.on_metadata(vec!["a".into(), "".into()]);
        c.on_row(vec![json!(1), json!("x")]);
        c.on_rows_affected(1); // SELECT 的 Done 行数不计入
        c.on_metadata(vec!["total".into()]);
        c.on_row(vec![json!(42)]);
        let sets = c.finish();
        assert_eq!(sets.len(), 2);
        assert_eq!(sets[0].columns, vec!["a", "col_2"]);
        assert_eq!(sets[0].rows.len(), 1);
        assert_eq!(sets[0].affected_rows, 0);
        assert_eq!(sets[1].columns, vec!["total"]);
        assert_eq!(sets[1].rows, vec![vec![json!(42)]]);
    }

    #[test]
    fn multi_collector_keeps_write_only_batches_with_affected_rows() {
        let mut c = MssqlMultiCollector::default();
        c.on_rows_affected(3);
        c.on_rows_affected(4);
        let sets = c.finish();
        assert_eq!(sets.len(), 2);
        assert!(sets[0].columns.is_empty() && sets[1].columns.is_empty());
        assert_eq!(sets[0].affected_rows, 3);
        assert_eq!(sets[1].affected_rows, 4);

        let empty = MssqlMultiCollector::default().finish();
        assert_eq!(empty.len(), 1);
        assert_eq!(empty[0].affected_rows, 0);
    }

    #[test]
    fn multi_collector_truncates_at_preview_limit() {
        let mut c = MssqlMultiCollector::default();
        c.on_metadata(vec!["n".into()]);
        for i in 0..(MAX_PREVIEW_ROWS + 5) {
            c.on_row(vec![json!(i)]);
        }
        let sets = c.finish();
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].rows.len(), MAX_PREVIEW_ROWS);
    }
}
