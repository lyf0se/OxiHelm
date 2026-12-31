//! 流式 SQL 文件切分导入与原子 `.part` 单表/整库转储导出引擎。
//!
//! 工程亮点：
//! - 纯 Rust 有限状态机流式切分 SQL：精准识别单/双/反引号、转义字符、`--`/`#`/`/* */` 注释、
//!   MySQL `DELIMITER` 切换与 PostgreSQL `$tag$...$tag$` 美元引号，常数内存占用；
//! - 转储采用 `.part` 临时文件 + 256 KB `BufWriter` + 200 行合并 `INSERT`，全部完成后原子重命名落盘，
//!   中途取消或异常自动清理 `.part` 绝不留残损文件。

use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use chrono::Utc;
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbDumpSqlInput, DbDumpSqlResult, DbImportSqlInput,
    DbImportSqlResult, DbSqlIoProgress, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

use crate::{execute_sql, fetch_table_structure, list_database_tables};

/// 转储分页查询每页行数。
const DUMP_PAGE_SIZE: usize = 500;
/// 合并单条多行 `INSERT` 的批次行数上限。
const INSERT_BATCH_ROWS: usize = 200;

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
        }
    }

    /// 推入一行文本，返回本行内完整闭合的 SQL 语句列表。
    pub fn push_line(&mut self, raw_line: &str) -> Vec<String> {
        let mut line = raw_line;
        if !self.stripped_bom {
            self.stripped_bom = true;
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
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
                            out.push(stmt);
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
    pub fn finish(mut self) -> Option<String> {
        let rem = self.buf.trim().to_string();
        self.buf.clear();
        if rem.is_empty() {
            None
        } else {
            Some(rem)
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

fn quote_ident(kind: ConnectionKind, ident: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            format!("`{}`", ident.replace('`', "``"))
        }
        _ => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

fn quote_table(kind: ConnectionKind, database: Option<&str>, table: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!("{}.{}", quote_ident(kind, db), quote_ident(kind, table))
            } else {
                quote_ident(kind, table)
            }
        }
        ConnectionKind::Postgres => table
            .split('.')
            .map(|seg| quote_ident(kind, seg))
            .collect::<Vec<_>>()
            .join("."),
        _ => quote_ident(kind, table),
    }
}

fn format_dump_value(kind: ConnectionKind, val: &JsonValue) -> String {
    match val {
        JsonValue::Null => "NULL".to_string(),
        JsonValue::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        JsonValue::Number(n) => n.to_string(),
        JsonValue::String(s) => {
            if (s.starts_with("<BINARY ") || s.starts_with("<BLOB ")) && s.ends_with(" bytes>") {
                return "NULL".to_string();
            }
            if matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb) {
                let escaped = s
                    .replace('\\', "\\\\")
                    .replace('\0', "\\0")
                    .replace('\r', "\\r")
                    .replace('\n', "\\n")
                    .replace('\'', "''");
                format!("'{escaped}'")
            } else {
                format!("'{}'", s.replace('\'', "''"))
            }
        }
        other => {
            let text = other.to_string();
            if matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb) {
                let escaped = text.replace('\\', "\\\\").replace('\'', "''");
                format!("'{escaped}'")
            } else {
                format!("'{}'", text.replace('\'', "''"))
            }
        }
    }
}

/// 原子流式转储单表或整库为 `.sql` 文件（先写 `.part`，成功后再原子重命名）。
pub async fn dump_sql_file<F>(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &DbDumpSqlInput,
    task_id: &str,
    cancel_flag: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<DbDumpSqlResult>
where
    F: FnMut(DbSqlIoProgress),
{
    let out_str = input.output_path.trim();
    if out_str.is_empty() {
        return Err(OxiError::Validation("导出目标文件路径不能为空".to_string()));
    }
    if !input.include_schema && !input.include_data {
        return Err(OxiError::Validation(
            "至少需要勾选「导出表结构」或「导出表数据」之一".to_string(),
        ));
    }

    let start = Instant::now();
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

    let target_tables: Vec<String> = if !input.tables.is_empty() {
        input.tables.clone()
    } else {
        let db_name = db_opt.unwrap_or("main");
        list_database_tables(conn_info, secret, db_name)
            .await?
            .into_iter()
            .filter(|t| t.table_type.eq_ignore_ascii_case("TABLE"))
            .map(|t| t.name)
            .collect()
    };

    if target_tables.is_empty() {
        return Err(OxiError::Validation(
            "当前数据库下没有可导出的数据表".to_string(),
        ));
    }

    let target_path = PathBuf::from(out_str);
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| OxiError::Execution(format!("创建导出目录失败: {e}")))?;
        }
    }
    let part_path = PathBuf::from(format!("{}.part", target_path.display()));
    let file = File::create(&part_path)
        .map_err(|e| OxiError::Execution(format!("创建临时导出文件失败: {e}")))?;
    let mut writer = BufWriter::with_capacity(256 * 1024, file);

    let write_res: OxiResult<(usize, u64)> = async {
        writeln!(
            writer,
            "-- OxiHelm SQL Dump\n-- Connection: {} ({:?})\n-- Database: {}\n-- Generated at: {}\n",
            conn_info.name,
            conn_info.kind,
            db_opt.unwrap_or("main"),
            Utc::now().to_rfc3339()
        )
        .map_err(|e| OxiError::Execution(format!("写入导出文件头失败: {e}")))?;

        let total_tables = target_tables.len() as u64;
        let mut total_rows = 0u64;

        for (idx, tbl) in target_tables.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err(OxiError::Execution("用户已取消 SQL 导出任务".to_string()));
            }
            on_progress(DbSqlIoProgress {
                task_id: task_id.to_string(),
                phase: "dump".to_string(),
                current: idx as u64,
                total: total_tables,
                current_item: tbl.clone(),
                message: format!("正在导出表 {tbl}（{}/{}）...", idx + 1, total_tables),
            });

            let q_tbl = quote_table(conn_info.kind, db_opt, tbl);
            writeln!(
                writer,
                "-- ----------------------------\n-- Table: {tbl}\n-- ----------------------------"
            )
            .map_err(|e| OxiError::Execution(format!("写入注释失败: {e}")))?;

            if input.drop_if_exists {
                writeln!(writer, "DROP TABLE IF EXISTS {q_tbl};")
                    .map_err(|e| OxiError::Execution(format!("写入 DROP 语句失败: {e}")))?;
            }

            if input.include_schema {
                let st = fetch_table_structure(conn_info, secret, db_opt, tbl).await?;
                if let Some(ddl) = st.ddl.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    if ddl.ends_with(';') {
                        writeln!(writer, "{ddl}\n")
                    } else {
                        writeln!(writer, "{ddl};\n")
                    }
                    .map_err(|e| OxiError::Execution(format!("写入 DDL 失败: {e}")))?;
                }
            }

            if input.include_data {
                let mut offset = 0usize;
                loop {
                    if cancel_flag.load(Ordering::SeqCst) {
                        return Err(OxiError::Execution("用户已取消 SQL 导出任务".to_string()));
                    }
                    let select_sql =
                        format!("SELECT * FROM {q_tbl} LIMIT {DUMP_PAGE_SIZE} OFFSET {offset};");
                    let page = execute_sql(conn_info, secret, db_opt, &select_sql).await?;
                    if page.rows.is_empty() || page.columns.is_empty() {
                        break;
                    }
                    let cols_sql = page
                        .columns
                        .iter()
                        .map(|c| quote_ident(conn_info.kind, c))
                        .collect::<Vec<_>>()
                        .join(", ");

                    for chunk in page.rows.chunks(INSERT_BATCH_ROWS) {
                        writeln!(writer, "INSERT INTO {q_tbl} ({cols_sql}) VALUES")
                            .map_err(|e| OxiError::Execution(format!("写入 INSERT 失败: {e}")))?;
                        for (r_i, row) in chunk.iter().enumerate() {
                            let vals = row
                                .iter()
                                .map(|v| format_dump_value(conn_info.kind, v))
                                .collect::<Vec<_>>()
                                .join(", ");
                            if r_i + 1 == chunk.len() {
                                writeln!(writer, "  ({vals});")
                            } else {
                                writeln!(writer, "  ({vals}),")
                            }
                            .map_err(|e| OxiError::Execution(format!("写入行数据失败: {e}")))?;
                        }
                        total_rows += chunk.len() as u64;
                    }

                    if page.rows.len() < DUMP_PAGE_SIZE {
                        break;
                    }
                    offset += page.rows.len();
                }
                writeln!(writer).map_err(|e| OxiError::Execution(format!("写入换行失败: {e}")))?;
            }
        }

        writer
            .flush()
            .map_err(|e| OxiError::Execution(format!("刷新导出文件缓冲失败: {e}")))?;
        Ok((target_tables.len(), total_rows))
    }
    .await;

    drop(writer);
    match write_res {
        Ok((tables_exported, rows_exported)) => {
            if target_path.exists() {
                let _ = fs::remove_file(&target_path);
            }
            fs::rename(&part_path, &target_path)
                .map_err(|e| OxiError::Execution(format!("原子落盘导出文件失败: {e}")))?;
            let bytes_written = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
            let elapsed_ms = start.elapsed().as_millis() as u64;
            on_progress(DbSqlIoProgress {
                task_id: task_id.to_string(),
                phase: "dump".to_string(),
                current: tables_exported as u64,
                total: tables_exported as u64,
                current_item: String::new(),
                message: format!("导出完成：共 {tables_exported} 张表，{rows_exported} 行"),
            });
            Ok(DbDumpSqlResult {
                output_path: target_path.to_string_lossy().to_string(),
                tables_exported,
                rows_exported,
                bytes_written,
                elapsed_ms,
                message: format!(
                    "SQL 导出成功：共 {tables_exported} 张表、{rows_exported} 行（{elapsed_ms} ms）"
                ),
            })
        }
        Err(err) => {
            let _ = fs::remove_file(&part_path);
            Err(err)
        }
    }
}

/// 流式切分并导入 `.sql` 脚本文件（常数内存占用，支持遇错继续/中止与实时进度取消）。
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
    let mut splitter = SqlStreamSplitter::new(is_mysql);

    let mut raw_buf = Vec::new();
    let mut bytes_read = 0u64;
    let mut executed_count = 0usize;
    let mut failed_count = 0usize;
    let mut total_affected_rows = 0u64;
    let mut errors = Vec::new();
    let mut last_report = Instant::now();

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(OxiError::Execution(format!(
                "已取消 SQL 导入（已执行 {executed_count} 条）"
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
        let line = String::from_utf8_lossy(&raw_buf);
        let stmts = splitter.push_line(&line);
        for stmt in stmts {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err(OxiError::Execution(format!(
                    "已取消 SQL 导入（已执行 {executed_count} 条）"
                )));
            }
            match execute_sql(conn_info, secret, db_opt, &stmt).await {
                Ok(res) => {
                    executed_count += 1;
                    total_affected_rows += res.affected_rows;
                }
                Err(e) => {
                    failed_count += 1;
                    let snippet: String = stmt.chars().take(60).collect();
                    let detail = format!(
                        "语句 #{}: {e}（{snippet}...）",
                        executed_count + failed_count
                    );
                    if !input.continue_on_error {
                        return Err(OxiError::Execution(detail));
                    }
                    if errors.len() < 20 {
                        errors.push(detail);
                    }
                }
            }
            if last_report.elapsed().as_millis() >= 250 {
                last_report = Instant::now();
                on_progress(DbSqlIoProgress {
                    task_id: task_id.to_string(),
                    phase: "import".to_string(),
                    current: bytes_read,
                    total: total_bytes.max(1),
                    current_item: format!("已执行 {executed_count} 条"),
                    message: format!(
                        "正在导入 SQL（已执行 {executed_count} 条，失败 {failed_count} 条）..."
                    ),
                });
            }
        }
    }

    if let Some(last_stmt) = splitter.finish() {
        match execute_sql(conn_info, secret, db_opt, &last_stmt).await {
            Ok(res) => {
                executed_count += 1;
                total_affected_rows += res.affected_rows;
            }
            Err(e) => {
                failed_count += 1;
                let detail = format!("尾语句执行失败：{e}");
                if !input.continue_on_error {
                    return Err(OxiError::Execution(detail));
                }
                if errors.len() < 20 {
                    errors.push(detail);
                }
            }
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    on_progress(DbSqlIoProgress {
        task_id: task_id.to_string(),
        phase: "import".to_string(),
        current: total_bytes.max(1),
        total: total_bytes.max(1),
        current_item: format!("完成 {executed_count} 条"),
        message: format!("导入完成：成功 {executed_count} 条，失败 {failed_count} 条"),
    });

    Ok(DbImportSqlResult {
        executed_count,
        failed_count,
        total_affected_rows,
        elapsed_ms,
        errors,
        message: format!(
            "SQL 导入完成：执行成功 {executed_count} 条，失败 {failed_count} 条，累计影响 {total_affected_rows} 行（{elapsed_ms} ms）"
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::EnvironmentTag;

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

    #[tokio::test]
    async fn test_sqlite_dump_and_import_roundtrip() {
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

        let mk_conn = |p: &Path| ConnectionSummary {
            id: "sqlite-io".to_string(),
            name: "测试 SQLite".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: p.to_string_lossy().to_string(),
            port: 0,
            username: None,
            database: Some("main".to_string()),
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
        };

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
            &DbDumpSqlInput {
                connection_id: src_conn.id.clone(),
                database: Some("main".to_string()),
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
                database: Some("main".to_string()),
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
}
