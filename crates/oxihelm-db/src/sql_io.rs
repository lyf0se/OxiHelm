//! 流式 SQL 文件切分导入引擎（常数内存占用）。
//!
//! 工程亮点：
//! - 纯 Rust 有限状态机流式切分 SQL：精准识别单/双/反引号、转义字符、`--`/`#`/`/* */` 注释、
//!   MySQL `DELIMITER` 切换与 PostgreSQL `$tag$...$tag$` 美元引号；
//! - 导入在单事务会话内执行（MySQL/PG/SQLite），失败自动回滚；`continue_on_error` 时使用
//!   `SAVEPOINT` 仅回滚出错语句，并报告精确行号；
//! - 转储导出已抽取到独立模块 [`crate::sql_dump`]（驱动层原始字节 / HEX 字面量 / 方言分页），
//!   此处仅重新导出 `dump_sql_file` 保持既有调用路径。

use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbImportSqlInput, DbImportSqlResult, DbSqlIoProgress,
    OxiError, OxiResult,
};

pub use crate::sql_dump::dump_sql_file;

use crate::execute_sql;
/// 导入执行统计。
#[derive(Default)]
struct ImportStats {
    executed_count: usize,
    failed_count: usize,
    total_affected_rows: u64,
    errors: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
enum SplitState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Backtick,
    LineComment,
    BlockComment,
    DollarQuote(String),
}
/// 常数内存流式 SQL 语句切分器（兼容 MySQL `DELIMITER` 与 PostgreSQL `$$`）。
pub struct SqlStreamSplitter {
    delimiter: String,
    state: SplitState,
    buf: String,
    at_line_start: bool,
    stripped_bom: bool,
    mysql_backslash_escape: bool,
    stmt_start_line: usize,
}

impl SqlStreamSplitter {
    /// 创建切分器；`mysql_backslash_escape` 在 MySQL/MariaDB 模式下启用 `\'` 识别。
    pub fn new(mysql_backslash_escape: bool) -> Self {
        Self {
            delimiter: ";".to_string(),
            state: SplitState::Normal,
            buf: String::new(),
            at_line_start: true,
            stripped_bom: false,
            mysql_backslash_escape,
            stmt_start_line: 1,
        }
    }
    /// 推入一行文本，返回本行内完整闭合的 SQL 语句列表。
    pub fn push_line(&mut self, raw_line: &str) -> Vec<String> {
        self.push_line_numbered(raw_line, 0)
            .into_iter()
            .map(|(_, stmt)| stmt)
            .collect()
    }
    /// 推入一行文本并返回 `(起始行号, 语句)` 列表（起始行号用于导入失败精确定位）。
    pub fn push_line_numbered(&mut self, raw_line: &str, line_no: usize) -> Vec<(usize, String)> {
        let mut line = raw_line;
        if !self.stripped_bom {
            self.stripped_bom = true;
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
        }
        if line_no > 0 && self.buf.trim().is_empty() {
            self.stmt_start_line = line_no;
        }

        // 在 Normal 且缓冲为空（或仅空白）时识别 MySQL `DELIMITER <token>` 指令
        if self.state == SplitState::Normal && self.buf.trim().is_empty() {
            let trimmed = line.trim();
            if trimmed
                .as_bytes()
                .get(..10)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"delimiter "))
            {
                let next_delim = trimmed[10..].trim();
                if !next_delim.is_empty() && next_delim.len() <= 16 {
                    self.delimiter = next_delim.to_string();
                    self.buf.clear();
                    return Vec::new();
                }
            }
        }

        let mut out = Vec::new();
        let bytes = line.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;

        while i < len {
            let rest = &line[i..];
            match self.state.clone() {
                SplitState::Normal => {
                    // 命中当前自定义或默认语句分隔符
                    if rest.starts_with(&self.delimiter) {
                        let stmt = self.buf.trim().to_string();
                        self.buf.clear();
                        if !stmt.is_empty() {
                            let start_line = self.stmt_start_line;
                            out.push((start_line, stmt));
                        }
                        if line_no > 0 {
                            self.stmt_start_line = line_no;
                        }
                        i += self.delimiter.len();
                        self.at_line_start = false;
                        continue;
                    }

                    // 识别 `-- ` / `--\t` / 行尾 `--` 与 `#` 行注释
                    if rest.starts_with("--")
                        && (rest.len() == 2
                            || matches!(rest.as_bytes().get(2), Some(b' ' | b'\t' | b'\r' | b'\n')))
                    {
                        self.state = SplitState::LineComment;
                        break;
                    }
                    if bytes[i] == b'#' && self.mysql_backslash_escape {
                        self.state = SplitState::LineComment;
                        break;
                    }
                    // 识别块注释（保留 MySQL 条件注释 `/*!...*/` 原样执行）
                    if rest.starts_with("/*") && !rest.starts_with("/*!") {
                        self.state = SplitState::BlockComment;
                        i += 2;
                        continue;
                    }

                    // 识别 PostgreSQL `$tag$` 美元引号
                    if !self.mysql_backslash_escape && bytes[i] == b'$' {
                        if let Some(tag) = parse_dollar_tag(rest) {
                            self.buf.push_str(&tag);
                            i += tag.len();
                            self.state = SplitState::DollarQuote(tag);
                            self.at_line_start = false;
                            continue;
                        }
                    }

                    let ch = rest.chars().next().unwrap();
                    match ch {
                        '\'' => self.state = SplitState::SingleQuote,
                        '"' => self.state = SplitState::DoubleQuote,
                        '`' => self.state = SplitState::Backtick,
                        _ => {}
                    }
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if !ch.is_whitespace() {
                        self.at_line_start = false;
                    }
                }
                SplitState::SingleQuote => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '\\' && self.mysql_backslash_escape && i < len {
                        let next_ch = line[i..].chars().next().unwrap();
                        self.buf.push(next_ch);
                        i += next_ch.len_utf8();
                    } else if ch == '\'' {
                        if i < len && line[i..].starts_with('\'') {
                            self.buf.push('\'');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::DoubleQuote => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '\\' && self.mysql_backslash_escape && i < len {
                        let next_ch = line[i..].chars().next().unwrap();
                        self.buf.push(next_ch);
                        i += next_ch.len_utf8();
                    } else if ch == '"' {
                        if i < len && line[i..].starts_with('"') {
                            self.buf.push('"');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::Backtick => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '`' {
                        if i < len && line[i..].starts_with('`') {
                            self.buf.push('`');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::LineComment => {
                    break;
                }
                SplitState::BlockComment => {
                    if let Some(pos) = rest.find("*/") {
                        i += pos + 2;
                        self.state = SplitState::Normal;
                    } else {
                        break;
                    }
                }
                SplitState::DollarQuote(ref tag) => {
                    if rest.starts_with(tag.as_str()) {
                        self.buf.push_str(tag);
                        i += tag.len();
                        self.state = SplitState::Normal;
                    } else {
                        let ch = rest.chars().next().unwrap();
                        self.buf.push(ch);
                        i += ch.len_utf8();
                    }
                }
            }
        }

        if self.state == SplitState::LineComment {
            self.state = SplitState::Normal;
        }
        if !self.buf.is_empty() && !self.buf.ends_with('\n') {
            self.buf.push('\n');
        }
        self.at_line_start = true;
        out
    }
    /// 结束输入流并冲刷剩余未带结尾分隔符的尾语句。
    pub fn finish(self) -> Option<String> {
        self.finish_numbered().map(|(_, stmt)| stmt)
    }
    /// 结束输入流并返回 `(起始行号, 尾语句)`。
    pub fn finish_numbered(mut self) -> Option<(usize, String)> {
        let rem = self.buf.trim().to_string();
        self.buf.clear();
        if rem.is_empty() {
            None
        } else {
            Some((self.stmt_start_line, rem))
        }
    }
}

fn parse_dollar_tag(s: &str) -> Option<String> {
    if !s.starts_with('$') {
        return None;
    }
    let bytes = s.as_bytes();
    for (idx, &b) in bytes.iter().enumerate().skip(1) {
        if b == b'$' {
            return Some(s[..=idx].to_string());
        }
        if !(b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        if idx > 32 {
            return None;
        }
    }
    None
}
/// 在事务会话或普通连接上执行单条导入语句，返回 `(是否成功, 影响行数, 错误信息)`。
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
/// 流式切分并导入 `.sql` 脚本文件（单事务保护 + 行号定位 + 遇错继续/中止 + 实时进度取消）。
pub async fn import_sql_file<F>(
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
    if matches!(
        conn_info.kind,
        ConnectionKind::Mysql | ConnectionKind::Mariadb
    ) {
        return crate::mysql_import::import_mysql_sql_file(
            conn_info,
            secret,
            input,
            task_id,
            cancel_flag,
            on_progress,
        )
        .await;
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
    let is_mysql = matches!(
        conn_info.kind,
        ConnectionKind::Mysql | ConnectionKind::Mariadb
    );
    let supports_tx = matches!(
        conn_info.kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
    );
    let mut splitter = SqlStreamSplitter::new(is_mysql);
    let tx_id = if supports_tx {
        Some(crate::multi_query::begin_session(conn_info, secret, db_opt).await?)
    } else {
        None
    };

    let mut stats = ImportStats::default();
    let mut bytes_read = 0u64;
    let mut line_no = 0usize;
    let mut seq = 0usize;
    let mut last_report = Instant::now();

    let run_res: OxiResult<()> = async {
        let mut raw_buf = Vec::new();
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
            let stmts = splitter.push_line_numbered(&line, line_no);
            for (stmt_line, stmt) in stmts {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Err(OxiError::Execution(format!(
                        "已取消 SQL 导入（已执行 {} 条）",
                        stats.executed_count
                    )));
                }
                seq += 1;
                let (ok, affected, err) = run_one_statement(
                    tx_id.as_deref(),
                    conn_info,
                    secret,
                    db_opt,
                    &stmt,
                    input.continue_on_error,
                    seq,
                )
                .await;
                if ok {
                    stats.executed_count += 1;
                    stats.total_affected_rows += affected;
                } else {
                    stats.failed_count += 1;
                    let snippet: String = stmt.chars().take(60).collect();
                    let detail = format!(
                        "第 {stmt_line} 行语句 #{}: {}（{snippet}...）",
                        stats.executed_count + stats.failed_count,
                        err.unwrap_or_default()
                    );
                    if !input.continue_on_error {
                        return Err(OxiError::Execution(detail));
                    }
                    if stats.errors.len() < 20 {
                        stats.errors.push(detail);
                    }
                }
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
            seq += 1;
            let (ok, affected, err) = run_one_statement(
                tx_id.as_deref(),
                conn_info,
                secret,
                db_opt,
                &last_stmt,
                input.continue_on_error,
                seq,
            )
            .await;
            if ok {
                stats.executed_count += 1;
                stats.total_affected_rows += affected;
            } else {
                stats.failed_count += 1;
                let detail = format!("第 {stmt_line} 行尾语句: {}", err.unwrap_or_default());
                if !input.continue_on_error {
                    return Err(OxiError::Execution(detail));
                }
                if stats.errors.len() < 20 {
                    stats.errors.push(detail);
                }
            }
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
    use chrono::Utc;
    use oxihelm_types::EnvironmentTag;
    use std::path::PathBuf;
    #[test]
    fn test_sql_stream_splitter_handles_delimiter_comments_and_dollar_quotes() {
        // MySQL DELIMITER 与转义引号
        let mysql_script = "\u{feff}-- 头部注释\nCREATE TABLE t (a TEXT);\n# 井号注释\nINSERT INTO t VALUES ('it\\'s;ok');\nDELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END//\nDELIMITER ;\nSELECT * FROM t;\n";
        let mut s = SqlStreamSplitter::new(true);
        let mut out = Vec::new();
        for line in mysql_script.lines() {
            out.extend(s.push_line(&format!("{line}\n")));
        }
        if let Some(rem) = s.finish() {
            out.push(rem);
        }
        assert_eq!(out.len(), 4);
        assert!(out[1].contains("it\\'s;ok"));
        assert!(out[2].contains("CREATE PROCEDURE p()"));

        // PostgreSQL $$ 美元引号函数体
        let pg_script = "CREATE FUNCTION f() RETURNS void AS $$\nBEGIN\n  PERFORM 1; PERFORM 2;\nEND;\n$$ LANGUAGE plpgsql;\nSELECT f();";
        let mut spg = SqlStreamSplitter::new(false);
        let mut pg_out = Vec::new();
        for line in pg_script.lines() {
            pg_out.extend(spg.push_line(&format!("{line}\n")));
        }
        if let Some(rem) = spg.finish() {
            pg_out.push(rem);
        }
        assert_eq!(pg_out.len(), 2);
        assert!(pg_out[0].contains("PERFORM 1; PERFORM 2;"));
    }
    #[test]
    fn test_splitter_reports_statement_line_numbers() {
        let mut s = SqlStreamSplitter::new(false);
        let script = "-- header\n\nSELECT 1;\nSELECT 2;\nSELECT\n  3";
        let mut numbered = Vec::new();
        for (idx, line) in script.lines().enumerate() {
            numbered.extend(s.push_line_numbered(&format!("{line}\n"), idx + 1));
        }
        if let Some(tail) = s.finish_numbered() {
            numbered.push(tail);
        }
        assert_eq!(numbered.len(), 3);
        assert_eq!(numbered[0].0, 3);
        assert_eq!(numbered[1].0, 4);
        assert_eq!(numbered[2].0, 5);
    }

    fn mk_conn(p: &Path) -> ConnectionSummary {
        ConnectionSummary {
            id: "sqlite-io".into(),
            name: "测试 SQLite".into(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: p.to_string_lossy().to_string(),
            port: 0,
            username: None,
            database: Some("main".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }
    #[tokio::test]
    async fn test_sqlite_dump_and_import_roundtrip() {
        let _serial = crate::multi_query::SESSION_TEST_SERIAL.lock().await;
        let base = std::env::temp_dir().join(format!(
            "oxihelm_sql_io_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let src_db = base.with_extension("src.db");
        let dst_db = base.with_extension("dst.db");
        let dump_file = base.with_extension("sql");

        let src_conn = mk_conn(&src_db);
        execute_sql(
            &src_conn,
            None,
            None,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT, note TEXT);
             INSERT INTO items VALUES (1, 'O''Reilly', 'first;row'), (2, 'OxiHelm', NULL);",
        )
        .await
        .unwrap();

        let cancel = Arc::new(AtomicBool::new(false));
        let dump_res = dump_sql_file(
            &src_conn,
            None,
            &oxihelm_types::DbDumpSqlInput {
                connection_id: src_conn.id.clone(),
                database: Some("main".into()),
                tables: vec![],
                output_path: dump_file.to_string_lossy().to_string(),
                include_schema: true,
                include_data: true,
                drop_if_exists: true,
            },
            "dump-1",
            cancel.clone(),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(dump_res.tables_exported, 1);
        assert_eq!(dump_res.rows_exported, 2);
        assert!(dump_file.exists());
        assert!(!PathBuf::from(format!("{}.part", dump_file.display())).exists());

        let dst_conn = mk_conn(&dst_db);
        let import_res = import_sql_file(
            &dst_conn,
            None,
            &DbImportSqlInput {
                connection_id: dst_conn.id.clone(),
                database: Some("main".into()),
                file_path: dump_file.to_string_lossy().to_string(),
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "imp-1",
            cancel,
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(import_res.failed_count, 0);
        assert!(import_res.executed_count >= 3);

        let rows = execute_sql(
            &dst_conn,
            None,
            None,
            "SELECT id, title, note FROM items ORDER BY id",
        )
        .await
        .unwrap();
        assert_eq!(rows.rows.len(), 2);
        assert_eq!(rows.rows[0][1], serde_json::json!("O'Reilly"));
        assert_eq!(rows.rows[0][2], serde_json::json!("first;row"));
        assert!(rows.rows[1][2].is_null());

        let _ = fs::remove_file(src_db);
        let _ = fs::remove_file(dst_db);
        let _ = fs::remove_file(dump_file);
    }
    #[tokio::test]
    async fn test_import_sql_is_transactional_with_line_number_errors() {
        let _serial = crate::multi_query::SESSION_TEST_SERIAL.lock().await;
        let base = std::env::temp_dir().join(format!(
            "oxihelm_sql_import_tx_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = base.with_extension("db");
        let bad_file = base.with_extension("bad.sql");
        let cont_file = base.with_extension("cont.sql");
        let conn = mk_conn(&db);
        execute_sql(
            &conn,
            None,
            None,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT);",
        )
        .await
        .unwrap();

        // 1) 第 1 行成功插入、第 3 行失败且 continue_on_error=false → 整文件回滚并报告行号
        std::fs::write(
            &bad_file,
            "INSERT INTO items VALUES (1, 'ok');\n\nINSERT INTO missing_table VALUES (2);\n",
        )
        .unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let err = import_sql_file(
            &conn,
            None,
            &DbImportSqlInput {
                connection_id: conn.id.clone(),
                database: Some("main".into()),
                file_path: bad_file.to_string_lossy().to_string(),
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "imp-bad",
            cancel.clone(),
            |_| {},
        )
        .await
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("第 3 行"), "错误信息应包含行号: {msg}");
        let after = execute_sql(&conn, None, None, "SELECT COUNT(*) FROM items")
            .await
            .unwrap();
        assert_eq!(
            after.rows[0][0],
            serde_json::json!(0),
            "导入失败时整文件事务必须回滚"
        );

        // 2) continue_on_error=true → SAVEPOINT 仅回滚失败语句，第 1 行保留并记录行号错误
        std::fs::write(
            &cont_file,
            "INSERT INTO items VALUES (1, 'ok');\nINSERT INTO missing_table VALUES (2);\nINSERT INTO items VALUES (3, 'also-ok');\n",
        )
        .unwrap();
        let res = import_sql_file(
            &conn,
            None,
            &DbImportSqlInput {
                connection_id: conn.id.clone(),
                database: Some("main".into()),
                file_path: cont_file.to_string_lossy().to_string(),
                continue_on_error: true,
                confirmed: true,
                confirm_phrase: None,
            },
            "imp-cont",
            cancel,
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(res.executed_count, 2);
        assert_eq!(res.failed_count, 1);
        assert!(res.errors[0].contains("第 2 行"));
        let rows = execute_sql(&conn, None, None, "SELECT id FROM items ORDER BY id")
            .await
            .unwrap();
        assert_eq!(
            rows.rows.iter().map(|r| r[0].clone()).collect::<Vec<_>>(),
            vec![serde_json::json!(1), serde_json::json!(3)]
        );

        let _ = fs::remove_file(db);
        let _ = fs::remove_file(bad_file);
        let _ = fs::remove_file(cont_file);
    }
}
