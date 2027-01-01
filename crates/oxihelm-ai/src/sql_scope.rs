//! SQL 语句范围分类（读 / 写 / DDL），供 StatementTimeout 超时模型选择策略。
//!
//! - 读：`SELECT` / `WITH ... SELECT` / `SHOW` / `EXPLAIN`（非 ANALYZE）/ `COPY ... TO`；
//! - 写：`INSERT` / `UPDATE` / `DELETE` / `MERGE` / `SELECT ... INTO` / `COPY ... FROM` / `LOAD DATA`；
//! - DDL 与其它管理语句（`CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `GRANT` / `SET` / `CALL` / 事务控制等）：
//!   统一归入 `Ddl`，超时模型对其不设限。
//!
//! 解析失败时回退到按语句首关键字（及少量写关键字探测）分类；无法确认的语句保守归入 `Ddl`（不设限）。

use sqlparser::ast::{Query, SetExpr, Statement};
use sqlparser::parser::Parser;

/// 语句范围分类结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatementScope {
    /// 只读查询：默认 60 秒主动取消服务端执行。
    Read,
    /// 数据写入（DML）：默认不设限；设限时仅 detach，不强杀服务端。
    Write,
    /// DDL 与其它管理语句：不设限。
    Ddl,
}

impl StatementScope {
    fn rank(self) -> u8 {
        match self {
            StatementScope::Read => 0,
            StatementScope::Write => 1,
            StatementScope::Ddl => 2,
        }
    }

    fn max(self, other: Self) -> Self {
        if other.rank() > self.rank() {
            other
        } else {
            self
        }
    }
}

fn set_expr_scope(expr: &SetExpr) -> StatementScope {
    match expr {
        SetExpr::Select(select) => {
            if select.into.is_some() {
                StatementScope::Write
            } else {
                StatementScope::Read
            }
        }
        SetExpr::Query(query) => query_scope(query),
        SetExpr::SetOperation { left, right, .. } => {
            set_expr_scope(left).max(set_expr_scope(right))
        }
        SetExpr::Insert(_) | SetExpr::Update(_) => StatementScope::Write,
        _ => StatementScope::Read,
    }
}

fn query_scope(query: &Query) -> StatementScope {
    let mut scope = set_expr_scope(&query.body);
    if let Some(with) = &query.with {
        // 数据修改 CTE：WITH x AS (INSERT/UPDATE/DELETE ... RETURNING *) SELECT ...
        for cte in &with.cte_tables {
            scope = scope.max(query_scope(&cte.query));
        }
    }
    scope
}

fn classify_statement(stmt: &Statement) -> StatementScope {
    match stmt {
        Statement::Query(query) => query_scope(query),
        Statement::Insert(_)
        | Statement::Update { .. }
        | Statement::Delete(_)
        | Statement::Merge { .. }
        | Statement::LoadData { .. } => StatementScope::Write,
        Statement::Copy { to, .. } => {
            if *to {
                StatementScope::Read
            } else {
                StatementScope::Write
            }
        }
        Statement::Explain {
            analyze,
            statement,
            options,
            ..
        } => {
            let pg_option_analyze = options.as_ref().is_some_and(|opts| {
                opts.iter().any(|opt| {
                    opt.name.value.eq_ignore_ascii_case("analyze")
                        && crate::sql_risk::utility_arg_truthy(opt.arg.as_ref())
                })
            });
            if *analyze || pg_option_analyze {
                classify_statement(statement)
            } else {
                StatementScope::Read
            }
        }
        Statement::ExplainTable { .. }
        | Statement::ShowFunctions { .. }
        | Statement::ShowVariable { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowSchemas { .. }
        | Statement::ShowTables { .. }
        | Statement::ShowViews { .. }
        | Statement::ShowCollation { .. } => StatementScope::Read,
        Statement::Truncate { .. } => StatementScope::Ddl,
        _ => StatementScope::Ddl,
    }
}

/// 词法回退：提取整段 SQL 中所有未加引号的单词（大写，跳过字符串/引号标识符/注释）。
fn lex_words(sql: &str) -> Vec<String> {
    const MAX_WORDS: usize = 4096;
    let chars: Vec<char> = sql.chars().collect();
    let mut words = Vec::new();
    let mut i = 0;
    while i < chars.len() && words.len() < MAX_WORDS {
        let ch = chars[i];
        if ch == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            let mut depth = 1usize;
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
            continue;
        }
        if ch == '\'' || ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < chars.len() {
                if chars[i] == '\\' && quote == '\'' {
                    i += 2;
                    continue;
                }
                if chars[i] == quote {
                    if chars.get(i + 1) == Some(&quote) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$')
            {
                i += 1;
            }
            words.push(
                chars[start..i]
                    .iter()
                    .collect::<String>()
                    .to_ascii_uppercase(),
            );
            continue;
        }
        i += 1;
    }
    words
}

/// 按顶层分号切分多条语句（跳过字符串/引号标识符/注释内的分号）。
fn split_top_level_statements(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                current.push(chars[i]);
                i += 1;
            }
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            current.push(ch);
            current.push(chars[i + 1]);
            i += 2;
            let mut depth = 1usize;
            while i < chars.len() && depth > 0 {
                if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    depth += 1;
                    current.push(chars[i]);
                    current.push(chars[i + 1]);
                    i += 2;
                } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    current.push(chars[i]);
                    current.push(chars[i + 1]);
                    i += 2;
                } else {
                    current.push(chars[i]);
                    i += 1;
                }
            }
            continue;
        }
        if ch == '\'' || ch == '"' || ch == '`' {
            let quote = ch;
            current.push(ch);
            i += 1;
            while i < chars.len() {
                if chars[i] == '\\' && quote == '\'' {
                    current.push(chars[i]);
                    if i + 1 < chars.len() {
                        current.push(chars[i + 1]);
                    }
                    i += 2;
                    continue;
                }
                current.push(chars[i]);
                if chars[i] == quote {
                    if chars.get(i + 1) == Some(&quote) {
                        current.push(chars[i + 1]);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if ch == ';' {
            segments.push(current.clone());
            current.clear();
            i += 1;
            continue;
        }
        current.push(ch);
        i += 1;
    }
    if !current.trim().is_empty() {
        segments.push(current);
    }
    segments
}

const LEX_WRITE_KEYWORDS: &[&str] = &[
    "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "UPSERT", "COPY", "LOAD",
];
const LEX_DDL_KEYWORDS: &[&str] = &[
    "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE", "ATTACH", "DETACH",
    "PRAGMA", "VACUUM", "REINDEX", "CALL",
];

fn classify_lexical_segment(words: &[String]) -> StatementScope {
    let Some(first) = words.first().map(String::as_str) else {
        return StatementScope::Read;
    };
    let contains_any = |needles: &[&str]| words.iter().any(|w| needles.contains(&w.as_str()));
    match first {
        "SELECT" | "TABLE" | "VALUES" => {
            if contains_any(&["INTO"]) {
                StatementScope::Write
            } else {
                StatementScope::Read
            }
        }
        "WITH" => {
            if contains_any(LEX_DDL_KEYWORDS) {
                StatementScope::Ddl
            } else if contains_any(LEX_WRITE_KEYWORDS) {
                StatementScope::Write
            } else {
                StatementScope::Read
            }
        }
        "SHOW" | "DESCRIBE" | "DESC" => StatementScope::Read,
        "EXPLAIN" => {
            if let Some(pos) = words.iter().position(|w| w == "ANALYZE") {
                let rest = &words[pos + 1..];
                if rest.iter().any(|w| LEX_DDL_KEYWORDS.contains(&w.as_str())) {
                    return StatementScope::Ddl;
                }
                if rest
                    .iter()
                    .any(|w| LEX_WRITE_KEYWORDS.contains(&w.as_str()))
                {
                    return StatementScope::Write;
                }
                return StatementScope::Read;
            }
            StatementScope::Read
        }
        f if LEX_WRITE_KEYWORDS.contains(&f) => StatementScope::Write,
        f if LEX_DDL_KEYWORDS.contains(&f) => StatementScope::Ddl,
        _ => StatementScope::Ddl,
    }
}

/// 词法回退：解析失败时按每条语句的关键字保守分类（多条取最高级）。
fn classify_lexical(sql: &str) -> StatementScope {
    split_top_level_statements(sql)
        .iter()
        .map(|segment| classify_lexical_segment(&lex_words(segment)))
        .fold(StatementScope::Read, StatementScope::max)
}

/// 提取 MySQL/MariaDB 可执行注释（`/*! ... */`、`/*M! ... */`）内部的 SQL 片段。
fn executable_comment_fragments(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut fragments = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '\'' || ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < chars.len() {
                if chars[i] == '\\' && quote == '\'' {
                    i += 2;
                    continue;
                }
                if chars[i] == quote {
                    if chars.get(i + 1) == Some(&quote) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            let is_exec = chars.get(i + 2) == Some(&'!')
                || (matches!(chars.get(i + 2), Some('M') | Some('m'))
                    && chars.get(i + 3) == Some(&'!'));
            let marker_len = if is_exec && matches!(chars.get(i + 2), Some('M') | Some('m')) {
                4
            } else {
                3
            };
            let mut j = i + 2;
            while j < chars.len() && !(chars[j] == '*' && chars.get(j + 1) == Some(&'/')) {
                j += 1;
            }
            if is_exec {
                let body_start = (i + marker_len).min(j);
                let raw: String = chars[body_start..j].iter().collect();
                let trimmed = raw.trim_start();
                let trimmed = trimmed
                    .trim_start_matches(|c: char| c.is_ascii_digit())
                    .trim();
                if !trimmed.is_empty() {
                    fragments.push(trimmed.to_string());
                }
            }
            i = if j + 1 < chars.len() {
                j + 2
            } else {
                chars.len()
            };
            continue;
        }
        i += 1;
    }
    fragments
}

const MAX_EXEC_COMMENT_DEPTH: usize = 4;

fn classify_with_depth(sql: &str, dialect_hint: Option<&str>, depth: usize) -> StatementScope {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return StatementScope::Read;
    }
    let dialect = crate::sql_risk::sql_dialect(dialect_hint);
    let mut scope = match Parser::parse_sql(dialect.as_ref(), trimmed) {
        Ok(statements) if !statements.is_empty() => statements
            .iter()
            .map(classify_statement)
            .fold(StatementScope::Read, StatementScope::max),
        _ => classify_lexical(trimmed),
    };
    if depth < MAX_EXEC_COMMENT_DEPTH {
        for fragment in executable_comment_fragments(trimmed) {
            scope = scope.max(classify_with_depth(&fragment, dialect_hint, depth + 1));
        }
    }
    scope
}

/// 对一段 SQL（可含多条语句）分类：多条语句取最高级别（Ddl > Write > Read），
/// 并递归复评数据修改 CTE 与 MySQL/MariaDB 可执行注释内部语句。
pub fn classify_statement_scope(sql: &str, dialect_hint: Option<&str>) -> StatementScope {
    classify_with_depth(sql, dialect_hint, 0)
}

#[cfg(test)]
mod tests;
