//! SQL Server 批次语句类型解析与动态执行路径判定（独立模块，避免撑大 `sqlserver_result.rs`）。
//!
//! 保守策略：含 IF/ELSE、WHILE、TRY/CATCH、EXEC/裸过程调用、多结果集过程或无法确定的无分号混排的批次
//! 标记为 `dynamic = true`，调用方直接放弃精确 affected_rows（返回 0，仅完整保留结果集）；
//! 只有平坦静态批（分号分隔的 DML / DML+SELECT / OUTPUT / DDL / 权限与 SET 语句）才参与精确累计。

use crate::sqlserver_lex::{tokenize, Tok, TokKind};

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
fn is_output_clause(toks: &[&Tok], i: usize) -> bool {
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
        TokKind::Word(w) if !OUTPUT_OPERATOR_WORDS.contains(&w.as_str()) => toks
            .get(i + 2)
            .is_some_and(|tok| matches!(&tok.kind, TokKind::Other(t) if t == "(")),
        TokKind::Other(t) => matches!(t.as_str(), "*" | "("),
        _ => false,
    }
}

/// 判断 `OUTPUT` 子句是否真正向客户端返回结果集：`OUTPUT ... INTO @表变量` 仅写入表变量，不返回行。
fn output_returns_to_client(toks: &[&Tok], i: usize) -> bool {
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

/// 单条语句解析结果：类别、下一条语句在 top 中的起始下标、是否发现动态/歧义路径。
struct Outcome {
    kind: Option<StmtKind>,
    next: usize,
    dynamic: bool,
}

impl Outcome {
    fn ok(kind: StmtKind, next: usize) -> Self {
        Self {
            kind: Some(kind),
            next,
            dynamic: false,
        }
    }

    fn dynamic_from(next: usize, kind: Option<StmtKind>) -> Self {
        Self {
            kind,
            next,
            dynamic: true,
        }
    }
}

fn word(tok: &Tok) -> Option<&str> {
    match &tok.kind {
        TokKind::Word(w) => Some(w.as_str()),
        _ => None,
    }
}

/// 新语句起始关键字（用于识别无分号混排 / DDL 与权限语句后的后继语句）。
fn is_stmt_starter(w: &str) -> bool {
    matches!(
        w,
        "SELECT"
            | "INSERT"
            | "UPDATE"
            | "DELETE"
            | "MERGE"
            | "CREATE"
            | "ALTER"
            | "DROP"
            | "TRUNCATE"
            | "WITH"
            | "GRANT"
            | "REVOKE"
            | "DENY"
            | "DECLARE"
            | "SET"
            | "PRINT"
            | "EXEC"
            | "EXECUTE"
            | "DBCC"
            | "IF"
            | "WHILE"
            | "BEGIN"
            | "COMMIT"
            | "ROLLBACK"
            | "USE"
            | "VALUES"
    )
}

/// DDL 语句结束（括号闭合或 DROP/TRUNCATE 语法词之后）可无分号直接开始的新语句关键字。
fn resumes_after_ddl(w: &str) -> bool {
    is_stmt_starter(w) && !matches!(w, "IF" | "VALUES")
}

fn with_is_table_hint(top: &[&Tok], i: usize) -> bool {
    top.get(i + 1)
        .is_some_and(|tok| matches!(&tok.kind, TokKind::Other(t) if t == "("))
}

/// SELECT / VALUES / 括号查询表达式：扫描到同段内下一个新语句关键字即判定为无分号混排（动态）。
fn scan_select(top: &[&Tok], start: usize) -> Outcome {
    let mut set_op_pending = false;
    let mut i = start + 1;
    while i < top.len() {
        if let Some(w) = word(top[i]) {
            if matches!(w, "UNION" | "INTERSECT" | "EXCEPT") {
                set_op_pending = true;
                i += 1;
                continue;
            }
            if w == "SELECT" && set_op_pending {
                set_op_pending = false;
                i += 1;
                continue;
            }
            if w == "WITH" && with_is_table_hint(top, i) {
                i += 1;
                continue;
            }
            if is_stmt_starter(w) {
                return Outcome::dynamic_from(i, Some(StmtKind::RowQuery));
            }
        }
        i += 1;
    }
    Outcome::ok(StmtKind::RowQuery, top.len())
}

/// DML（INSERT/UPDATE/DELETE/MERGE）：识别客户端 OUTPUT 子句，并检测无分号后继语句（动态）。
fn scan_dml(top: &[&Tok], start: usize) -> Outcome {
    let first = word(top[start]).unwrap_or("");
    let is_insert = first == "INSERT";
    let is_merge = first == "MERGE";
    let mut output_seen = false;
    let mut insert_select_source = false;
    let mut insert_saw_values = false;
    let mut set_op_pending = false;
    let kind = |output_seen: bool| {
        if output_seen {
            StmtKind::OutputDml
        } else {
            StmtKind::Write
        }
    };
    let mut i = start + 1;
    while i < top.len() {
        if let Some(w) = word(top[i]) {
            match w {
                "OUTPUT" => {
                    if !output_seen && output_returns_to_client(top, i) {
                        output_seen = true;
                    }
                }
                "UNION" | "INTERSECT" | "EXCEPT" => set_op_pending = true,
                "VALUES" if is_insert => insert_saw_values = true,
                "SELECT" => {
                    if set_op_pending {
                        set_op_pending = false;
                    } else if is_insert && !insert_saw_values && !insert_select_source {
                        insert_select_source = true;
                    } else {
                        return Outcome::dynamic_from(i, Some(kind(output_seen)));
                    }
                }
                "INSERT" | "UPDATE" | "DELETE" | "MERGE" => {
                    if !is_merge {
                        return Outcome::dynamic_from(i, Some(kind(output_seen)));
                    }
                }
                "WITH" if with_is_table_hint(top, i) => {}
                // UPDATE ... SET / MERGE ... UPDATE SET 中的 SET 属于当前 DML 语句
                "SET" if first == "UPDATE" || is_merge => {}
                _ if is_stmt_starter(w) => {
                    return Outcome::dynamic_from(i, Some(kind(output_seen)));
                }
                _ => {}
            }
        }
        i += 1;
    }
    Outcome::ok(kind(output_seen), top.len())
}

/// 非括号型 DDL（ALTER TABLE ... ADD、ALTER DATABASE ... SET、CREATE ROLE 等）之后出现的
/// 明确新语句关键字：这些词不会作为无 AS 定义体 DDL 的语法出现在顶层，可安全切分后继语句。
fn is_ddl_successor(top: &[&Tok], i: usize) -> bool {
    let Some(w) = word(top[i]) else {
        return false;
    };
    match w {
        "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "GRANT" | "REVOKE" | "DENY"
        | "DECLARE" | "PRINT" | "EXEC" | "EXECUTE" | "DBCC" | "BEGIN" | "COMMIT" | "ROLLBACK"
        | "USE" | "IF" | "WHILE" | "CREATE" | "TRUNCATE" => true,
        "ALTER" => {
            // CREATE OR ALTER 中的 ALTER 属于 DDL 语法本身
            i.checked_sub(1).and_then(|p| word(top[p])) != Some("OR")
        }
        "DROP" => {
            // ALTER TABLE ... DROP COLUMN/CONSTRAINT 属语法；DROP TABLE/VIEW/... 才是后继语句
            matches!(
                top.get(i + 1).and_then(|t| word(t)),
                Some(
                    "TABLE"
                        | "VIEW"
                        | "DATABASE"
                        | "PROCEDURE"
                        | "PROC"
                        | "FUNCTION"
                        | "USER"
                        | "ROLE"
                        | "LOGIN"
                        | "SCHEMA"
                        | "TRIGGER"
                )
            )
        }
        _ => false,
    }
}

/// `AS` 后是否紧接定义体语句（CREATE VIEW ... AS SELECT / CREATE PROC ... AS BEGIN 等），
/// 区别于计算列 `AS (...)` 表达式。
fn as_starts_body(top: &[&Tok], i: usize) -> bool {
    matches!(
        top.get(i + 1).and_then(|t| word(t)),
        Some(
            "SELECT"
                | "WITH"
                | "BEGIN"
                | "DECLARE"
                | "SET"
                | "INSERT"
                | "UPDATE"
                | "DELETE"
                | "MERGE"
                | "EXEC"
                | "EXECUTE"
                | "IF"
                | "WHILE"
        )
    )
}

/// DDL（CREATE/ALTER/DROP/TRUNCATE）：
/// - DROP/TRUNCATE 与括号闭合的 CREATE/ALTER TABLE 后可按关键字恢复无分号后继语句；
/// - 非括号型 CREATE/ALTER（ALTER TABLE ... ADD、ALTER DATABASE ... SET、CREATE ROLE 等）
///   遇到明确的语句起始关键字（INSERT/UPDATE/SELECT/CREATE/...）即切分后继语句；
/// - CREATE VIEW/PROC/TRIGGER 的 AS 定义体包含真实语句且可能无分号，若定义体内再出现语句起始关键字
///   则无法可靠划定边界，整批判 dynamic（不得输出错误 exact 值）。
fn scan_ddl(top: &[&Tok], start: usize) -> Outcome {
    let first = word(top[start]).unwrap_or("");
    let drop_like = matches!(first, "DROP" | "TRUNCATE");
    let mut body_closed = false;
    let mut i = start + 1;
    while i < top.len() {
        match &top[i].kind {
            TokKind::Other(t) if t == ")" => body_closed = true,
            TokKind::Word(w) => {
                if !drop_like && w == "AS" && as_starts_body(top, i) {
                    let has_later_stmt = (i + 2..top.len()).any(|j| is_ddl_successor(top, j));
                    if has_later_stmt {
                        return Outcome::dynamic_from(top.len(), Some(StmtKind::Write));
                    }
                    return Outcome::ok(StmtKind::Write, top.len());
                }
                if drop_like && i > start + 1 && resumes_after_ddl(w) {
                    return Outcome::ok(StmtKind::Write, i);
                }
                if !drop_like && body_closed && resumes_after_ddl(w) {
                    return Outcome::ok(StmtKind::Write, i);
                }
                if !drop_like && i > start + 1 && is_ddl_successor(top, i) {
                    return Outcome::ok(StmtKind::Write, i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    Outcome::ok(StmtKind::Write, top.len())
}

/// 权限语句（GRANT/REVOKE/DENY）：权限词（INSERT/SELECT 等）不是独立语句；TO/FROM 主体列表后遇到
/// 新语句关键字时恢复识别无分号后继语句。主体可以是普通标识符，也可以是方括号/双引号标识符。
fn scan_privilege(top: &[&Tok], start: usize) -> Outcome {
    let mut seen_to = false;
    let mut seen_principal = false;
    let mut i = start + 1;
    while i < top.len() {
        match &top[i].kind {
            TokKind::Word(w) => {
                if !seen_to {
                    if matches!(w.as_str(), "TO" | "FROM") {
                        seen_to = true;
                    }
                } else if !seen_principal {
                    seen_principal = true;
                } else if matches!(w.as_str(), "WITH" | "ADMIN" | "OPTION" | "GRANT") {
                    // WITH GRANT OPTION / WITH ADMIN OPTION 属于权限语句尾部
                } else if resumes_after_ddl(w) {
                    return Outcome::ok(StmtKind::NoCount, i);
                }
            }
            TokKind::Other(t)
                if seen_to && !seen_principal && (t.starts_with('[') || t.starts_with('"')) =>
            {
                // [webapp] / "webapp" 等引用标识符主体
                seen_principal = true;
            }
            _ => {}
        }
        i += 1;
    }
    Outcome::ok(StmtKind::NoCount, top.len())
}

/// SET / DECLARE / PRINT 等无结果集语句：若同段内出现新语句关键字则判定为无分号混排（动态）。
fn scan_nocount(top: &[&Tok], start: usize) -> Outcome {
    let mut i = start + 1;
    while i < top.len() {
        if let Some(w) = word(top[i]) {
            if w == "WITH" && with_is_table_hint(top, i) {
                i += 1;
                continue;
            }
            if is_stmt_starter(w) {
                return Outcome::dynamic_from(i, Some(StmtKind::NoCount));
            }
        }
        i += 1;
    }
    Outcome::ok(StmtKind::NoCount, top.len())
}

/// WITH CTE：定位顶层主语句关键字（SELECT/DML），再按对应规则解析。
fn scan_with(top: &[&Tok], start: usize) -> Outcome {
    let mut i = start + 1;
    while i < top.len() {
        if let Some(w) = word(top[i]) {
            match w {
                "SELECT" => return scan_select(top, i),
                "INSERT" | "UPDATE" | "DELETE" | "MERGE" => return scan_dml(top, i),
                "EXEC" | "EXECUTE" | "DBCC" => return Outcome::dynamic_from(top.len(), None),
                _ => {}
            }
        }
        i += 1;
    }
    Outcome::dynamic_from(top.len(), None)
}

fn scan_one(top: &[&Tok], start: usize) -> Outcome {
    match &top[start].kind {
        TokKind::Other(t) if t == "(" => scan_select(top, start),
        TokKind::Other(t) if t.starts_with('[') || t.starts_with('"') => {
            // 方括号/引号开头的裸存储过程调用（[dbo].[usp]）
            Outcome::dynamic_from(top.len(), Some(StmtKind::RowQuery))
        }
        TokKind::Other(_) | TokKind::Semicolon => Outcome::ok(StmtKind::NoCount, start + 1),
        TokKind::Word(w) => match w.as_str() {
            "SELECT" | "VALUES" => scan_select(top, start),
            "INSERT" | "UPDATE" | "DELETE" | "MERGE" => scan_dml(top, start),
            "CREATE" | "ALTER" | "DROP" | "TRUNCATE" => scan_ddl(top, start),
            "GRANT" | "REVOKE" | "DENY" => scan_privilege(top, start),
            "SET" | "DECLARE" | "USE" | "PRINT" | "WAITFOR" | "BACKUP" | "RESTORE"
            | "CHECKPOINT" | "RECONFIGURE" | "KILL" | "SHUTDOWN" | "ENABLE" | "DISABLE"
            | "BULK" | "RAISERROR" | "THROW" | "RETURN" | "WRITETEXT" | "UPDATETEXT" | "SAVE" => {
                scan_nocount(top, start)
            }
            "WITH" => scan_with(top, start),
            // IF/ELSE/WHILE/TRY/CATCH/GOTO/BEGIN/END/EXEC/EXECUTE/DBCC 及未知裸过程名 → 动态批次
            _ => Outcome::dynamic_from(top.len(), None),
        },
    }
}

fn analyze_segment(seg: &[Tok], out: &mut Vec<StmtKind>) -> bool {
    let top: Vec<&Tok> = seg.iter().filter(|t| t.depth == 0).collect();
    let mut dynamic = false;
    let mut i = 0usize;
    while i < top.len() {
        let outcome = scan_one(&top, i);
        if let Some(kind) = outcome.kind {
            out.push(kind);
        }
        dynamic |= outcome.dynamic;
        i = outcome.next.max(i + 1);
    }
    dynamic
}

/// 批次分析结果：静态语句类别序列 + 是否含动态执行路径（dynamic 时调用方必须放弃精确 affected_rows）。
pub(crate) struct BatchAnalysis {
    pub(crate) kinds: Vec<StmtKind>,
    pub(crate) dynamic: bool,
}

/// 分析整段 T-SQL 批处理：先按顶层分号切分语句段，再逐段解析。
pub(crate) fn analyze_batch(sql: &str) -> BatchAnalysis {
    let toks = tokenize(sql);
    let mut kinds = Vec::new();
    let mut dynamic = false;
    let mut start = 0usize;
    for idx in 0..=toks.len() {
        let at_end = idx == toks.len();
        let at_semi =
            !at_end && toks[idx].depth == 0 && matches!(toks[idx].kind, TokKind::Semicolon);
        if at_end || at_semi {
            if start < idx {
                dynamic |= analyze_segment(&toks[start..idx], &mut kinds);
            }
            start = idx + 1;
        }
    }
    BatchAnalysis { kinds, dynamic }
}

/// 仅返回静态语句类别序列（动态批次时仅供调试/测试观察，不代表可精确累计 affected_rows）。
#[cfg(test)]
pub(crate) fn statement_kinds(sql: &str) -> Vec<StmtKind> {
    analyze_batch(sql).kinds
}
