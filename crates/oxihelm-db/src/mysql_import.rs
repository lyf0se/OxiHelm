//! MySQL / MariaDB `.sql` 文件两阶段导入（DDL 隐式提交与 DML 事务分离）。
//!
//! MySQL 的 `DROP/CREATE/ALTER/TRUNCATE` 等 DDL 会隐式提交当前事务，
//! 若把整份转储文件塞进单个事务，后续失败无法回滚任何数据。本模块改为：
//! 1. 第一阶段流式扫描：仅执行隐式提交语句（DDL / 事务控制等）于事务之外；
//! 2. 第二阶段流式扫描：把所有 DML 语句放进同一个事务会话执行，失败时整批回滚数据；
//! 3. `continue_on_error` 模式下 DML 使用 `SAVEPOINT` 仅回滚失败语句，并携带精确行号。

use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use oxihelm_types::{
    ConnectionSummary, DbImportSqlInput, DbImportSqlResult, DbSqlIoProgress, OxiError, OxiResult,
};

use crate::execute_sql;
use crate::sql_io::SqlStreamSplitter;

/// 语句在两个导入阶段的归属。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImportPhase {
    /// MySQL 会隐式提交事务的语句（DDL / 事务控制 / SET 等），在事务外先行执行。
    ImplicitCommit,
    /// 事务型 DML / 查询语句，放入同一事务会话执行。
    Transactional,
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
    let rest = &stmt[i..];
    rest.chars()
        .take_while(|c| c.is_ascii_alphabetic() || *c == '_')
        .collect::<String>()
        .to_ascii_lowercase()
}

/// 判断语句是否属于 MySQL 隐式提交语句（必须在事务外执行）。
pub(crate) fn classify_import_phase(stmt: &str) -> ImportPhase {
    let keyword = first_keyword(stmt);
    let implicit_commit = matches!(
        keyword.as_str(),
        "create"
            | "alter"
            | "drop"
            | "truncate"
            | "rename"
            | "grant"
            | "revoke"
            | "lock"
            | "unlock"
            | "install"
            | "uninstall"
            | "analyze"
            | "optimize"
            | "repair"
            | "flush"
            | "begin"
            | "start"
            | "commit"
            | "rollback"
            | "savepoint"
            | "release"
            | "set"
    );
    if implicit_commit {
        ImportPhase::ImplicitCommit
    } else {
        ImportPhase::Transactional
    }
}

#[derive(Default)]
struct ImportStats {
    executed_count: usize,
    failed_count: usize,
    total_affected_rows: u64,
    errors: Vec<String>,
    seq: usize,
}

#[allow(clippy::too_many_arguments)]
async fn run_one_statement(
    tx_id: Option<&str>,
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
    stmt: &str,
    continue_on_error: bool,
    seq: usize,
) -> (bool, u64, Option<String>) {
    if let Some(tx) = tx_id {
        let savepoint = format!("oxh_imp_{seq}");
        if continue_on_error {
            if let Err(e) =
                crate::multi_query::exec_in_session(tx, &format!("SAVEPOINT {savepoint}")).await
            {
                return (false, 0, Some(format!("创建保存点失败: {e}")));
            }
        }
        match crate::multi_query::exec_in_session(tx, stmt).await {
            Ok(sets) => {
                let affected: u64 = sets
                    .iter()
                    .filter(|s| s.columns.is_empty())
                    .map(|s| s.affected_rows)
                    .sum();
                if continue_on_error {
                    let _ = crate::multi_query::exec_in_session(
                        tx,
                        &format!("RELEASE SAVEPOINT {savepoint}"),
                    )
                    .await;
                }
                (true, affected, None)
            }
            Err(e) => {
                if continue_on_error {
                    let _ = crate::multi_query::exec_in_session(
                        tx,
                        &format!("ROLLBACK TO SAVEPOINT {savepoint}"),
                    )
                    .await;
                    let _ = crate::multi_query::exec_in_session(
                        tx,
                        &format!("RELEASE SAVEPOINT {savepoint}"),
                    )
                    .await;
                }
                (false, 0, Some(format!("{e}")))
            }
        }
    } else {
        match execute_sql(conn_info, secret, db_opt, stmt).await {
            Ok(res) => (true, res.affected_rows, None),
            Err(e) => (false, 0, Some(format!("{e}"))),
        }
    }
}

/// 流式读取 `.sql` 文件，仅处理指定阶段的语句。
#[allow(clippy::too_many_arguments)]
async fn run_phase<F>(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
    input: &DbImportSqlInput,
    task_id: &str,
    cancel_flag: &Arc<AtomicBool>,
    target_phase: ImportPhase,
    phase_index: u8,
    stats: &mut ImportStats,
    start: Instant,
    total_bytes: u64,
    on_progress: &mut F,
) -> OxiResult<()>
where
    F: FnMut(DbSqlIoProgress),
{
    let file_path = Path::new(input.file_path.trim());
    let file = File::open(file_path)
        .map_err(|e| OxiError::Execution(format!("打开 SQL 文件失败: {e}")))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut splitter = SqlStreamSplitter::new(true);
    let tx_id = if target_phase == ImportPhase::Transactional && phase_index == 2 {
        Some(crate::multi_query::begin_session(conn_info, secret, db_opt).await?)
    } else {
        None
    };

    let mut bytes_read = 0u64;
    let mut line_no = 0usize;
    let mut raw_buf = Vec::new();
    let mut current_line = 0usize;
    let mut current_stmt = String::new();
    let mut last_report = Instant::now();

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
                current_line = stmt_line;
                current_stmt = stmt;
                handle_statement(
                    conn_info,
                    secret,
                    db_opt,
                    input,
                    tx_id.as_deref(),
                    target_phase,
                    stats,
                    &current_stmt,
                    current_line,
                )
                .await?;
                emit_progress_if_due(
                    on_progress,
                    task_id,
                    stats,
                    bytes_read,
                    total_bytes,
                    &mut last_report,
                );
            }
        }
        if let Some((stmt_line, last_stmt)) = splitter.finish_numbered() {
            current_line = stmt_line;
            current_stmt = last_stmt;
            handle_statement(
                conn_info,
                secret,
                db_opt,
                input,
                tx_id.as_deref(),
                target_phase,
                stats,
                &current_stmt,
                current_line,
            )
            .await?;
        }
        Ok(())
    }
    .await;

    if let Some(tx) = tx_id.as_deref() {
        match &run_res {
            Ok(()) => {
                crate::multi_query::end_session(tx, true).await?;
            }
            Err(_) => {
                let _ = crate::multi_query::end_session(tx, false).await;
            }
        }
    }
    run_res?;
    let _ = start;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_statement(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
    input: &DbImportSqlInput,
    tx_id: Option<&str>,
    target_phase: ImportPhase,
    stats: &mut ImportStats,
    stmt: &str,
    line: usize,
) -> OxiResult<()> {
    if classify_import_phase(stmt) != target_phase {
        return Ok(());
    }
    stats.seq += 1;
    let (ok, affected, err) = run_one_statement(
        tx_id,
        conn_info,
        secret,
        db_opt,
        stmt,
        input.continue_on_error,
        stats.seq,
    )
    .await;
    if ok {
        stats.executed_count += 1;
        stats.total_affected_rows += affected;
        return Ok(());
    }
    stats.failed_count += 1;
    let snippet: String = stmt.chars().take(60).collect();
    let detail = format!(
        "第 {line} 行语句 #{}: {}（{snippet}...）",
        stats.executed_count + stats.failed_count,
        err.unwrap_or_default()
    );
    if !input.continue_on_error {
        return Err(OxiError::Execution(detail));
    }
    if stats.errors.len() < 20 {
        stats.errors.push(detail);
    }
    Ok(())
}

fn emit_progress_if_due<F>(
    on_progress: &mut F,
    task_id: &str,
    stats: &ImportStats,
    bytes_read: u64,
    total_bytes: u64,
    last_report: &mut Instant,
) where
    F: FnMut(DbSqlIoProgress),
{
    if last_report.elapsed().as_millis() >= 250 {
        *last_report = Instant::now();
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

/// MySQL / MariaDB 两阶段导入入口。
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
    let mut stats = ImportStats::default();
    // 阶段 1：DDL 等隐式提交语句（事务外执行）
    run_phase(
        conn_info,
        secret,
        db_opt,
        input,
        task_id,
        &cancel_flag,
        ImportPhase::ImplicitCommit,
        1,
        &mut stats,
        start,
        total_bytes,
        &mut on_progress,
    )
    .await?;
    // 阶段 2：DML 单事务执行（失败整批回滚）
    run_phase(
        conn_info,
        secret,
        db_opt,
        input,
        task_id,
        &cancel_flag,
        ImportPhase::Transactional,
        2,
        &mut stats,
        start,
        total_bytes,
        &mut on_progress,
    )
    .await?;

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

    #[test]
    fn test_mysql_dump_statements_phase_classification() {
        // 典型转储的 DDL 必须归入事务外阶段
        for stmt in [
            "DROP TABLE IF EXISTS `users`",
            "CREATE TABLE `users` (`id` INT PRIMARY KEY)",
            "-- comment\nALTER TABLE `users` ADD COLUMN `x` INT",
            "/* block */ TRUNCATE TABLE `orders`",
            "SET NAMES utf8mb4",
            "LOCK TABLES `users` WRITE",
        ] {
            assert_eq!(
                classify_import_phase(stmt),
                ImportPhase::ImplicitCommit,
                "应归为 DDL/隐式提交: {stmt}"
            );
        }
        // 数据写入与查询归入单事务阶段
        for stmt in [
            "INSERT INTO `users` VALUES (1, 'a')",
            "UPDATE `users` SET `x` = 1 WHERE `id` = 1",
            "DELETE FROM `users` WHERE `id` = 2",
            "REPLACE INTO `users` VALUES (2, 'b')",
            "SELECT 1",
        ] {
            assert_eq!(
                classify_import_phase(stmt),
                ImportPhase::Transactional,
                "应归为事务型 DML: {stmt}"
            );
        }
    }

    #[test]
    fn test_typical_dump_split_into_ddl_and_dml_phases() {
        let dump = "-- OxiHelm\nDROP TABLE IF EXISTS `users`;\nCREATE TABLE `users` (`id` INT PRIMARY KEY, `name` TEXT);\nINSERT INTO `users` (`id`, `name`) VALUES (1, 'a'), (2, 'b');\nDROP TABLE IF EXISTS `orders`;\nCREATE TABLE `orders` (`id` INT PRIMARY KEY);\nINSERT INTO `orders` (`id`) VALUES (10);\n";
        let mut splitter = SqlStreamSplitter::new(true);
        let mut ddl = 0usize;
        let mut dml = 0usize;
        for (idx, line) in dump.lines().enumerate() {
            for (_, stmt) in splitter.push_line_numbered(&format!("{line}\n"), idx + 1) {
                match classify_import_phase(&stmt) {
                    ImportPhase::ImplicitCommit => ddl += 1,
                    ImportPhase::Transactional => dml += 1,
                }
            }
        }
        if let Some((_, tail)) = splitter.finish_numbered() {
            match classify_import_phase(&tail) {
                ImportPhase::ImplicitCommit => ddl += 1,
                ImportPhase::Transactional => dml += 1,
            }
        }
        assert_eq!(ddl, 4, "2 张表各 DROP + CREATE");
        assert_eq!(dml, 2, "2 条 INSERT 进入单事务阶段");
    }
}
