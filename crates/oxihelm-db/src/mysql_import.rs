//! MySQL / MariaDB `.sql` 文件顺序导入（单连接、保持语句顺序与会话上下文）。
//!
//! MySQL 的 DDL、`LOCK/UNLOCK TABLES`、权限语句等会隐式提交当前事务，而 `SET @var`、
//! `SET FOREIGN_KEY_CHECKS`、`USE`、`SAVEPOINT`、`RELEASE SAVEPOINT`、`ROLLBACK TO SAVEPOINT`
//! 不会提交事务。本模块：
//! - 全程复用**同一条 MySQL 连接**按原始顺序执行语句，保证会话状态上下文完全保真；
//! - 按 MySQL 真实隐式提交语义管理事务边界：隐式提交语句前先 `COMMIT` 当前事务；
//!   会话型/保存点语句不打断事务；DML 在事务内执行，文件结束自动提交剩余事务；
//! - 识别 `/*! ... */` / `/*M! ... */` 可执行注释内的真实语句类型；
//! - 失败时回滚当前 DML 事务并报告行号；此前隐式提交的 DDL 变更无法回滚（MySQL 固有语义）。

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

/// MySQL 语句的会话与事务语义分类（与 MySQL 文档中「隐式提交语句」保持一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatementKind {
    /// 会隐式提交当前事务的语句（DDL / LOCK/UNLOCK / GRANT / REVOKE / SET autocommit=1 等）。
    ImplicitCommit,
    /// 显式开启事务（BEGIN / START TRANSACTION），执行前会提交既有事务。
    TxBegin,
    /// 显式结束事务（COMMIT / ROLLBACK / ROLLBACK WORK），不预提交。
    TxEnd,
    /// 保存点控制（SAVEPOINT / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT），不结束事务。
    SavepointControl,
    /// 会话型语句（USE、不触发隐式提交的 SET @var / SET NAMES 等），不改变事务状态。
    SessionNeutral,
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
                // MySQL 中 BEGIN/START TRANSACTION 会隐式提交当前事务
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
            StatementKind::SavepointControl | StatementKind::SessionNeutral => {
                // 不改变事务状态：例如 BEGIN; INSERT; SET @x=1; INSERT; ROLLBACK 中 SET 不得提交事务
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

/// MySQL 语句前缀词法 token（字符串与引号标识符不参与关键词判定）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum MysqlToken {
    Word(String),
    QuotedIdent,
    Literal(String),
    Number(String),
    Punct(char),
}

fn word_at(tokens: &[MysqlToken], idx: usize) -> Option<&str> {
    match tokens.get(idx) {
        Some(MysqlToken::Word(word)) => Some(word.as_str()),
        _ => None,
    }
}

/// 词法化语句前缀：跳过普通注释与空白，但**穿透**可执行注释 `/*! ` / `/*M! ` 标记；
/// 单引号字符串与引号标识符只产出占位 token，绝不会被误当作关键词或 DDL 名称。
fn tokenize_statement_prefix(stmt: &str, max_tokens: usize) -> Vec<MysqlToken> {
    let bytes = stmt.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();
    while i < len && tokens.len() < max_tokens {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'#' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let executable = match (bytes.get(i + 2), bytes.get(i + 3)) {
                (Some(b'!'), _) => Some(3usize),
                (Some(b'M' | b'm'), Some(b'!')) => Some(4usize),
                _ => None,
            };
            if let Some(marker_len) = executable {
                i += marker_len;
                while i < len && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                continue;
            }
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if b == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            continue;
        }
        if b == b'\'' {
            i += 1;
            let start = i;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            let raw = String::from_utf8_lossy(&bytes[start..i.min(len)]).into_owned();
            i = (i + 1).min(len);
            tokens.push(MysqlToken::Literal(raw));
            continue;
        }
        if b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < len {
                if bytes[i] == quote {
                    if i + 1 < len && bytes[i + 1] == quote {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            i = (i + 1).min(len);
            tokens.push(MysqlToken::QuotedIdent);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            tokens.push(MysqlToken::Word(stmt[start..i].to_ascii_lowercase()));
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            tokens.push(MysqlToken::Number(stmt[start..i].to_string()));
            continue;
        }
        tokens.push(MysqlToken::Punct(b as char));
        i += 1;
    }
    tokens
}

/// 判定 SET 语句是否触发 MySQL 隐式提交：仅 `SET PASSWORD` 与 `SET autocommit=1/ON/TRUE`。
/// 只检查语法 token（跳过字符串/引号标识符），`SET @x='password'`、`SET @sql='SET ...'` 不会误判。
fn classify_set_statement(tokens: &[MysqlToken]) -> StatementKind {
    if word_at(tokens, 1) == Some("password") {
        return StatementKind::ImplicitCommit;
    }
    for idx in 1..tokens.len() {
        if word_at(tokens, idx) != Some("autocommit") {
            continue;
        }
        // `SET @autocommit = ...` 是用户变量赋值（单个 @），不修改系统 autocommit
        let prev = idx.checked_sub(1).and_then(|i| tokens.get(i));
        let prev2 = idx.checked_sub(2).and_then(|i| tokens.get(i));
        if matches!(prev, Some(MysqlToken::Punct('@')))
            && !matches!(prev2, Some(MysqlToken::Punct('@')))
        {
            continue;
        }
        let mut value_idx = idx + 1;
        if matches!(tokens.get(value_idx), Some(MysqlToken::Punct('='))) {
            value_idx += 1;
        }
        let truthy = match tokens.get(value_idx) {
            Some(MysqlToken::Number(n)) => n == "1",
            Some(MysqlToken::Word(w)) => matches!(w.as_str(), "1" | "on" | "true"),
            Some(MysqlToken::Literal(s)) => {
                matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "on" | "true")
            }
            _ => false,
        };
        return if truthy {
            StatementKind::ImplicitCommit
        } else {
            StatementKind::SessionNeutral
        };
    }
    StatementKind::SessionNeutral
}

/// 判断语句语义分类（按语法 token 位置判定，保持原始顺序执行的依据）。
pub(crate) fn classify_statement_kind(stmt: &str) -> StatementKind {
    let tokens = tokenize_statement_prefix(stmt, 64);
    let Some(first) = word_at(&tokens, 0) else {
        return StatementKind::Transactional;
    };
    match first {
        "begin" => StatementKind::TxBegin,
        "start" => {
            if word_at(&tokens, 1) == Some("transaction") {
                StatementKind::TxBegin
            } else {
                StatementKind::ImplicitCommit
            }
        }
        "commit" => StatementKind::TxEnd,
        "rollback" => {
            // ROLLBACK TO [SAVEPOINT] 仅回退到保存点，不结束事务
            let mut idx = 1;
            if word_at(&tokens, idx) == Some("work") {
                idx += 1;
            }
            if word_at(&tokens, idx) == Some("to") {
                StatementKind::SavepointControl
            } else {
                StatementKind::TxEnd
            }
        }
        "savepoint" | "release" => StatementKind::SavepointControl,
        "create" | "drop" => {
            // 仅当 TEMPORARY/TEMP 紧跟 CREATE/DROP 且随后是 TABLE 关键字时才是不隐式提交的临时表；
            // `CREATE TABLE temporary ...` 等对象/列名不会被误判。
            let is_temp_table = matches!(word_at(&tokens, 1), Some("temporary" | "temp"))
                && word_at(&tokens, 2) == Some("table");
            if is_temp_table {
                StatementKind::SessionNeutral
            } else {
                StatementKind::ImplicitCommit
            }
        }
        "alter" | "truncate" | "rename" | "grant" | "revoke" | "lock" | "unlock" | "install"
        | "uninstall" | "analyze" | "optimize" | "repair" | "flush" | "check" | "cache"
        | "reset" => StatementKind::ImplicitCommit,
        "set" => classify_set_statement(&tokens),
        "use" => StatementKind::SessionNeutral,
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
