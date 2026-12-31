//! SQL Server 结果集与受影响行数归集（独立模块，避免撑大 `sqlserver.rs`）。
//!
//! - `MssqlResultCollector` 以每次 `QueryItem::Metadata` 为新结果集边界重置列名/行缓冲，
//!   避免多语句返回多个结果集时把后续结果集的行混进首结果集表头；
//! - `MssqlResultTracker` 消费同一次 TDS token 流（Metadata / Row / RowsAffected）：
//!   不使用任何拆段重放，完整保留 T-SQL 批次作用域（`SCOPE_IDENTITY()`、变量、临时表、TRY/CATCH）；
//!   - 无结果集的 Done 行数一律计为受影响行数（纯写 / DDL / 列名为 output 的写入）；
//!   - 带结果集的 Done 行数通过 SQL 语句序列判定：`SELECT` 等查询行数不计入受影响行数，
//!     `INSERT/UPDATE/DELETE/MERGE ... OUTPUT` 的行数同时计为受影响行数。

use std::collections::VecDeque;

use serde_json::Value as JsonValue;

/// 单次查询最大预览行数。
pub(crate) const MAX_PREVIEW_ROWS: usize = 2000;

/// SQL Server 结果集归集器：每次出现新元数据即开启新结果集（最终保留最后一个结果集）。
#[derive(Debug, Default)]
pub(crate) struct MssqlResultCollector {
    columns: Vec<String>,
    rows: Vec<Vec<JsonValue>>,
    truncated: bool,
}

impl MssqlResultCollector {
    /// 以新结果集的列名重置边界，清空上一结果集的行与截断标记。
    pub(crate) fn start_result_set(&mut self, columns: Vec<String>) {
        self.columns = columns;
        self.rows.clear();
        self.truncated = false;
    }

    /// 追加一行数据；超过预览上限时仅置截断标记，不再收集后续行。
    pub(crate) fn push_row(&mut self, row: Vec<JsonValue>) {
        if self.rows.len() < MAX_PREVIEW_ROWS {
            self.rows.push(row);
        } else {
            self.truncated = true;
        }
    }

    /// 产出最终结果集 `(columns, rows, truncated)`。
    pub(crate) fn finish(self) -> (Vec<String>, Vec<Vec<JsonValue>>, bool) {
        (self.columns, self.rows, self.truncated)
    }
}

/// 将空白列名补位为 `col_N`（保持与既有 SQL Server 驱动输出一致）。
pub(crate) fn normalize_mssql_columns(raw: &[String]) -> Vec<String> {
    raw.iter()
        .enumerate()
        .map(|(i, n)| {
            if n.is_empty() {
                format!("col_{}", i + 1)
            } else {
                n.clone()
            }
        })
        .collect()
}

/// 会向客户端返回结果集的语句类型（用于区分 Done 行数是 SELECT 行数还是 DML OUTPUT 受影响行数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RowStmtKind {
    /// SELECT / VALUES / EXEC / DBCC / 裸存储过程调用等：Done 行数是返回行数，不计入 affected_rows。
    RowQuery,
    /// `INSERT/UPDATE/DELETE/MERGE ... OUTPUT ...`：同时返回行且 Done 行数是受影响行数。
    OutputDml,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokKind {
    /// 关键字/标识符（统一大写存储；`@x` / `#t` / `$action` 保留前缀）。
    Word(String),
    Semicolon,
    /// 字符串、引号标识符、方括号标识符、括号、运算符等非单词 token。
    Other(String),
}

#[derive(Debug, Clone)]
struct Tok {
    kind: TokKind,
    /// 该 token 所在括号深度（`(` 与 `)` 记为外层深度）。
    depth: usize,
}

fn is_word_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || matches!(ch, '_' | '@' | '#' | '$')
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '@' | '#' | '$')
}

fn skip_quoted(chars: &[char], start: usize, quote: char) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if chars[i] == quote {
            if chars.get(i + 1) == Some(&quote) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    i
}

fn skip_bracket_ident(chars: &[char], start: usize) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if chars[i] == ']' {
            if chars.get(i + 1) == Some(&']') {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    i
}

fn skip_block_comment(chars: &[char], start: usize) -> usize {
    let mut depth = 1usize;
    let mut i = start + 2;
    while i < chars.len() && depth > 0 {
        if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
            depth += 1;
            i += 2;
        } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

/// 词法切分 T-SQL：跳过空白 / 行注释 / 嵌套块注释，字符串与引号标识符整体成 token。
fn tokenize(sql: &str) -> Vec<Tok> {
    let chars: Vec<char> = sql.chars().collect();
    let len = chars.len();
    let mut toks = Vec::new();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < len {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if ch.is_whitespace() {
            i += 1;
        } else if ch == '-' && next == Some('-') {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && next == Some('*') {
            i = skip_block_comment(&chars, i);
        } else if ch == '\'' || ch == '"' {
            let end = skip_quoted(&chars, i, ch).min(len);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end].iter().collect()),
                depth,
            });
            i = end;
        } else if ch == '[' {
            let end = skip_bracket_ident(&chars, i).min(len);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end].iter().collect()),
                depth,
            });
            i = end;
        } else if ch == ';' {
            toks.push(Tok {
                kind: TokKind::Semicolon,
                depth,
            });
            i += 1;
        } else if ch == '(' {
            toks.push(Tok {
                kind: TokKind::Other("(".into()),
                depth,
            });
            depth += 1;
            i += 1;
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            toks.push(Tok {
                kind: TokKind::Other(")".into()),
                depth,
            });
            i += 1;
        } else if is_word_start(ch) {
            let start = i;
            i += 1;
            while i < len && is_word_char(chars[i]) {
                i += 1;
            }
            let text: String = chars[start..i]
                .iter()
                .collect::<String>()
                .to_ascii_uppercase();
            toks.push(Tok {
                kind: TokKind::Word(text),
                depth,
            });
        } else {
            toks.push(Tok {
                kind: TokKind::Other(ch.to_string()),
                depth,
            });
            i += 1;
        }
    }
    toks
}

/// `OUTPUT` 之后若为这些操作符/子句关键字，说明它是列名而非 DML 的 OUTPUT 子句。
const OUTPUT_OPERATOR_WORDS: &[&str] = &[
    "IN", "LIKE", "BETWEEN", "IS", "NOT", "AND", "OR", "NULL", "EXISTS", "CASE", "WHEN", "THEN",
    "ELSE", "END", "ASC", "DESC", "COLLATE", "ESCAPE", "SELECT", "VALUES", "SET", "WHERE", "FROM",
    "AS", "INTO",
];

/// 判断顶层 `OUTPUT` 是否为 DML 的 `OUTPUT` 子句（而非列名、`SET output = ...` 或 `output IN (...)`）。
fn is_output_clause(toks: &[Tok], i: usize) -> bool {
    if let Some(p) = i.checked_sub(1).and_then(|p| toks.get(p)) {
        match &p.kind {
            TokKind::Word(w) if w == "SET" => return false,
            TokKind::Other(t) if matches!(t.as_str(), "," | "=" | "." | "(") => return false,
            _ => {}
        }
    }
    let Some(next) = toks.get(i + 1) else {
        return false;
    };
    match &next.kind {
        TokKind::Word(w) if matches!(w.as_str(), "INSERTED" | "DELETED" | "$ACTION") => true,
        TokKind::Word(w) if !OUTPUT_OPERATOR_WORDS.contains(&w.as_str()) => {
            matches!(toks.get(i + 2), Some(Tok { kind: TokKind::Other(t), .. }) if t == "(")
        }
        TokKind::Other(t) => matches!(t.as_str(), "*" | "("),
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Head {
    #[default]
    None,
    Insert,
    Update,
    Delete,
    Merge,
    With,
    Ddl,
    Select,
    Other,
}

#[derive(Debug, Default)]
struct StmtScan {
    head: Head,
    output_pushed: bool,
    insert_src: bool,
    insert_values: bool,
    set_op_pending: bool,
    /// 仅批次开头或分号后为 true，用于识别省略 EXEC 的裸存储过程调用（如 `sp_who` / `dbo.usp_report`）。
    at_start: bool,
}

impl StmtScan {
    fn new_batch() -> Self {
        Self {
            at_start: true,
            ..Self::default()
        }
    }

    fn start_new(&mut self, head: Head) {
        self.head = head;
        self.output_pushed = false;
        self.insert_src = false;
        self.insert_values = false;
        self.set_op_pending = false;
        self.at_start = false;
    }
}

/// 依出现顺序列出批次中所有「会返回结果集」的语句类型（只关心 Metadata 后 Done 行的归属）。
pub(crate) fn row_statement_kinds(sql: &str) -> Vec<RowStmtKind> {
    let toks = tokenize(sql);
    let mut out = Vec::new();
    let mut scan = StmtScan::new_batch();
    for (i, tok) in toks.iter().enumerate() {
        if tok.depth != 0 {
            continue;
        }
        match &tok.kind {
            TokKind::Semicolon => scan = StmtScan::new_batch(),
            TokKind::Other(t) => {
                if scan.at_start && t == "(" {
                    out.push(RowStmtKind::RowQuery);
                    scan.start_new(Head::Select);
                }
            }
            TokKind::Word(w) => {
                match w.as_str() {
                    "SELECT" => {
                        if scan.set_op_pending {
                            scan.set_op_pending = false;
                        } else {
                            match scan.head {
                                Head::Insert if !scan.insert_src && !scan.insert_values => {
                                    scan.insert_src = true;
                                }
                                Head::Ddl => {}
                                _ => {
                                    out.push(RowStmtKind::RowQuery);
                                    scan.start_new(Head::Select);
                                }
                            }
                        }
                    }
                    "UNION" | "INTERSECT" | "EXCEPT" => scan.set_op_pending = true,
                    "ALL" | "DISTINCT" => {}
                    "INSERT" => {
                        if scan.head != Head::Merge {
                            scan.start_new(Head::Insert);
                        }
                    }
                    "UPDATE" => {
                        if scan.head != Head::Merge {
                            scan.start_new(Head::Update);
                        }
                    }
                    "DELETE" => {
                        if scan.head != Head::Merge {
                            scan.start_new(Head::Delete);
                        }
                    }
                    "SET" => {
                        // UPDATE ... SET 与 MERGE ... THEN UPDATE SET 属同一语句；仅独立 SET 语句重置状态
                        if !matches!(scan.head, Head::Update | Head::Merge) {
                            scan.start_new(Head::Other);
                        }
                    }
                    "MERGE" => scan.start_new(Head::Merge),
                    "WITH" => scan.start_new(Head::With),
                    "OUTPUT" => {
                        if matches!(
                            scan.head,
                            Head::Insert | Head::Update | Head::Delete | Head::Merge
                        ) && !scan.output_pushed
                            && is_output_clause(&toks, i)
                        {
                            out.push(RowStmtKind::OutputDml);
                            scan.output_pushed = true;
                        }
                    }
                    "VALUES" => match scan.head {
                        Head::Insert => scan.insert_values = true,
                        Head::None => {
                            out.push(RowStmtKind::RowQuery);
                            scan.start_new(Head::Select);
                        }
                        _ => {}
                    },
                    "EXEC" | "EXECUTE" => {
                        if scan.head == Head::Insert && !scan.insert_src && !scan.insert_values {
                            scan.insert_src = true;
                        } else {
                            out.push(RowStmtKind::RowQuery);
                            scan.start_new(Head::Select);
                        }
                    }
                    "DBCC" => {
                        out.push(RowStmtKind::RowQuery);
                        scan.start_new(Head::Select);
                    }
                    "CREATE" | "ALTER" => scan.start_new(Head::Ddl),
                    "DROP" | "TRUNCATE" | "USE" | "GRANT" | "REVOKE" | "DENY" | "COMMIT"
                    | "ROLLBACK" | "SAVE" | "PRINT" | "WAITFOR" | "BACKUP" | "RESTORE"
                    | "CHECKPOINT" | "RECONFIGURE" | "KILL" | "SHUTDOWN" | "ENABLE" | "DISABLE"
                    | "BULK" | "RAISERROR" | "THROW" | "RETURN" | "WRITETEXT" | "UPDATETEXT"
                    | "DECLARE" | "BEGIN" | "END" | "IF" | "ELSE" | "WHILE" | "TRY" | "CATCH"
                    | "GOTO" | "GO" => scan.start_new(Head::Other),
                    _ => {
                        // 省略 EXEC 的裸存储过程调用（`sp_who` / `dbo.usp_report`）保守视为查询
                        if scan.at_start && !w.starts_with('@') && !w.starts_with('#') {
                            out.push(RowStmtKind::RowQuery);
                            scan.start_new(Head::Select);
                        }
                    }
                }
                scan.at_start = false;
            }
        }
    }
    out
}

/// 同一次 TDS token 流的结果集 + 受影响行数归集器。
#[derive(Debug)]
pub(crate) struct MssqlResultTracker {
    collector: MssqlResultCollector,
    affected_rows: u64,
    row_kinds: VecDeque<RowStmtKind>,
    saw_result_since_done: bool,
}

impl MssqlResultTracker {
    pub(crate) fn new(sql: &str) -> Self {
        Self {
            collector: MssqlResultCollector::default(),
            affected_rows: 0,
            row_kinds: row_statement_kinds(sql).into(),
            saw_result_since_done: false,
        }
    }

    pub(crate) fn on_metadata(&mut self, columns: Vec<String>) {
        self.collector.start_result_set(columns);
        self.saw_result_since_done = true;
    }

    pub(crate) fn on_row(&mut self, row: Vec<JsonValue>) {
        self.collector.push_row(row);
        self.saw_result_since_done = true;
    }

    /// 处理 Done token 报告的行数：无结果集的语句直接累计；带结果集的语句按语句类型区分
    /// SELECT 返回行数（忽略）与 DML `OUTPUT` 受影响行数（累计）。
    pub(crate) fn on_rows_affected(&mut self, rows: u64) {
        if self.saw_result_since_done {
            if self.row_kinds.pop_front() == Some(RowStmtKind::OutputDml) {
                self.affected_rows = self.affected_rows.saturating_add(rows);
            }
        } else {
            self.affected_rows = self.affected_rows.saturating_add(rows);
        }
        self.saw_result_since_done = false;
    }

    /// 产出最终 `(columns, rows, truncated, affected_rows)`。
    pub(crate) fn finish(self) -> (Vec<String>, Vec<Vec<JsonValue>>, bool, u64) {
        let (columns, rows, truncated) = self.collector.finish();
        (columns, rows, truncated, self.affected_rows)
    }
}

/// 流式导出遇到新结果集元数据时的处理决策。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MssqlExportMetadataAction {
    /// 尚未向 sink 发出列头：用新结果集列名替换（覆盖零行首结果集场景）。
    ReplaceColumns,
    /// 已向 sink 发出列头：拒绝多结果集导出，避免把后续结果集的行混进旧列头。
    RejectMultiResult,
}

/// 判断流式导出遇到新 `Metadata` 时是否必须拒绝（已输出列头后再出现结果集）。
pub(crate) fn mssql_export_on_metadata(columns_emitted: bool) -> MssqlExportMetadataAction {
    if columns_emitted {
        MssqlExportMetadataAction::RejectMultiResult
    } else {
        MssqlExportMetadataAction::ReplaceColumns
    }
}
