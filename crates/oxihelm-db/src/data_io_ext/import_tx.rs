//! 数据导入批内 SAVEPOINT 执行器（迭代 C P1-5）。
//!
//! 开启 `continue_on_error` 时，对支持交互式事务会话的引擎（MySQL/MariaDB、PostgreSQL、SQLite）
//! 复用单个事务会话：每行 `SAVEPOINT` → 执行 → `RELEASE` / `ROLLBACK TO + RELEASE`，
//! 替代旧版「每行独立事务」；整批仅一次事务提交，坏行只回滚自身保存点，其余有效行继续写入。
//! 不支持会话事务的引擎（ClickHouse / SQL Server）由调用方回退逐行事务。

use std::sync::atomic::{AtomicBool, Ordering};

use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError, OxiResult};

/// 单行写入结果。
#[derive(Debug)]
pub(crate) enum SavepointRowOutcome {
    /// 执行成功，附带受影响行数。
    Ok(u64),
    /// 单行失败（已回滚该行保存点），附带错误文本。
    Failed(String),
}

/// 该引擎是否支持批内 SAVEPOINT 会话（与 `multi_query::begin_session` 支持列表保持单一真相）。
pub(crate) fn supports_savepoint_batch(kind: ConnectionKind) -> bool {
    matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Oracle
    )
}

/// 按方言生成保存点语句（Oracle / SQL Server 无独立 RELEASE，返回 `None`）。
fn batch_savepoint_sql(
    kind: ConnectionKind,
    name: &str,
    action: crate::sql_import_tx::SavepointAction,
) -> Option<String> {
    crate::sql_import_tx::savepoint_sql(kind, name, action)
}

/// 在单个事务会话内按顺序执行每行 SQL：单行出错仅回滚该行保存点并继续，全部结束后统一提交；
/// 收到取消信号或会话级致命错误时整体回滚并返回错误。
pub(crate) async fn execute_rows_with_savepoints(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    row_sqls: &[(u64, String)],
    cancel_flag: &AtomicBool,
) -> OxiResult<Vec<SavepointRowOutcome>> {
    let tx_id = crate::multi_query::begin_session(conn_info, secret, database).await?;
    let mut outcomes = Vec::with_capacity(row_sqls.len());
    let mut fatal: Option<OxiError> = None;
    for (idx, (_line_no, sql)) in row_sqls.iter().enumerate() {
        if cancel_flag.load(Ordering::SeqCst) {
            fatal = Some(OxiError::Execution("已取消数据导入".into()));
            break;
        }
        let savepoint = format!("oxh_imp_row_{idx}");
        let create_sql = batch_savepoint_sql(
            conn_info.kind,
            &savepoint,
            crate::sql_import_tx::SavepointAction::Create,
        )
        .unwrap_or_else(|| format!("SAVEPOINT {savepoint}"));
        if let Err(e) = crate::multi_query::exec_in_session(&tx_id, &create_sql).await {
            fatal = Some(OxiError::Execution(format!("创建行级保存点失败: {e}")));
            break;
        }
        match crate::multi_query::exec_in_session(&tx_id, sql).await {
            Ok(sets) => {
                let affected: u64 = sets
                    .iter()
                    .filter(|s| s.columns.is_empty())
                    .map(|s| s.affected_rows)
                    .sum();
                if let Some(release_sql) = batch_savepoint_sql(
                    conn_info.kind,
                    &savepoint,
                    crate::sql_import_tx::SavepointAction::Release,
                ) {
                    if let Err(e) = crate::multi_query::exec_in_session(&tx_id, &release_sql).await
                    {
                        fatal = Some(OxiError::Execution(format!("释放行级保存点失败: {e}")));
                        break;
                    }
                }
                outcomes.push(SavepointRowOutcome::Ok(affected));
            }
            Err(e) => {
                // 单行失败：回滚到该行保存点并（方言支持时）释放，随后继续处理后续行
                if let Some(rollback_sql) = batch_savepoint_sql(
                    conn_info.kind,
                    &savepoint,
                    crate::sql_import_tx::SavepointAction::Rollback,
                ) {
                    let _ = crate::multi_query::exec_in_session(&tx_id, &rollback_sql).await;
                }
                if let Some(release_sql) = batch_savepoint_sql(
                    conn_info.kind,
                    &savepoint,
                    crate::sql_import_tx::SavepointAction::Release,
                ) {
                    let _ = crate::multi_query::exec_in_session(&tx_id, &release_sql).await;
                }
                outcomes.push(SavepointRowOutcome::Failed(format!("{e}")));
            }
        }
    }
    match fatal {
        Some(err) => {
            let _ = crate::multi_query::end_session(&tx_id, false).await;
            Err(err)
        }
        None => {
            crate::multi_query::end_session(&tx_id, true).await?;
            Ok(outcomes)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn savepoint_batch_support_matrix_matches_session_capable_engines() {
        for kind in [
            ConnectionKind::Mysql,
            ConnectionKind::Mariadb,
            ConnectionKind::Postgres,
            ConnectionKind::Sqlite,
            ConnectionKind::Oracle,
        ] {
            assert!(
                supports_savepoint_batch(kind),
                "{kind:?} 应支持批内 SAVEPOINT"
            );
        }
        for kind in [
            ConnectionKind::Clickhouse,
            ConnectionKind::Sqlserver,
            ConnectionKind::Redis,
            ConnectionKind::Mongodb,
        ] {
            assert!(!supports_savepoint_batch(kind), "{kind:?} 不应误判为支持");
        }
    }
}
