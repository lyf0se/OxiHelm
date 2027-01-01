//! SQL 脚本导入的事务与保存点方言辅助（独立小模块，避免撑大 `sql_io.rs`）。
//!
//! PostgreSQL / MySQL / MariaDB / SQLite 使用标准 `SAVEPOINT` / `RELEASE SAVEPOINT` /
//! `ROLLBACK TO SAVEPOINT`；SQL Server 使用 `SAVE TRANSACTION` / `ROLLBACK TRANSACTION`
//! （无独立释放语句，提交或回滚事务时自动释放）。

use oxihelm_types::ConnectionKind;

/// 导入执行统计（供 `sql_io` 流式导入汇总）。
#[derive(Default)]
pub(crate) struct ImportStats {
    pub(crate) executed_count: usize,
    pub(crate) failed_count: usize,
    pub(crate) total_affected_rows: u64,
    pub(crate) errors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SavepointAction {
    Create,
    Release,
    Rollback,
}

/// 当前引擎是否支持单事务会话内导入（失败自动回滚）。
pub(crate) fn supports_transactional_import(kind: ConnectionKind) -> bool {
    matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Sqlserver
            | ConnectionKind::Oracle
    )
}

/// 生成保存点语句；SQL Server 与 Oracle 没有 `RELEASE SAVEPOINT` 等价语句时返回 `None`。
pub(crate) fn savepoint_sql(
    kind: ConnectionKind,
    name: &str,
    action: SavepointAction,
) -> Option<String> {
    let mssql = kind == ConnectionKind::Sqlserver;
    let oracle = kind == ConnectionKind::Oracle;
    match action {
        SavepointAction::Create => Some(if mssql {
            format!("SAVE TRANSACTION {name}")
        } else {
            format!("SAVEPOINT {name}")
        }),
        SavepointAction::Release => {
            (!mssql && !oracle).then(|| format!("RELEASE SAVEPOINT {name}"))
        }
        SavepointAction::Rollback => Some(if mssql {
            format!("ROLLBACK TRANSACTION {name}")
        } else {
            format!("ROLLBACK TO SAVEPOINT {name}")
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn savepoint_sql_matches_dialect_syntax() {
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Postgres,
                "oxh_imp_1",
                SavepointAction::Create
            )
            .as_deref(),
            Some("SAVEPOINT oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Postgres,
                "oxh_imp_1",
                SavepointAction::Rollback
            )
            .as_deref(),
            Some("ROLLBACK TO SAVEPOINT oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Postgres,
                "oxh_imp_1",
                SavepointAction::Release
            )
            .as_deref(),
            Some("RELEASE SAVEPOINT oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Sqlserver,
                "oxh_imp_1",
                SavepointAction::Create
            )
            .as_deref(),
            Some("SAVE TRANSACTION oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Sqlserver,
                "oxh_imp_1",
                SavepointAction::Rollback
            )
            .as_deref(),
            Some("ROLLBACK TRANSACTION oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Sqlserver,
                "oxh_imp_1",
                SavepointAction::Release
            ),
            None
        );
    }

    #[test]
    fn transactional_import_matrix() {
        for kind in [
            ConnectionKind::Mysql,
            ConnectionKind::Mariadb,
            ConnectionKind::Postgres,
            ConnectionKind::Sqlite,
            ConnectionKind::Sqlserver,
            ConnectionKind::Oracle,
        ] {
            assert!(supports_transactional_import(kind), "{kind:?}");
        }
        for kind in [
            ConnectionKind::Clickhouse,
            ConnectionKind::Redis,
            ConnectionKind::Mongodb,
        ] {
            assert!(!supports_transactional_import(kind), "{kind:?}");
        }
        assert_eq!(
            savepoint_sql(ConnectionKind::Oracle, "oxh_imp_1", SavepointAction::Create).as_deref(),
            Some("SAVEPOINT oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Oracle,
                "oxh_imp_1",
                SavepointAction::Rollback
            )
            .as_deref(),
            Some("ROLLBACK TO SAVEPOINT oxh_imp_1")
        );
        assert_eq!(
            savepoint_sql(
                ConnectionKind::Oracle,
                "oxh_imp_1",
                SavepointAction::Release
            ),
            None
        );
    }
}
