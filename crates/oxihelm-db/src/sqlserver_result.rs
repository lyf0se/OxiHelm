//! SQL Server 结果集与受影响行数归集（独立模块，避免撑大 `sqlserver.rs`）。
//!
//! - `MssqlResultCollector` 以每次 `QueryItem::Metadata` 为新结果集边界重置列名/行缓冲，
//!   避免多语句返回多个结果集时把后续结果集的行混进首结果集表头；
//! - `MssqlResultTracker` 消费同一次 TDS token 流（Metadata / Row / RowsAffected），与
//!   `statement_kinds` 词法解析出的语句序列按序对齐：
//!   - `Write`（INSERT/UPDATE/DELETE/MERGE/DDL）：Done 行数计为受影响行数；
//!   - `OutputDml`（DML + 客户端 `OUTPUT` 子句）：同时返回行，Done 行数也计为受影响行数；
//!   - `RowQuery`（SELECT/VALUES/EXEC/DBCC/裸过程调用/`SELECT @x=1` 赋值）：Done 行数不计入；
//!   - `NoCount`（SET/DECLARE/PRINT/事务控制等）：Done 行数不计入；
//!   - `OUTPUT ... INTO @表变量` 不向客户端返回行，按普通 `Write` 处理；
//!   - `TRY/CATCH` 中 `CATCH` 分支语句不进入静态队列（成功路径下不执行），避免错位。

use std::collections::VecDeque;

use serde_json::Value as JsonValue;

use crate::sqlserver_lex::{tokenize, Tok, TokKind};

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

/// 单条可执行语句的 Done 行数归属类别。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StmtKind {
    /// SELECT / VALUES / EXEC / DBCC / 裸存储过程调用：结果行返回客户端，Done 行数不计入受影响行数。
    RowQuery,
    /// DML + 客户端 `OUTPUT` 子句：既返回结果行，Done 行数也计为受影响行数。
    OutputDml,
    /// 纯写 / DDL（含列名为 output 的写入与 `OUTPUT ... INTO`）：Done 行数计为受影响行数。
    Write,
    /// SET / DECLARE / PRINT / 事务控制等无结果集且行数不代表数据变更的语句。
    NoCount,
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

/// 判断 `OUTPUT` 子句是否真正向客户端返回结果集：`OUTPUT ... INTO @表变量` 仅写入表变量，不返回行。
fn output_returns_to_client(toks: &[Tok], i: usize) -> bool {
    if !is_output_clause(toks, i) {
        return false;
    }
    for tok in toks.iter().skip(i + 1) {
        if tok.depth != 0 {
            continue;
        }
        match &tok.kind {
            TokKind::Word(w) if w == "INTO" => return false,
            TokKind::Word(w)
                if matches!(
                    w.as_str(),
                    "VALUES" | "WHERE" | "FROM" | "SELECT" | "WHEN" | "OPTION"
                ) =>
            {
                return true;
            }
            TokKind::Semicolon => break,
            _ => {}
        }
    }
    true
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

/// 动态控制流/权限语句自身的语句体（WHILE 循环体、ELSE 分支、GRANT 等）跳过区间：
/// 这些语句是否执行取决于运行时，不能进入静态语句队列，否则会伪造精确 affected_rows。
#[derive(Debug, Clone, Copy)]
struct SkipBody {
    seen_begin: bool,
    depth: u32,
}

impl SkipBody {
    fn new() -> Self {
        Self {
            seen_begin: false,
            depth: 0,
        }
    }
}

#[derive(Debug, Default)]
struct StmtScan {
    head: Head,
    /// 当前语句在结果队列中的下标（便于检测 OUTPUT 子句后由 Write 升级为 OutputDml）。
    current_index: Option<usize>,
    insert_src: bool,
    insert_values: bool,
    set_op_pending: bool,
    /// 仅批次开头或分号后为 true，用于识别省略 EXEC 的裸存储过程调用。
    at_start: bool,
    output_seen: bool,
    /// 处于 BEGIN CATCH ... END CATCH 分支内（静态队列不纳入该分支语句）。
    in_catch: bool,
    pending_begin: bool,
    pending_end: bool,
    skip_body: Option<SkipBody>,
    /// CASE ... WHEN ... THEN ... ELSE ... END 表达式嵌套深度（其中的 ELSE 不是控制流分支）
    case_depth: u32,
    /// DDL 主体括号是否已闭合（用于识别 `CREATE TABLE t(a int)` 后无分号的下一语句）
    ddl_closed: bool,
}

impl StmtScan {
    fn new_batch() -> Self {
        Self {
            at_start: true,
            ..Self::default()
        }
    }

    /// 结束当前语句（保留 TRY/CATCH 状态），用于分号。
    fn reset_statement(&mut self) {
        self.head = Head::None;
        self.current_index = None;
        self.insert_src = false;
        self.insert_values = false;
        self.set_op_pending = false;
        self.output_seen = false;
        self.at_start = true;
        self.pending_begin = false;
        self.pending_end = false;
        self.case_depth = 0;
        self.ddl_closed = false;
    }

    fn start_new(&mut self, head: Head) {
        self.reset_statement();
        self.head = head;
        self.at_start = false;
    }
}

/// DDL 括号闭合后可以无分号直接开始的新语句关键字（避免把后续语句当作 DDL 语句体吞掉）。
fn resumes_after_ddl(w: &str) -> bool {
    matches!(
        w,
        "INSERT"
            | "UPDATE"
            | "DELETE"
            | "MERGE"
            | "SELECT"
            | "WITH"
            | "EXEC"
            | "EXECUTE"
            | "DBCC"
            | "CREATE"
            | "ALTER"
            | "DROP"
            | "TRUNCATE"
            | "GRANT"
            | "REVOKE"
            | "DENY"
            | "DECLARE"
            | "SET"
            | "PRINT"
            | "BEGIN"
            | "IF"
            | "WHILE"
            | "USE"
            | "COMMIT"
            | "ROLLBACK"
    )
}

fn record_stmt(out: &mut Vec<StmtKind>, scan: &mut StmtScan, kind: StmtKind) {
    if scan.in_catch {
        scan.current_index = None;
    } else {
        out.push(kind);
        scan.current_index = Some(out.len() - 1);
    }
}

/// 依出现顺序列出批次中每条可执行语句的 Done 行数归属类别（供 `MssqlResultTracker` 按序对齐）。
pub(crate) fn statement_kinds(sql: &str) -> Vec<StmtKind> {
    let toks = tokenize(sql);
    let mut out = Vec::new();
    let mut scan = StmtScan::new_batch();
    for (i, tok) in toks.iter().enumerate() {
        if tok.depth != 0 {
            continue;
        }
        // 处于 WHILE 循环体 / ELSE 分支 / GRANT 等跳过区间：只识别区间终点
        if let Some(mut skip) = scan.skip_body {
            match &tok.kind {
                TokKind::Semicolon if !skip.seen_begin => {
                    scan.skip_body = None;
                    scan.reset_statement();
                }
                TokKind::Word(w) if w == "BEGIN" => {
                    skip.seen_begin = true;
                    skip.depth = skip.depth.saturating_add(1);
                    scan.skip_body = Some(skip);
                }
                TokKind::Word(w) if w == "END" && skip.seen_begin => {
                    skip.depth = skip.depth.saturating_sub(1);
                    if skip.depth == 0 {
                        scan.skip_body = None;
                        scan.reset_statement();
                    } else {
                        scan.skip_body = Some(skip);
                    }
                }
                _ => {}
            }
            continue;
        }
        match &tok.kind {
            TokKind::Semicolon => scan.reset_statement(),
            TokKind::Other(t) => {
                if scan.head == Head::Ddl && t == ")" {
                    scan.ddl_closed = true;
                } else if scan.at_start && (t == "(" || t.starts_with('[') || t.starts_with('"')) {
                    scan.start_new(Head::Select);
                    record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
                }
                scan.at_start = false;
            }
            TokKind::Word(w) => {
                // CASE 表达式内的 WHEN/THEN/ELSE/END 不是控制流语句关键字
                if w == "CASE" {
                    scan.case_depth = scan.case_depth.saturating_add(1);
                    scan.at_start = false;
                    continue;
                }
                if scan.case_depth > 0 {
                    if w == "END" {
                        scan.case_depth = scan.case_depth.saturating_sub(1);
                    }
                    scan.at_start = false;
                    continue;
                }
                // DDL 语句体内部的 INSERT/UPDATE/SELECT/ALTER 等关键字（如 CREATE OR ALTER VIEW、
                // CREATE TRIGGER ... FOR INSERT）不是独立语句，忽略到分号/GO 或 DDL 主体括号闭合后的新语句为止
                if scan.head == Head::Ddl && w != "GO" {
                    if scan.ddl_closed && resumes_after_ddl(w) {
                        scan.head = Head::None;
                        scan.ddl_closed = false;
                    } else {
                        continue;
                    }
                }
                // TRY / CATCH 分支边界（BEGIN TRY / END TRY / BEGIN CATCH / END CATCH）
                if scan.pending_end && w == "CATCH" {
                    scan.in_catch = false;
                    scan.pending_end = false;
                    scan.start_new(Head::Other);
                    continue;
                }
                if scan.pending_end && w == "TRY" {
                    scan.pending_end = false;
                    scan.start_new(Head::Other);
                    continue;
                }
                if scan.pending_begin && w == "TRY" {
                    scan.pending_begin = false;
                    scan.start_new(Head::Other);
                    continue;
                }
                if scan.pending_begin && w == "CATCH" {
                    scan.pending_begin = false;
                    scan.in_catch = true;
                    scan.start_new(Head::Other);
                    continue;
                }
                scan.pending_begin = false;
                scan.pending_end = false;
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
                                    scan.start_new(Head::Select);
                                    record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
                                }
                            }
                        }
                    }
                    "UNION" | "INTERSECT" | "EXCEPT" => scan.set_op_pending = true,
                    "ALL" | "DISTINCT" => {}
                    "INSERT" => {
                        if scan.head != Head::Merge {
                            scan.start_new(Head::Insert);
                            record_stmt(&mut out, &mut scan, StmtKind::Write);
                        }
                    }
                    "UPDATE" | "DELETE" => {
                        if scan.head != Head::Merge {
                            let head = if w == "UPDATE" {
                                Head::Update
                            } else {
                                Head::Delete
                            };
                            scan.start_new(head);
                            record_stmt(&mut out, &mut scan, StmtKind::Write);
                        }
                    }
                    "MERGE" => {
                        scan.start_new(Head::Merge);
                        record_stmt(&mut out, &mut scan, StmtKind::Write);
                    }
                    "WITH" => {
                        // 表提示 `WITH (ROWLOCK)` / `WITH (NOLOCK)` 不是 CTE 起始
                        let is_table_hint = matches!(
                            toks.get(i + 1),
                            Some(Tok { kind: TokKind::Other(t), depth: 0 }) if t == "("
                        );
                        if !is_table_hint {
                            scan.start_new(Head::With);
                        }
                    }
                    "OUTPUT" => {
                        if matches!(
                            scan.head,
                            Head::Insert | Head::Update | Head::Delete | Head::Merge
                        ) && !scan.output_seen
                            && output_returns_to_client(&toks, i)
                        {
                            scan.output_seen = true;
                            if let Some(idx) = scan.current_index {
                                if !scan.in_catch {
                                    out[idx] = StmtKind::OutputDml;
                                }
                            }
                        }
                    }
                    "VALUES" => match scan.head {
                        Head::Insert => scan.insert_values = true,
                        Head::None => {
                            scan.start_new(Head::Select);
                            record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
                        }
                        _ => {}
                    },
                    "EXEC" | "EXECUTE" => {
                        if scan.head == Head::Insert && !scan.insert_src && !scan.insert_values {
                            scan.insert_src = true;
                        } else {
                            scan.start_new(Head::Select);
                            record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
                        }
                    }
                    "DBCC" => {
                        scan.start_new(Head::Select);
                        record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
                    }
                    "CREATE" | "ALTER" | "DROP" | "TRUNCATE" => {
                        scan.start_new(Head::Ddl);
                        record_stmt(&mut out, &mut scan, StmtKind::Write);
                    }
                    "GRANT" | "REVOKE" | "DENY" => {
                        scan.start_new(Head::Other);
                        record_stmt(&mut out, &mut scan, StmtKind::NoCount);
                        scan.skip_body = Some(SkipBody::new());
                    }
                    "SET" => {
                        if !matches!(scan.head, Head::Update | Head::Merge) {
                            scan.start_new(Head::Other);
                            record_stmt(&mut out, &mut scan, StmtKind::NoCount);
                        }
                    }
                    "DECLARE" | "USE" | "COMMIT" | "ROLLBACK" | "SAVE" | "PRINT" | "WAITFOR"
                    | "BACKUP" | "RESTORE" | "CHECKPOINT" | "RECONFIGURE" | "KILL" | "SHUTDOWN"
                    | "ENABLE" | "DISABLE" | "BULK" | "RAISERROR" | "THROW" | "RETURN"
                    | "WRITETEXT" | "UPDATETEXT" => {
                        scan.start_new(Head::Other);
                        record_stmt(&mut out, &mut scan, StmtKind::NoCount);
                    }
                    "BEGIN" => {
                        scan.start_new(Head::Other);
                        scan.pending_begin = true;
                    }
                    "END" => {
                        scan.start_new(Head::Other);
                        scan.pending_end = true;
                    }
                    "ELSE" => {
                        // ELSE 控制流分支是否执行取决于运行时，跳过不登记（CASE 内的 ELSE 已在上面拦截）
                        scan.start_new(Head::Other);
                        scan.skip_body = Some(SkipBody::new());
                    }
                    "IF" | "WHILE" | "TRY" | "CATCH" | "GOTO" | "GO" => {
                        scan.start_new(Head::Other);
                    }
                    _ => {
                        // 省略 EXEC 的裸存储过程调用（`sp_who` / `dbo.usp_report`）保守视为查询
                        if scan.at_start && !w.starts_with('@') && !w.starts_with('#') {
                            scan.start_new(Head::Select);
                            record_stmt(&mut out, &mut scan, StmtKind::RowQuery);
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
    kinds: VecDeque<StmtKind>,
    saw_result_since_done: bool,
}

impl MssqlResultTracker {
    pub(crate) fn new(sql: &str) -> Self {
        Self {
            collector: MssqlResultCollector::default(),
            affected_rows: 0,
            kinds: statement_kinds(sql).into(),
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

    /// 处理 Done token 报告的行数：按语句类别只累计 Write / OutputDml，
    /// SELECT/SET/DECLARE 等语句的 Done 行数不计入受影响行数。
    ///
    /// 同时用「该 Done 之前是否收到过 Metadata/Row」校验观测类别与静态期望是否一致；
    /// 动态控制流（IF/CATCH/循环）导致错位时宁可不计数，也不伪造精确 affected_rows。
    pub(crate) fn on_rows_affected(&mut self, rows: u64) {
        let produced_result = self.saw_result_since_done;
        self.saw_result_since_done = false;
        // 队列不匹配时推进队首（不阻塞后续语句），但本事件不计数，避免伪造受影响行数
        let Some(kind) = self.kinds.pop_front() else {
            return;
        };
        let expects_result = matches!(kind, StmtKind::RowQuery | StmtKind::OutputDml);
        if expects_result != produced_result {
            return;
        }
        if matches!(kind, StmtKind::Write | StmtKind::OutputDml) {
            self.affected_rows = self.affected_rows.saturating_add(rows);
        }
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
