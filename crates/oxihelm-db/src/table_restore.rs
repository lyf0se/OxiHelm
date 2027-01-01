//! 按表恢复 SQL 备份的语句筛选与暂存表改写（迭代 C P1-6 + 审查修复 #5/#6/#8）。
//!
//! - 流式读取（自动编码识别）并切分备份文件，逐条判定后**直接写出**到目标 Writer（不累积整份 SQL）；
//! - 所选表保留 `(qualifier?, table)`：限定选择 `schema.表` 精确匹配同 qualifier 的目标（大小写不敏感）
//!   以及未限定（默认 schema）目标，不会命中其它 schema 的同名表；未限定选择按表名匹配任意 schema；
//! - 可执行注释 `/*! ... */` / `/*M! ... */` 解析内部语句再判定（会话类保留、表级按选择过滤、其余跳过）；
//!   多目标 `DROP TABLE a, b` / `TRUNCATE a, b` 裁剪为仅含选中目标；
//! - 输出临时文件按原文件行号补空行对齐（未改写语句行号与备份文件一致），重写导致行数变化时
//!   记录 [`LineRemap`] 供导入错误行号还原；
//! - 支持取消与进度回调；可选把所选表改写到暂存表（MySQL/MariaDB 原子换表恢复使用）。

mod classify;
mod parse;

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use oxihelm_types::{ConnectionKind, OxiError, OxiResult};

pub use parse::{
    parse_selected_tables, plan_mysql_staging_tables, SelectedTable, StagingTable,
    STAGING_SUFFIX_PREFIX,
};

use classify::{Action, MatchCtx};

/// 临时过滤文件中的行号与原备份文件行号的映射（仅当某条改写语句改变了行数时记录）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineRemap {
    pub temp_line: usize,
    pub original_line: usize,
}

/// 按表恢复提取结果（内存版，供小文件与测试使用）。
#[derive(Debug, Clone)]
pub struct TableRestoreExtract {
    pub sql: String,
    pub statement_count: usize,
    pub skipped_statements: usize,
    pub found_tables: Vec<String>,
    pub line_map: Vec<LineRemap>,
}

/// 流式筛选进度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableRestoreProgress {
    pub bytes_read: u64,
    pub total_bytes: u64,
    pub line_no: usize,
    pub statements_kept: usize,
    pub skipped_statements: usize,
}

/// 流式筛选摘要。
#[derive(Debug, Clone)]
pub struct TableRestoreSummary {
    pub statement_count: usize,
    pub skipped_statements: usize,
    pub found_tables: Vec<String>,
    pub total_lines: usize,
    pub rewritten_statements: usize,
    pub line_map: Vec<LineRemap>,
}

/// 流式筛选选项。
pub struct TableRestoreOptions<'a> {
    pub kind: ConnectionKind,
    pub tables: &'a [String],
    /// 与 `parse_selected_tables(tables)` 一一对应的暂存表改名计划（None 表示原样输出）。
    pub renames: Option<&'a [StagingTable]>,
    pub cancel: &'a AtomicBool,
}

struct OutState<W: Write> {
    writer: W,
    next_out_line: usize,
    line_delta: usize,
    line_map: Vec<LineRemap>,
}

impl<W: Write> OutState<W> {
    #[allow(clippy::too_many_arguments)]
    fn write_kept(
        &mut self,
        text: &str,
        orig_start: usize,
        orig_span: usize,
        rewritten: bool,
        summary_rewritten: &mut usize,
    ) -> OxiResult<()> {
        let body = text.trim_end().trim_end_matches(';').trim_end();
        if body.is_empty() {
            return Ok(());
        }
        let chunk = format!("{body};\n");
        let desired_start = orig_start + self.line_delta;
        if self.next_out_line < desired_start {
            let pad = "\n".repeat(desired_start - self.next_out_line);
            self.writer
                .write_all(pad.as_bytes())
                .map_err(|e| OxiError::Execution(format!("写入按表恢复临时文件失败: {e}")))?;
            self.next_out_line = desired_start;
        }
        let out_start = self.next_out_line;
        if out_start != orig_start {
            self.line_map.push(LineRemap {
                temp_line: out_start,
                original_line: orig_start,
            });
            self.line_delta = out_start - orig_start;
        }
        self.writer
            .write_all(chunk.as_bytes())
            .map_err(|e| OxiError::Execution(format!("写入按表恢复临时文件失败: {e}")))?;
        let lines_in_chunk = chunk.matches('\n').count().max(1);
        self.next_out_line += lines_in_chunk;
        if rewritten {
            *summary_rewritten += 1;
        }
        if lines_in_chunk < orig_span {
            let pad = "\n".repeat(orig_span - lines_in_chunk);
            self.writer
                .write_all(pad.as_bytes())
                .map_err(|e| OxiError::Execution(format!("写入按表恢复临时文件失败: {e}")))?;
            self.next_out_line += orig_span - lines_in_chunk;
        } else if lines_in_chunk > orig_span {
            self.line_delta += lines_in_chunk - orig_span;
        }
        Ok(())
    }
}

struct StreamTally {
    found: Vec<bool>,
    statement_count: usize,
    skipped_statements: usize,
    rewritten_statements: usize,
    line_no: usize,
}

#[allow(clippy::too_many_arguments)]
fn handle_statement<W: Write>(
    state: &mut OutState<W>,
    ctx: &MatchCtx<'_>,
    tally: &mut StreamTally,
    cancel: &AtomicBool,
    stmt: &str,
    start_line: usize,
    emit_line: usize,
) -> OxiResult<()> {
    if cancel.load(Ordering::SeqCst) {
        return Err(cancel_error(tally.line_no, tally.statement_count));
    }
    let trimmed = stmt.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let classified = classify::classify_statement(trimmed, ctx);
    let orig_span = emit_line.saturating_sub(start_line) + 1;
    match classified.action {
        Action::Skip => tally.skipped_statements += 1,
        Action::Keep | Action::Rewrite => {
            for idx in &classified.matched {
                if let Some(slot) = tally.found.get_mut(*idx) {
                    *slot = true;
                }
            }
            let rewritten = classified.action == Action::Rewrite;
            state.write_kept(
                &classified.text,
                start_line,
                orig_span,
                rewritten,
                &mut tally.rewritten_statements,
            )?;
            tally.statement_count += 1;
        }
    }
    Ok(())
}

/// 流式筛选备份文件中属于所选表的语句并逐条写入 `writer`（不累积整份 SQL）。
pub fn stream_table_restore_sql<W: Write, F: FnMut(TableRestoreProgress)>(
    file_path: &str,
    options: &TableRestoreOptions<'_>,
    writer: &mut W,
    on_progress: &mut F,
) -> OxiResult<TableRestoreSummary> {
    let selected = parse_selected_tables(options.tables)?;
    if let Some(renames) = options.renames {
        if renames.len() != selected.len() {
            return Err(OxiError::Validation(
                "暂存表改名计划与所选表数量不一致".into(),
            ));
        }
    }
    let total_bytes = std::fs::metadata(Path::new(file_path))
        .map(|m| m.len())
        .unwrap_or(0);
    let (mut reader, _encoding) =
        crate::data_io_ext::encoding::EncodedLines::open_path(Path::new(file_path))?;
    // 按引擎构造切分器：MariaDB 启用 `/*M! ... */` 可执行注释语义，MySQL 启用反斜杠转义
    let mut splitter = crate::sql_stream_splitter::SqlStreamSplitter::for_kind(options.kind);
    let ctx = MatchCtx {
        selected: &selected,
        renames: options.renames,
        kind: options.kind,
    };
    let mut state = OutState {
        writer,
        next_out_line: 1,
        line_delta: 0,
        line_map: Vec::new(),
    };
    let mut tally = StreamTally {
        found: vec![false; selected.len()],
        statement_count: 0,
        skipped_statements: 0,
        rewritten_statements: 0,
        line_no: 0,
    };

    while let Some(line) = reader.next_line()? {
        tally.line_no += 1;
        if options.cancel.load(Ordering::SeqCst) {
            return Err(cancel_error(tally.line_no, tally.statement_count));
        }
        let line_no = tally.line_no;
        for (stmt_line, stmt) in splitter.push_line_numbered(&line, line_no) {
            handle_statement(
                &mut state,
                &ctx,
                &mut tally,
                options.cancel,
                &stmt,
                stmt_line,
                line_no,
            )?;
        }
        on_progress(TableRestoreProgress {
            bytes_read: reader.bytes_read(),
            total_bytes,
            line_no,
            statements_kept: tally.statement_count,
            skipped_statements: tally.skipped_statements,
        });
    }
    if let Some((stmt_line, last_stmt)) = splitter.finish_numbered() {
        let emit_line = tally.line_no.max(stmt_line);
        handle_statement(
            &mut state,
            &ctx,
            &mut tally,
            options.cancel,
            &last_stmt,
            stmt_line,
            emit_line,
        )?;
    }
    state
        .writer
        .flush()
        .map_err(|e| OxiError::Execution(format!("刷新按表恢复临时文件失败: {e}")))?;

    let found_tables: Vec<String> = selected
        .iter()
        .enumerate()
        .filter(|(idx, _)| tally.found.get(*idx).copied().unwrap_or(false))
        .map(|(_, sel)| sel.display.clone())
        .collect();
    Ok(TableRestoreSummary {
        statement_count: tally.statement_count,
        skipped_statements: tally.skipped_statements,
        found_tables,
        total_lines: tally.line_no,
        rewritten_statements: tally.rewritten_statements,
        line_map: state.line_map,
    })
}

fn cancel_error(line_no: usize, kept: usize) -> OxiError {
    OxiError::Execution(format!(
        "已取消按表恢复筛选（已处理 {line_no} 行 / 保留 {kept} 条语句），未执行任何写入"
    ))
}

/// 从 SQL 备份文件中提取属于 `tables` 的语句（内存版便捷封装，内部复用流式筛选）。
pub fn extract_table_restore_sql(
    file_path: &str,
    kind: ConnectionKind,
    tables: &[String],
) -> OxiResult<TableRestoreExtract> {
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    let summary = stream_table_restore_sql(
        file_path,
        &TableRestoreOptions {
            kind,
            tables,
            renames: None,
            cancel: &cancel,
        },
        &mut buf,
        &mut |_| {},
    )?;
    let sql = String::from_utf8(buf)
        .map_err(|e| OxiError::Execution(format!("按表恢复筛选结果不是合法 UTF-8: {e}")))?;
    Ok(TableRestoreExtract {
        sql,
        statement_count: summary.statement_count,
        skipped_statements: summary.skipped_statements,
        found_tables: summary.found_tables,
        line_map: summary.line_map,
    })
}

/// 将导入错误信息中的「第 N 行」按 [`LineRemap`] 还原为原始备份文件行号。
pub fn remap_import_error_lines(message: &str, line_map: &[LineRemap]) -> String {
    if line_map.is_empty() {
        return message.to_string();
    }
    let mut out = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(pos) = rest.find("第 ") {
        out.push_str(&rest[..pos + "第 ".len()]);
        rest = &rest[pos + "第 ".len()..];
        let digits_end = rest
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(rest.len());
        let digits = &rest[..digits_end];
        if let Ok(temp_line) = digits.parse::<usize>() {
            let mapped = map_line(temp_line, line_map);
            if mapped != temp_line {
                out.push_str(&mapped.to_string());
            } else {
                out.push_str(digits);
            }
        } else {
            out.push_str(digits);
        }
        rest = &rest[digits_end..];
    }
    out.push_str(rest);
    out
}

fn map_line(temp_line: usize, line_map: &[LineRemap]) -> usize {
    let mut sorted: Vec<&LineRemap> = line_map.iter().collect();
    sorted.sort_by_key(|m| m.temp_line);
    match sorted.iter().rev().find(|m| m.temp_line <= temp_line) {
        Some(entry) => entry.original_line + (temp_line - entry.temp_line),
        None => temp_line,
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_extra;
