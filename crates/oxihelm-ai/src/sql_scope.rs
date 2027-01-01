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
    set_expr_scope(&query.body)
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

/// 去掉空白/注释后取语句开头的若干大写单词（词法回退用）。
fn leading_words(sql: &str, max_words: usize) -> Vec<String> {
    let bytes: Vec<char> = sql.chars().collect();
    let mut words = Vec::new();
    let mut i = 0;
    while i < bytes.len() && words.len() < max_words {
        let ch = bytes[i];
        if ch.is_whitespace() || ch == '(' || ch == ')' {
            i += 1;
            continue;
        }
        if ch == '-' && bytes.get(i + 1) == Some(&'-') {
            while i < bytes.len() && bytes[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && bytes.get(i + 1) == Some(&'*') {
            i += 2;
            let mut depth = 1usize;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == '/' && bytes.get(i + 1) == Some(&'*') {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == '*' && bytes.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == '_' || bytes[i] == '$')
            {
                i += 1;
            }
            words.push(
                bytes[start..i]
                    .iter()
                    .collect::<String>()
                    .to_ascii_uppercase(),
            );
            continue;
        }
        // 数字/符号/字符串起始：跳过当前字符，字符串整体跳过避免内部关键字误判
        if ch == '\'' || ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == '\\' && quote == '\'' {
                    i += 2;
                    continue;
                }
                if bytes[i] == quote {
                    if bytes.get(i + 1) == Some(&quote) {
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
        i += 1;
    }
    words
}

/// 词法回退：解析失败时按语句首关键字保守分类。
fn classify_lexical(sql: &str) -> StatementScope {
    let words = leading_words(sql, 8);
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
            if contains_any(&["INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE"]) {
                StatementScope::Write
            } else {
                StatementScope::Read
            }
        }
        "SHOW" | "DESCRIBE" | "DESC" => StatementScope::Read,
        "EXPLAIN" => {
            if contains_any(&["ANALYZE"]) {
                if words.get(1).map(String::as_str) == Some("ANALYZE") {
                    let rest = &words[2..];
                    if rest.iter().any(|w| {
                        matches!(
                            w.as_str(),
                            "INSERT"
                                | "UPDATE"
                                | "DELETE"
                                | "MERGE"
                                | "REPLACE"
                                | "CREATE"
                                | "ALTER"
                                | "DROP"
                                | "TRUNCATE"
                        )
                    }) {
                        return StatementScope::Write;
                    }
                    return StatementScope::Ddl;
                }
                StatementScope::Read
            } else {
                StatementScope::Read
            }
        }
        "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "REPLACE" | "UPSERT" | "COPY" | "LOAD" => {
            StatementScope::Write
        }
        _ => StatementScope::Ddl,
    }
}

/// 对一段 SQL（可含多条语句）分类：多条语句取最高级别（Ddl > Write > Read）。
pub fn classify_statement_scope(sql: &str, dialect_hint: Option<&str>) -> StatementScope {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return StatementScope::Read;
    }
    let dialect = crate::sql_risk::sql_dialect(dialect_hint);
    match Parser::parse_sql(dialect.as_ref(), trimmed) {
        Ok(statements) if !statements.is_empty() => statements
            .iter()
            .map(classify_statement)
            .fold(StatementScope::Read, StatementScope::max),
        _ => classify_lexical(trimmed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(sql: &str) -> StatementScope {
        classify_statement_scope(sql, Some("mysql"))
    }

    #[test]
    fn read_statements_classify_as_read() {
        for sql in [
            "SELECT * FROM orders WHERE id = 1",
            "WITH cte AS (SELECT 1 AS x) SELECT * FROM cte",
            "SHOW TABLES",
            "DESCRIBE orders",
            "EXPLAIN SELECT * FROM orders",
            "(SELECT 1) UNION (SELECT 2)",
            "SELECT 1; SELECT 2;",
        ] {
            assert_eq!(scope(sql), StatementScope::Read, "sql={sql}");
        }
    }

    #[test]
    fn write_statements_classify_as_write() {
        for sql in [
            "INSERT INTO t (a) VALUES (1)",
            "UPDATE t SET a = 1 WHERE id = 2",
            "DELETE FROM t WHERE id = 1",
            "REPLACE INTO t (a) VALUES (1)",
            "WITH cte AS (SELECT 1) INSERT INTO t SELECT * FROM cte",
            "SELECT * INTO backup_t FROM t",
            "SELECT 1; UPDATE t SET a = 1;",
        ] {
            assert_eq!(scope(sql), StatementScope::Write, "sql={sql}");
        }
    }

    #[test]
    fn ddl_and_admin_statements_classify_as_ddl() {
        for sql in [
            "CREATE TABLE t (id INT PRIMARY KEY)",
            "ALTER TABLE t ADD COLUMN c VARCHAR(10)",
            "DROP TABLE IF EXISTS t",
            "TRUNCATE TABLE t",
            "CREATE INDEX idx_t ON t (a)",
            "GRANT SELECT ON t TO u",
            "SET time_zone = '+00:00'",
            "SET NAMES utf8mb4",
            "CALL refresh_stats()",
            "BEGIN",
            "COMMIT",
        ] {
            assert_eq!(scope(sql), StatementScope::Ddl, "sql={sql}");
        }
    }

    #[test]
    fn multi_statement_scope_takes_highest_precedence() {
        assert_eq!(
            scope("SELECT 1; INSERT INTO t VALUES (1)"),
            StatementScope::Write
        );
        assert_eq!(
            scope("INSERT INTO t VALUES (1); CREATE TABLE x (id INT)"),
            StatementScope::Ddl
        );
        assert_eq!(
            scope("UPDATE t SET a = 1; SELECT * FROM t"),
            StatementScope::Write
        );
    }

    #[test]
    fn explain_analyze_inherits_inner_statement_scope() {
        assert_eq!(
            scope("EXPLAIN ANALYZE SELECT * FROM t"),
            StatementScope::Read
        );
        assert_eq!(
            scope("EXPLAIN ANALYZE INSERT INTO t VALUES (1)"),
            StatementScope::Write
        );
        assert_eq!(
            scope("EXPLAIN ANALYZE CREATE TABLE x AS SELECT 1"),
            StatementScope::Ddl
        );
        let pg = classify_statement_scope(
            "EXPLAIN (ANALYZE, COSTS TRUE) DELETE FROM t WHERE id = 1",
            Some("postgres"),
        );
        assert_eq!(pg, StatementScope::Write);
    }

    #[test]
    fn dialect_hint_changes_parsing_for_engine_specific_syntax() {
        // ClickHouse 的 FINAL / SETTINGS 语法在 MySQL 方言下可能解析失败，回退首关键字仍判为读
        assert_eq!(
            classify_statement_scope(
                "SELECT * FROM events FINAL SETTINGS max_threads = 2",
                Some("clickhouse")
            ),
            StatementScope::Read
        );
        // 无分号的语句与带注释语句
        assert_eq!(scope("-- 注释 SELECT\nSELECT 1"), StatementScope::Read);
        assert_eq!(scope("/* INSERT */ SELECT 1"), StatementScope::Read);
    }

    #[test]
    fn lexical_fallback_is_conservative_for_unknown_statements() {
        assert_eq!(scope("VACUUM FULL"), StatementScope::Ddl);
        assert_eq!(scope("PRAGMA table_info('t')"), StatementScope::Ddl);
        assert_eq!(scope(""), StatementScope::Read);
        assert_eq!(
            classify_statement_scope("SELECT * FROM t; CREATE TABLE x (id INT)", None),
            StatementScope::Ddl
        );
        // 回退路径：未闭合引号导致解析失败，但首关键字明确为 SELECT → 读
        assert_eq!(scope("SELECT 'unterminated"), StatementScope::Read);
        assert_eq!(
            scope("INSERT INTO t VALUES ('unterminated"),
            StatementScope::Write
        );
    }
}
