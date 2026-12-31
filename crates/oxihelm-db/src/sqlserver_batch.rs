//! SQL Server 批次语句类型解析与动态执行路径判定（独立模块，避免撑大 `sqlserver_result.rs`）。
//!
//! 极小 exact 面收敛设计：只有「分号分隔的简单 INSERT/UPDATE/DELETE（可带 OUTPUT）+ 可选末尾唯一纯 SELECT」
//! 才参与精确 affected_rows 累计；凡包含任何 DDL、权限、控制流、EXEC/过程、SET、WAITFOR、无分号多语句、
//! MERGE、CTE 等语句的批次一律 `dynamic = true`，调用方直接放弃精确 affected_rows（返回 0），
//! 结果集仍完整保留、不阻塞队列。

use crate::sqlserver_lex::{tokenize, Tok, TokKind};

/// 极小 exact 面内仅允许的三类语句。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StmtKind {
    /// 纯 SELECT（仅允许单条或作为简单 DML 序列末尾的唯一一条）：Done 行数不计入 affected。
    RowQuery,
    /// INSERT/UPDATE/DELETE + 客户端 `OUTPUT` 子句：结果行与受影响行数同时保留。
    OutputDml,
    /// 纯 INSERT/UPDATE/DELETE（含 `OUTPUT ... INTO`）：Done 行数计入 affected。
    Write,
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

/// 顶层新语句起始关键字：在简单 DML/SELECT 段内出现即说明存在无分号多语句或非简单语句，整批判 dynamic。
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
            | "ELSE"
            | "WHILE"
            | "TRY"
            | "CATCH"
            | "BEGIN"
            | "END"
            | "GOTO"
            | "COMMIT"
            | "ROLLBACK"
            | "USE"
            | "VALUES"
            | "WAITFOR"
            | "SAVE"
            | "BACKUP"
            | "RESTORE"
            | "CHECKPOINT"
            | "RECONFIGURE"
            | "KILL"
            | "SHUTDOWN"
            | "ENABLE"
            | "DISABLE"
            | "BULK"
            | "RAISERROR"
            | "THROW"
            | "RETURN"
            | "WRITETEXT"
            | "UPDATETEXT"
    )
}

fn with_is_table_hint(top: &[&Tok], i: usize) -> bool {
    top.get(i + 1)
        .is_some_and(|tok| matches!(&tok.kind, TokKind::Other(t) if t == "("))
}

/// 纯 SELECT / VALUES 查询段：UNION 等集合运算符后的 SELECT 属同一语句，其余顶层语句关键字即无分号混排。
fn scan_select(top: &[&Tok], start: usize) -> Outcome {
    let mut set_op_pending = false;
    let mut case_depth = 0u32;
    let mut i = start + 1;
    while i < top.len() {
        if let Some(w) = word(top[i]) {
            if w == "CASE" {
                case_depth += 1;
                i += 1;
                continue;
            }
            if case_depth > 0 {
                if w == "END" {
                    case_depth -= 1;
                }
                i += 1;
                continue;
            }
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

/// 简单 INSERT / UPDATE / DELETE：识别客户端 OUTPUT 子句；出现任何额外语句关键字即判 dynamic。
fn scan_dml(top: &[&Tok], start: usize) -> Outcome {
    let first = word(top[start]).unwrap_or("");
    let is_insert = first == "INSERT";
    let mut output_seen = false;
    let mut insert_select_source = false;
    let mut insert_saw_values = false;
    let mut set_op_pending = false;
    let mut case_depth = 0u32;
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
            // CASE ... WHEN ... ELSE ... END 表达式内关键字（ELSE/END 等）属于当前简单 DML
            if w == "CASE" {
                case_depth += 1;
                i += 1;
                continue;
            }
            if case_depth > 0 {
                if w == "END" {
                    case_depth -= 1;
                }
                i += 1;
                continue;
            }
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
                "WITH" if with_is_table_hint(top, i) => {}
                // UPDATE ... SET 中的 SET 属于当前简单 DML 语句
                "SET" if first == "UPDATE" => {}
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

fn scan_one(top: &[&Tok], start: usize) -> Outcome {
    match &top[start].kind {
        TokKind::Other(t) if t == "(" => scan_select(top, start),
        TokKind::Word(w) => match w.as_str() {
            "SELECT" | "VALUES" => scan_select(top, start),
            "INSERT" | "UPDATE" | "DELETE" => scan_dml(top, start),
            // 其余一切（DDL、权限、控制流、EXEC/过程、SET/WAITFOR、MERGE、CTE、未知裸过程等）均放弃 exact
            _ => Outcome::dynamic_from(top.len(), None),
        },
        // 方括号/引号裸过程调用及其他符号开头一律视为动态
        _ => Outcome::dynamic_from(top.len(), None),
    }
}

fn analyze_segment(seg: &[Tok]) -> (Option<StmtKind>, bool) {
    let top: Vec<&Tok> = seg.iter().filter(|t| t.depth == 0).collect();
    if top.is_empty() {
        return (None, false);
    }
    let outcome = scan_one(&top, 0);
    if outcome.dynamic || outcome.next < top.len() {
        (outcome.kind, true)
    } else {
        (outcome.kind, false)
    }
}

/// 批次分析结果：静态语句类别序列（dynamic 时为空）+ 是否含动态/非简单路径。
pub(crate) struct BatchAnalysis {
    pub(crate) kinds: Vec<StmtKind>,
    pub(crate) dynamic: bool,
}

/// 分析整段 T-SQL 批处理：仅「分号分隔的简单 INSERT/UPDATE/DELETE（可带 OUTPUT）+ 可选末尾唯一纯 SELECT」
/// 视为静态精确批；其他一律 dynamic=true（调用方放弃精确 affected_rows）。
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
                let (kind, seg_dynamic) = analyze_segment(&toks[start..idx]);
                dynamic |= seg_dynamic;
                if let Some(k) = kind {
                    kinds.push(k);
                }
            }
            start = idx + 1;
        }
    }
    if !dynamic {
        let select_positions: Vec<usize> = kinds
            .iter()
            .enumerate()
            .filter(|(_, k)| **k == StmtKind::RowQuery)
            .map(|(i, _)| i)
            .collect();
        let valid_select = match select_positions.as_slice() {
            [] => true,
            [only] => *only + 1 == kinds.len(),
            _ => false,
        };
        if !valid_select || kinds.is_empty() {
            dynamic = true;
        }
    }
    if dynamic {
        kinds.clear();
    }
    BatchAnalysis { kinds, dynamic }
}

/// 仅返回静态语句类别序列（动态批次返回空，仅供测试观察）。
#[cfg(test)]
pub(crate) fn statement_kinds(sql: &str) -> Vec<StmtKind> {
    analyze_batch(sql).kinds
}
