//! MySQL / MariaDB `.sql` 文件顺序导入（单连接、保持语句顺序与会话上下文）。
//!
//! MySQL 的 `DROP/CREATE/ALTER/TRUNCATE/SET/LOCK/USE` 等语句会隐式提交当前事务，
//! 不能用“先把所有 DDL 跑完再跑所有 DML”的两阶段方案替代文件语义。本模块：
//! - 全程复用**同一条 MySQL 连接**按原始顺序执行语句，保证 `SET FOREIGN_KEY_CHECKS`、
//!   `LOCK/UNLOCK TABLES`、`USE` 等会话状态上下文完全保真；
//! - 显式管理事务边界：遇到隐式提交语句前先 `COMMIT` 当前 DML 事务，语句本身在事务外
//!   按原顺序执行；后续 DML 再开启新事务；文件结束自动提交剩余事务；
//! - 失败且 `continue_on_error=false` 时回滚当前 DML 事务并报告精确行号；若此前已有
//!   隐式提交语句执行，在错误信息中明确提示这部分变更无法回滚（MySQL 固有语义）。

use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use mysql_async::prelude::Queryable;
use oxihelm_types::{
    ConnectionSummary, DbImportSqlInput, DbImportSqlResult, DbSqlIoProgress, OxiError, OxiResult,
};

use crate::sql_io::SqlStreamSplitter;

/// MySQL 语句的会话与事务语义分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatementKind {
    /// DDL / SET / LOCK / USE / 保存点等会隐式提交当前事务并依赖会话上下文的语句。
    ImplicitCommit,
    /// 显式开启事务（BEGIN / START TRANSACTION）。
    TxBegin,
    /// 显式结束事务（COMMIT / ROLLBACK）。
    TxEnd,
    /// 事务型 DML / 只读查询。
    Transactional,
}

/// 事务控制动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TxAction {
    Begin,
    Commit,
}

/// 单条语句的执行计划（由 [`MysqlImportPlanner`] 按原始顺序计算）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PlannedStep {
    /// 执行该语句前需发送的事务控制指令。
    pub tx_before: Option<TxAction>,
    /// 该语句是否运行在我们为 DML 管理的显式事务内（用于 SAVEPOINT 与失败回滚判断）。
    pub in_transaction: bool,
}

/// 按原始顺序规划事务边界的状态机（可离线单测执行语义）。
#[derive(Debug, Default)]
pub(crate) struct MysqlImportPlanner {
    tx_active: bool,
}

impl MysqlImportPlanner {
    pub(crate) fn is_tx_active(&self) -> bool {
        self.tx_active
    }

    /// 为下一条语句计算事务动作，并推进内部事务状态（不重排任何语句）。
    pub(crate) fn plan(&mut self, stmt: &str) -> PlannedStep {
        match classify_statement_kind(stmt) {
            StatementKind::ImplicitCommit => {
                let tx_before = if self.tx_active {
                    self.tx_active = false;
                    Some(TxAction::Commit)
                } else {
                    None
                };
                PlannedStep {
                    tx_before,
                    in_transaction: false,
                }
            }
            StatementKind::TxBegin => {
                // 语句自身会开启事务；若我们持有活跃事务则先提交（等价于 MySQL 隐式提交）
                let tx_before = if self.tx_active {
                    Some(TxAction::Commit)
                } else {
                    None
                };
                self.tx_active = true;
                PlannedStep {
                    tx_before,
                    in_transaction: false,
                }
            }
            StatementKind::TxEnd => {
                // 不预提交：让脚本自身的 COMMIT/ROLLBACK 在既有事务上执行
                self.tx_active = false;
                PlannedStep {
                    tx_before: None,
                    in_transaction: false,
                }
            }
            StatementKind::Transactional => {
                if self.tx_active {
                    PlannedStep {
                        tx_before: None,
                        in_transaction: true,
                    }
                } else {
                    self.tx_active = true;
                    PlannedStep {
                        tx_before: Some(TxAction::Begin),
                        in_transaction: true,
                    }
                }
            }
        }
    }

    /// 文件结束时是否需要提交剩余事务。
    pub(crate) fn finish_action(&mut self) -> Option<TxAction> {
        if self.tx_active {
            self.tx_active = false;
            Some(TxAction::Commit)
        } else {
            None
        }
    }
}

/// 去掉开头空白与注释后提取首个关键词。
fn first_keyword(stmt: &str) -> String {
    let bytes = stmt.as_bytes();
    let mut i = 0usize;
    loop {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        break;
    }
    let rest = &stmt[i.min(stmt.len())..];
    rest.chars()
        .take_while(|c| c.is_ascii_alphabetic() || *c == '_')
        .collect::<String>()
        .to_ascii_lowercase()
}

/// 判断语句语义分类（保持原始顺序执行的依据）。
pub(crate) fn classify_statement_kind(stmt: &str) -> StatementKind {
    let keyword = first_keyword(stmt);
    match keyword.as_str() {
        "begin" | "start" => StatementKind::TxBegin,
        "commit" | "rollback" => StatementKind::TxEnd,
        "create" | "alter" | "drop" | "truncate" | "rename" | "grant" | "revoke" | "lock"
        | "unlock" | "install" | "uninstall" | "analyze" | "optimize" | "repair" | "flush"
        | "set" | "use" | "savepoint" | "release" => StatementKind::ImplicitCommit,
        _ => StatementKind::Transactional,
    }
}

#[derive(Default)]
struct ImportStats {
    executed_count: usize,
    failed_count: usize,
    total_affected_rows: u64,
    errors: Vec<String>,
    implicit_committed: usize,
    seq: usize,
}

async fn exec_tx_control(conn: &mut mysql_async::Conn, action: TxAction) -> OxiResult<()> {
    let sql = match action {
        TxAction::Begin => "START TRANSACTION",
        TxAction::Commit => "COMMIT",
    };
    conn.query_drop(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 事务控制 `{sql}` 失败: {e}")))
}

/// 在同一连接上执行单条 MySQL 语句，返回影响行数（结果集直接丢弃不累积）。
async fn execute_mysql_statement(conn: &mut mysql_async::Conn, stmt: &str) -> OxiResult<u64> {
    let result = conn
        .query_iter(stmt)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 执行失败: {e}")))?;
    let affected = result.affected_rows();
    let _ = result.drop_result().await;
    Ok(affected)
}

#[allow(clippy::too_many_arguments)]
async fn run_statement_on_conn(
    conn: &mut mysql_async::Conn,
    planner: &mut MysqlImportPlanner,
    input: &DbImportSqlInput,
    stats: &mut ImportStats,
    stmt: &str,
    line: usize,
) -> OxiResult<()> {
    let step = planner.plan(stmt);
    if let Some(action) = step.tx_before {
        exec_tx_control(conn, action).await?;
    }
    stats.seq += 1;
    let savepoint = format!("oxh_imp_{}", stats.seq);
    let use_savepoint = input.continue_on_error && step.in_transaction;
    if use_savepoint {
        conn.query_drop(format!("SAVEPOINT {savepoint}"))
            .await
            .map_err(|e| OxiError::Execution(format!("创建保存点失败: {e}")))?;
    }
    let exec_res = execute_mysql_statement(conn, stmt).await;
    match exec_res {
        Ok(affected) => {
            if use_savepoint {
                let _ = conn
                    .query_drop(format!("RELEASE SAVEPOINT {savepoint}"))
                    .await;
            }
            if classify_statement_kind(stmt) == StatementKind::ImplicitCommit {
                stats.implicit_committed += 1;
            }
            stats.executed_count += 1;
            stats.total_affected_rows += affected;
            Ok(())
        }
        Err(err) => {
            if use_savepoint {
                let _ = conn
                    .query_drop(format!("ROLLBACK TO SAVEPOINT {savepoint}"))
                    .await;
                let _ = conn
                    .query_drop(format!("RELEASE SAVEPOINT {savepoint}"))
                    .await;
            }
            stats.failed_count += 1;
            let snippet: String = stmt.chars().take(60).collect();
            let mut detail = format!(
                "第 {line} 行语句 #{}: {err}（{snippet}...）",
                stats.executed_count + stats.failed_count
            );
            if !input.continue_on_error {
                if stats.implicit_committed > 0 {
                    detail.push_str(
                        "（注意：此前已执行的 MySQL DDL/SET/LOCK 等隐式提交语句无法回滚）",
                    );
                }
                return Err(OxiError::Execution(detail));
            }
            if stats.errors.len() < 20 {
                stats.errors.push(detail);
            }
            Ok(())
        }
    }
}

/// MySQL / MariaDB 顺序导入入口：单连接保序执行 + 事务边界管理 + 行号定位。
pub(crate) async fn import_mysql_sql_file<F>(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &DbImportSqlInput,
    task_id: &str,
    cancel_flag: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<DbImportSqlResult>
where
    F: FnMut(DbSqlIoProgress),
{
    let file_path = Path::new(input.file_path.trim());
    if !file_path.is_file() {
        return Err(OxiError::Validation(format!(
            "SQL 文件不存在：{}",
            file_path.display()
        )));
    }
    let total_bytes = fs::metadata(file_path).map(|m| m.len()).unwrap_or(0);
    let file = File::open(file_path)
        .map_err(|e| OxiError::Execution(format!("打开 SQL 文件失败: {e}")))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let db_opt = input
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    let start = Instant::now();
    let mut conn = crate::mysql::open_conn(conn_info, secret, db_opt).await?;
    let mut splitter = SqlStreamSplitter::new(true);
    let mut planner = MysqlImportPlanner::default();
    let mut stats = ImportStats::default();
    let mut bytes_read = 0u64;
    let mut line_no = 0usize;
    let mut last_report = Instant::now();
    let mut raw_buf = Vec::new();

    let run_res: OxiResult<()> = async {
        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err(OxiError::Execution(format!(
                    "已取消 SQL 导入（已执行 {} 条）",
                    stats.executed_count
                )));
            }
            raw_buf.clear();
            let n = reader
                .read_until(b'\n', &mut raw_buf)
                .map_err(|e| OxiError::Execution(format!("读取 SQL 文件失败: {e}")))?;
            if n == 0 {
                break;
            }
            bytes_read += n as u64;
            line_no += 1;
            let line = String::from_utf8_lossy(&raw_buf);
            for (stmt_line, stmt) in splitter.push_line_numbered(&line, line_no) {
                run_statement_on_conn(&mut conn, &mut planner, input, &mut stats, &stmt, stmt_line)
                    .await?;
                if last_report.elapsed().as_millis() >= 250 {
                    last_report = Instant::now();
                    on_progress(DbSqlIoProgress {
                        task_id: task_id.to_string(),
                        phase: "import".to_string(),
                        current: bytes_read,
                        total: total_bytes.max(1),
                        current_item: format!("已执行 {} 条", stats.executed_count),
                        message: format!(
                            "正在导入 SQL（已执行 {} 条，失败 {} 条）...",
                            stats.executed_count, stats.failed_count
                        ),
                    });
                }
            }
        }
        if let Some((stmt_line, last_stmt)) = splitter.finish_numbered() {
            run_statement_on_conn(
                &mut conn,
                &mut planner,
                input,
                &mut stats,
                &last_stmt,
                stmt_line,
            )
            .await?;
        }
        if let Some(action) = planner.finish_action() {
            exec_tx_control(&mut conn, action).await?;
        }
        Ok(())
    }
    .await;

    match run_res {
        Ok(()) => {
            let _ = conn.disconnect().await;
        }
        Err(err) => {
            // 仅回滚仍未提交的 DML 事务；此前隐式提交的 DDL 变更无法回滚（MySQL 固有语义）
            if planner.is_tx_active() {
                let _ = conn.query_drop("ROLLBACK").await;
            }
            let _ = conn.disconnect().await;
            return Err(err);
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    on_progress(DbSqlIoProgress {
        task_id: task_id.to_string(),
        phase: "import".to_string(),
        current: total_bytes.max(1),
        total: total_bytes.max(1),
        current_item: format!("完成 {} 条", stats.executed_count),
        message: format!(
            "导入完成：成功 {} 条，失败 {} 条",
            stats.executed_count, stats.failed_count
        ),
    });
    Ok(DbImportSqlResult {
        executed_count: stats.executed_count,
        failed_count: stats.failed_count,
        total_affected_rows: stats.total_affected_rows,
        elapsed_ms,
        errors: stats.errors,
        message: format!(
            "SQL 导入完成：执行成功 {} 条，失败 {} 条，累计影响 {} 行（{elapsed_ms} ms）",
            stats.executed_count, stats.failed_count, stats.total_affected_rows
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Eq)]
    enum TraceEvent {
        Tx(TxAction),
        Exec(String, bool),
    }

    fn simulate(statements: &[&str]) -> Vec<TraceEvent> {
        let mut planner = MysqlImportPlanner::default();
        let mut trace = Vec::new();
        for stmt in statements {
            let step = planner.plan(stmt);
            if let Some(action) = step.tx_before {
                trace.push(TraceEvent::Tx(action));
            }
            trace.push(TraceEvent::Exec(stmt.to_string(), step.in_transaction));
        }
        if let Some(action) = planner.finish_action() {
            trace.push(TraceEvent::Tx(action));
        }
        trace
    }

    #[test]
    fn test_statement_kind_classification() {
        for stmt in [
            "DROP TABLE IF EXISTS `users`",
            "CREATE TABLE `users` (`id` INT PRIMARY KEY)",
            "-- comment\nALTER TABLE `users` ADD COLUMN `x` INT",
            "/* block */ TRUNCATE TABLE `orders`",
            "SET FOREIGN_KEY_CHECKS=0",
            "SET FOREIGN_KEY_CHECKS=1",
            "LOCK TABLES `users` WRITE",
            "UNLOCK TABLES",
            "USE `shop`",
        ] {
            assert_eq!(
                classify_statement_kind(stmt),
                StatementKind::ImplicitCommit,
                "{stmt}"
            );
        }
        assert_eq!(
            classify_statement_kind("START TRANSACTION"),
            StatementKind::TxBegin
        );
        assert_eq!(classify_statement_kind("BEGIN"), StatementKind::TxBegin);
        assert_eq!(classify_statement_kind("COMMIT"), StatementKind::TxEnd);
        assert_eq!(classify_statement_kind("ROLLBACK"), StatementKind::TxEnd);
        for stmt in [
            "INSERT INTO `users` VALUES (1, 'a')",
            "UPDATE `users` SET `x` = 1 WHERE `id` = 1",
            "DELETE FROM `users` WHERE `id` = 2",
            "REPLACE INTO `users` VALUES (2, 'b')",
            "SELECT 1",
        ] {
            assert_eq!(
                classify_statement_kind(stmt),
                StatementKind::Transactional,
                "{stmt}"
            );
        }
    }

    #[test]
    fn test_planner_preserves_order_and_session_context_set_lock_use() {
        let statements = [
            "SET FOREIGN_KEY_CHECKS=0",
            "INSERT INTO t VALUES (1)",
            "INSERT INTO t VALUES (2)",
            "SET FOREIGN_KEY_CHECKS=1",
            "LOCK TABLES t WRITE",
            "INSERT INTO t VALUES (3)",
            "UNLOCK TABLES",
            "USE shop2",
            "CREATE TABLE x (id INT)",
            "INSERT INTO x VALUES (9)",
        ];
        let trace = simulate(&statements);
        // 语句执行顺序必须与脚本原始顺序 100% 一致（不重排 DDL/DML）
        let executed: Vec<&str> = trace
            .iter()
            .filter_map(|e| match e {
                TraceEvent::Exec(stmt, _) => Some(stmt.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(executed, statements);
        assert_eq!(
            trace,
            vec![
                TraceEvent::Exec("SET FOREIGN_KEY_CHECKS=0".into(), false),
                TraceEvent::Tx(TxAction::Begin),
                TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
                TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
                TraceEvent::Tx(TxAction::Commit),
                TraceEvent::Exec("SET FOREIGN_KEY_CHECKS=1".into(), false),
                TraceEvent::Exec("LOCK TABLES t WRITE".into(), false),
                TraceEvent::Tx(TxAction::Begin),
                TraceEvent::Exec("INSERT INTO t VALUES (3)".into(), true),
                TraceEvent::Tx(TxAction::Commit),
                TraceEvent::Exec("UNLOCK TABLES".into(), false),
                TraceEvent::Exec("USE shop2".into(), false),
                TraceEvent::Exec("CREATE TABLE x (id INT)".into(), false),
                TraceEvent::Tx(TxAction::Begin),
                TraceEvent::Exec("INSERT INTO x VALUES (9)".into(), true),
                TraceEvent::Tx(TxAction::Commit),
            ]
        );
    }

    #[test]
    fn test_planner_typical_dump_commits_before_each_ddl_and_at_end() {
        let statements = [
            "DROP TABLE IF EXISTS `a`",
            "CREATE TABLE `a` (`id` INT)",
            "INSERT INTO `a` VALUES (1)",
            "DROP TABLE IF EXISTS `b`",
            "CREATE TABLE `b` (`id` INT)",
            "INSERT INTO `b` VALUES (2)",
        ];
        let trace = simulate(&statements);
        let executed: Vec<&str> = trace
            .iter()
            .filter_map(|e| match e {
                TraceEvent::Exec(s, _) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(executed, statements);
        let tx_events: Vec<TxAction> = trace
            .iter()
            .filter_map(|e| match e {
                TraceEvent::Tx(a) => Some(*a),
                _ => None,
            })
            .collect();
        // INSERT a 开启事务；遇到下一张表 DDL 前提交；INSERT b 开启事务；文件结束提交
        assert_eq!(
            tx_events,
            vec![
                TxAction::Begin,
                TxAction::Commit,
                TxAction::Begin,
                TxAction::Commit
            ]
        );
    }

    #[test]
    fn test_planner_respects_explicit_transaction_control_and_ddl_only_files() {
        // 纯 DDL / 会话脚本：不额外开启或提交事务
        let ddl_only = simulate(&["USE shop", "CREATE TABLE t (id INT)", "SET NAMES utf8mb4"]);
        assert!(ddl_only
            .iter()
            .all(|e| matches!(e, TraceEvent::Exec(_, false))));

        // 脚本自带 BEGIN/COMMIT：不重排且不重复 COMMIT
        let explicit = simulate(&["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]);
        assert_eq!(
            explicit,
            vec![
                TraceEvent::Exec("BEGIN".into(), false),
                TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
                TraceEvent::Exec("COMMIT".into(), false),
            ]
        );
    }
}
