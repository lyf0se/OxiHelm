//! 本地数据文件流式读取器（迭代 C P1-5）：CSV/TSV 逐记录流式解析、JSON 数组/NDJSON 流式对象读取
//! 与列类型推断。全部经 [`super::encoding::EncodedLines`] 按探测编码逐行解码，常数内存读取。
//!
//! 注意：本模块不持有整份文件文本；CSV 仅保留当前记录，JSON 数组按顶层元素逐个切分后解析。

use std::collections::VecDeque;
use std::path::Path;

use oxihelm_types::{OxiError, OxiResult};
use rusqlite::types::Value as SqliteValue;
use serde_json::Value as JsonValue;

use super::encoding::EncodedLines;

/// JSON 字段发现与类型推断的采样窗口（相比旧版 500/200 条扩展，降低后段字段丢失概率；
/// 超出采样窗口后新出现的字段仍会通过动态加列保留）。
pub(crate) const JSON_SAMPLE_ROWS: usize = 2000;

/// 依据首行文本探测 CSV 分隔符（支持 `,` `\t` `;` `|`，忽略引号内字符）。
pub(crate) fn detect_csv_delimiter(content: &str) -> char {
    let first_line = content.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let candidates = [',', '\t', ';', '|'];
    let mut best = ',';
    let mut best_count = 0usize;
    for cand in candidates {
        let count = count_unquoted(first_line, cand);
        if count > best_count {
            best_count = count;
            best = cand;
        }
    }
    best
}

fn count_unquoted(line: &str, target: char) -> usize {
    let mut in_quotes = false;
    let mut count = 0usize;
    for ch in line.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && ch == target {
            count += 1;
        }
    }
    count
}

/// 去重并补全空列名（`col_N` / `name_2`）。
pub(crate) fn deduplicate_column_names(raw: Vec<String>) -> Vec<String> {
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut out = Vec::with_capacity(raw.len());
    for (idx, name) in raw.into_iter().enumerate() {
        let base = {
            let t = name.trim();
            if t.is_empty() {
                format!("col_{}", idx + 1)
            } else {
                t.to_string()
            }
        };
        let key = base.to_lowercase();
        let count = seen.entry(key).or_insert(0);
        *count += 1;
        if *count == 1 {
            out.push(base);
        } else {
            out.push(format!("{base}_{}", *count));
        }
    }
    out
}

/// 流式 RFC 4180 CSV/TSV 读取器：逐条产出记录，自动拼接引号内嵌换行并跳过顶层空行。
pub(crate) struct StreamCsvReader {
    lines: EncodedLines,
    delimiter: char,
    eof: bool,
}

impl StreamCsvReader {
    pub(crate) fn open(path: &Path, delimiter: char) -> OxiResult<Self> {
        let (lines, _encoding) = EncodedLines::open_path(path)?;
        Ok(Self {
            lines,
            delimiter,
            eof: false,
        })
    }

    /// 读取下一条完整记录；文件结束返回 `None`。
    pub(crate) fn next_row(&mut self) -> OxiResult<Option<Vec<String>>> {
        if self.eof {
            return Ok(None);
        }
        let mut fields: Vec<String> = Vec::new();
        let mut cur_field = String::new();
        let mut in_quotes = false;
        let mut saw_any_char = false;

        loop {
            let Some(line) = self.lines.next_line()? else {
                self.eof = true;
                if saw_any_char {
                    fields.push(cur_field);
                    return Ok(Some(fields));
                }
                return Ok(None);
            };
            let line = line.as_str();
            // 去掉行尾换行符（若在引号内部则稍后补回 `\n`）
            let had_lf = line.ends_with('\n');
            let content = line
                .strip_suffix('\n')
                .unwrap_or(line)
                .strip_suffix('\r')
                .unwrap_or_else(|| line.strip_suffix('\n').unwrap_or(line));

            // 跳过完全空白的顶层空行
            if !in_quotes && !saw_any_char && content.is_empty() {
                continue;
            }

            let mut chars = content.chars().peekable();
            while let Some(ch) = chars.next() {
                saw_any_char = true;
                if in_quotes {
                    if ch == '"' {
                        if chars.peek() == Some(&'"') {
                            chars.next();
                            cur_field.push('"');
                        } else {
                            in_quotes = false;
                        }
                    } else {
                        cur_field.push(ch);
                    }
                } else if ch == '"' && cur_field.is_empty() {
                    in_quotes = true;
                } else if ch == self.delimiter {
                    fields.push(std::mem::take(&mut cur_field));
                } else {
                    cur_field.push(ch);
                }
            }

            if in_quotes {
                if had_lf {
                    cur_field.push('\n');
                }
                continue;
            }
            if saw_any_char {
                fields.push(cur_field);
                return Ok(Some(fields));
            }
        }
    }
}

/// JSON 数组流式切分状态机：按顶层元素边界切分，支持元素跨行与字符串内括号/转义。
struct JsonArraySplitter {
    started: bool,
    finished: bool,
    just_opened: bool,
    closed: bool,
    in_string: bool,
    escaped: bool,
    depth: i32,
    current: String,
    pending: VecDeque<char>,
}

impl JsonArraySplitter {
    fn new() -> Self {
        Self {
            started: false,
            finished: false,
            just_opened: false,
            closed: false,
            in_string: false,
            escaped: false,
            depth: 0,
            current: String::new(),
            pending: VecDeque::new(),
        }
    }

    /// 喂入一个字符；若刚好完成一个顶层元素则返回其原始 JSON 文本。
    fn feed(&mut self, ch: char) -> OxiResult<Option<String>> {
        if self.finished {
            if !ch.is_whitespace() {
                return Err(OxiError::Validation(
                    "JSON 解析失败: 数组结束后存在多余内容".into(),
                ));
            }
            return Ok(None);
        }
        if !self.started {
            if ch == '\u{feff}' || ch.is_whitespace() {
                return Ok(None);
            }
            if ch == '[' {
                self.started = true;
                self.just_opened = true;
                return Ok(None);
            }
            return Err(OxiError::Validation(
                "JSON 解析失败: 顶层必须是数组（[{...}]）或单个对象".into(),
            ));
        }
        if self.in_string {
            self.current.push(ch);
            if self.escaped {
                self.escaped = false;
            } else if ch == '\\' {
                self.escaped = true;
            } else if ch == '"' {
                self.in_string = false;
            }
            return Ok(None);
        }
        if self.depth > 0 {
            self.current.push(ch);
            match ch {
                '"' => self.in_string = true,
                '{' | '[' => self.depth += 1,
                '}' | ']' => {
                    self.depth -= 1;
                    if self.depth == 0 {
                        // 复合元素闭合：立即产出，后续只能跟逗号或右方括号
                        self.closed = true;
                        return Ok(Some(std::mem::take(&mut self.current)));
                    }
                }
                _ => {}
            }
            return Ok(None);
        }
        // depth == 0 且刚产出一个复合元素：等待分隔符
        if self.closed {
            return match ch {
                ',' => {
                    self.closed = false;
                    Ok(None)
                }
                ']' => {
                    self.finished = true;
                    Ok(None)
                }
                c if c.is_whitespace() => Ok(None),
                _ => Err(OxiError::Validation("JSON 数组元素缺少逗号分隔".into())),
            };
        }
        match ch {
            ']' => {
                if self.current.trim().is_empty() {
                    if self.just_opened {
                        // 空数组 []
                        self.finished = true;
                        return Ok(None);
                    }
                    return Err(OxiError::Validation("JSON 数组存在空元素".into()));
                }
                // 标量元素直接以右方括号收尾
                self.finished = true;
                Ok(Some(std::mem::take(&mut self.current)))
            }
            ',' => {
                let element = std::mem::take(&mut self.current);
                if element.trim().is_empty() {
                    return Err(OxiError::Validation("JSON 数组存在空元素".into()));
                }
                Ok(Some(element))
            }
            '{' | '[' => {
                self.current.push(ch);
                self.depth = 1;
                self.just_opened = false;
                Ok(None)
            }
            '"' => {
                self.current.push(ch);
                self.in_string = true;
                self.just_opened = false;
                Ok(None)
            }
            c if c.is_whitespace() => {
                if !self.current.is_empty() {
                    self.current.push(c);
                }
                Ok(None)
            }
            c => {
                self.current.push(c);
                self.just_opened = false;
                Ok(None)
            }
        }
    }
}

enum JsonStreamMode {
    Array {
        lines: EncodedLines,
        splitter: JsonArraySplitter,
        index: usize,
    },
    Ndjson {
        lines: EncodedLines,
        line_no: usize,
    },
}

/// JSON 对象流：`is_array=true` 流式切分 `[{...}, ...]`，否则逐行读取 NDJSON。
pub(crate) struct JsonObjectStream {
    mode: JsonStreamMode,
}

impl JsonObjectStream {
    pub(crate) fn open(path: &Path, is_array: bool) -> OxiResult<Self> {
        let (lines, _encoding) = EncodedLines::open_path(path)?;
        let mode = if is_array {
            JsonStreamMode::Array {
                lines,
                splitter: JsonArraySplitter::new(),
                index: 0,
            }
        } else {
            JsonStreamMode::Ndjson { lines, line_no: 0 }
        };
        Ok(Self { mode })
    }

    /// 读取下一个 JSON 对象；文件结束返回 `None`。
    pub(crate) fn next_object(&mut self) -> OxiResult<Option<serde_json::Map<String, JsonValue>>> {
        match &mut self.mode {
            JsonStreamMode::Ndjson { lines, line_no } => loop {
                let Some(line) = lines.next_line()? else {
                    return Ok(None);
                };
                *line_no += 1;
                let trimmed = line.trim_start_matches('\u{feff}').trim();
                if trimmed.is_empty() {
                    continue;
                }
                let val: JsonValue = serde_json::from_str(trimmed).map_err(|e| {
                    OxiError::Validation(format!("NDJSON 第 {} 行解析失败: {e}", *line_no))
                })?;
                let obj = val.as_object().cloned().ok_or_else(|| {
                    OxiError::Validation(format!("NDJSON 第 {} 行不是 JSON 对象", *line_no))
                })?;
                return Ok(Some(obj));
            },
            JsonStreamMode::Array {
                lines,
                splitter,
                index,
            } => loop {
                let ch = if let Some(c) = splitter.pending.pop_front() {
                    c
                } else {
                    match lines.next_line()? {
                        Some(line) => {
                            splitter.pending.extend(line.chars());
                            continue;
                        }
                        None => {
                            if !splitter.started {
                                return Ok(None);
                            }
                            if !splitter.finished {
                                return Err(OxiError::Validation(if splitter.depth > 0 {
                                    format!("JSON 数组第 {} 项解析失败: 元素未闭合", *index + 1)
                                } else {
                                    "JSON 解析失败: 数组缺少结束符 `]`".into()
                                }));
                            }
                            return Ok(None);
                        }
                    }
                };
                if let Some(element) = splitter.feed(ch)? {
                    *index += 1;
                    let val: JsonValue = serde_json::from_str(&element).map_err(|e| {
                        OxiError::Validation(format!("JSON 数组第 {} 项解析失败: {e}", *index))
                    })?;
                    return match val {
                        JsonValue::Object(obj) => Ok(Some(obj)),
                        _ => Err(OxiError::Validation(format!(
                            "JSON 数组第 {} 项不是对象（不支持导入标量数组）",
                            *index
                        ))),
                    };
                }
            },
        }
    }
}

/// 将 SQLite 单元格值转换为 JSON 值（BLOB 仅输出字节数占位）。
pub(crate) fn sqlite_ref_to_json(v: rusqlite::types::ValueRef<'_>) -> JsonValue {
    match v {
        rusqlite::types::ValueRef::Null => JsonValue::Null,
        rusqlite::types::ValueRef::Integer(i) => JsonValue::from(i),
        rusqlite::types::ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        rusqlite::types::ValueRef::Text(bytes) => {
            JsonValue::String(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Blob(bytes) => {
            JsonValue::String(format!("<BLOB {} bytes>", bytes.len()))
        }
    }
}

/// 采样文本行推断列 SQL 类型（前 200 个非空值）。
pub(crate) fn infer_text_column_sql_type(rows: &[Vec<String>], col_idx: usize) -> &'static str {
    let mut seen_non_empty = false;
    let mut all_int = true;
    let mut all_real = true;

    for row in rows.iter().take(200) {
        let cell = row.get(col_idx).map(String::as_str).unwrap_or("").trim();
        if cell.is_empty() {
            continue;
        }
        seen_non_empty = true;
        if cell.parse::<i64>().is_err() {
            all_int = false;
        }
        if cell.parse::<f64>().is_err() {
            all_real = false;
            break;
        }
    }

    if !seen_non_empty {
        "TEXT"
    } else if all_int {
        "INTEGER"
    } else if all_real {
        "REAL"
    } else {
        "TEXT"
    }
}

/// 按列 SQL 类型把文本单元格解析为 SQLite 值（空串统一为 NULL）。
pub(crate) fn parse_text_cell_for_type(raw: &str, sql_type: &str) -> SqliteValue {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return SqliteValue::Null;
    }
    match sql_type {
        "INTEGER" => trimmed
            .parse::<i64>()
            .map(SqliteValue::Integer)
            .unwrap_or_else(|_| SqliteValue::Text(raw.to_string())),
        "REAL" => trimmed
            .parse::<f64>()
            .map(SqliteValue::Real)
            .unwrap_or_else(|_| SqliteValue::Text(raw.to_string())),
        _ => SqliteValue::Text(raw.to_string()),
    }
}

/// 采样 JSON 对象推断某字段 SQL 类型。
pub(crate) fn infer_json_column_sql_type(
    objects: &[serde_json::Map<String, JsonValue>],
    key: &str,
) -> &'static str {
    let mut seen = false;
    let mut all_int = true;

    for obj in objects.iter().take(200) {
        match obj.get(key) {
            None | Some(JsonValue::Null) => {}
            Some(JsonValue::Bool(_)) => {
                seen = true;
            }
            Some(JsonValue::Number(n)) => {
                seen = true;
                if n.as_i64().is_none() {
                    all_int = false;
                }
            }
            _ => {
                return "TEXT";
            }
        }
    }

    if !seen {
        "TEXT"
    } else if all_int {
        "INTEGER"
    } else {
        "REAL"
    }
}

/// 按列索引采样行数据推断 SQL 类型（用于 XLSX 等已展开为二维行的来源）。
pub(crate) fn infer_json_values_column_sql_type(
    rows: &[Vec<JsonValue>],
    col_idx: usize,
) -> &'static str {
    let mut seen = false;
    let mut all_int = true;
    for row in rows.iter().take(200) {
        match row.get(col_idx) {
            None | Some(JsonValue::Null) => {}
            Some(JsonValue::Bool(_)) => seen = true,
            Some(JsonValue::Number(n)) => {
                seen = true;
                if n.as_i64().is_none() {
                    all_int = false;
                }
            }
            _ => return "TEXT",
        }
    }
    if !seen {
        "TEXT"
    } else if all_int {
        "INTEGER"
    } else {
        "REAL"
    }
}

/// 把 JSON 值转换为 SQLite 内存表值（对象/数组以 JSON 文本存储）。
pub(crate) fn json_cell_to_sqlite(val: Option<&JsonValue>) -> SqliteValue {
    match val {
        None | Some(JsonValue::Null) => SqliteValue::Null,
        Some(JsonValue::Bool(b)) => SqliteValue::Integer(if *b { 1 } else { 0 }),
        Some(JsonValue::Number(n)) => {
            if let Some(i) = n.as_i64() {
                SqliteValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqliteValue::Real(f)
            } else {
                SqliteValue::Text(n.to_string())
            }
        }
        Some(JsonValue::String(s)) => SqliteValue::Text(s.clone()),
        Some(other) => SqliteValue::Text(other.to_string()),
    }
}

#[cfg(test)]
#[path = "local_files_tests.rs"]
mod tests;
