//! 本地文件即查 SQL 只读守卫（迭代 C P1-5）。
//!
//! 仅放行只读分析语句（SELECT / WITH / EXPLAIN / VALUES）与**只读元数据探测类 PRAGMA**；
//! 任何可能改变连接/数据库状态的 PRAGMA（`writable_schema`、`journal_mode`、`temp_store` 等）
//! 一律 fail-closed 拒绝，覆盖大小写、空白、注释、引号、schema 限定与函数参数形式。

use oxihelm_types::{OxiError, OxiResult};

/// 允许执行的只读 PRAGMA 白名单（不带 `=` 赋值形式；函数括号参数仅作为对象选择器）。
const READONLY_PRAGMAS: &[&str] = &[
    "table_info",
    "table_xinfo",
    "table_list",
    "index_list",
    "index_info",
    "index_xinfo",
    "foreign_key_list",
    "database_list",
    "collation_list",
    "function_list",
    "pragma_list",
    "compile_options",
    "module_list",
    "integrity_check",
    "quick_check",
    "freelist_count",
    "page_count",
];

/// 限制本地临时查询引擎仅执行只读分析语句，避免意外修改只读 SQLite 文件或破坏临时表。
pub(crate) fn ensure_readonly_local_sql(sql: &str) -> OxiResult<()> {
    let mut s = sql.trim().trim_start_matches('\u{feff}');
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest
                .find('\n')
                .map(|i| rest[i + 1..].trim_start())
                .unwrap_or("");
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest
                .find("*/")
                .map(|i| rest[i + 2..].trim_start())
                .unwrap_or("");
        } else {
            break;
        }
    }
    let first_word: String = s
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("")
        .to_uppercase();
    let rest = s[first_word.len()..].trim_start();
    match first_word.as_str() {
        "SELECT" | "VALUES" => Ok(()),
        "WITH" => reject_write_keywords_in_with(s),
        "EXPLAIN" => {
            // EXPLAIN 只编译不执行；即便内部是 PRAGMA 也不会产生副作用
            Ok(())
        }
        "PRAGMA" => check_pragma(rest),
        other => Err(OxiError::Validation(format!(
            "本地文件即查模式仅支持只读 SQL 查询与聚合分析（SELECT / WITH / EXPLAIN / 只读 PRAGMA），不支持 `{other}`"
        ))),
    }
}

/// WITH 语句中禁止出现的写操作/管理关键字（词法级精确 token 匹配，跳过字符串、引号标识符与注释）。
const WITH_FORBIDDEN_KEYWORDS: &[&str] = &[
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "MERGE",
    "CREATE",
    "ALTER",
    "DROP",
    "TRUNCATE",
    "PRAGMA",
    "ATTACH",
    "DETACH",
    "VACUUM",
    "REINDEX",
    "ANALYZE",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "EXEC",
    "EXECUTE",
    "CALL",
];

/// 词法扫描 `WITH` 语句：字符串字面量、引号标识符与注释内的词不算；
/// 其余位置出现任何写操作/管理关键字 token 一律 fail-closed 拒绝（防止 `WITH cte AS (...) DELETE ...` 等数据修改 CTE）。
fn reject_write_keywords_in_with(sql: &str) -> OxiResult<()> {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut i = 0usize;
    while i < n {
        let ch = chars[i];
        if ch == '-' && chars.get(i + 1) == Some(&'-') {
            i += 2;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < n {
                if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    i += 2;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if ch == '\'' {
            i += 1;
            while i < n {
                if chars[i] == '\'' {
                    if chars.get(i + 1) == Some(&'\'') {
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
        if ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < n {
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
        if ch == '[' {
            i += 1;
            while i < n && chars[i] != ']' {
                i += 1;
            }
            if i < n {
                i += 1;
            }
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$')
            {
                i += 1;
            }
            let word: String = chars[start..i]
                .iter()
                .collect::<String>()
                .to_ascii_uppercase();
            if WITH_FORBIDDEN_KEYWORDS.contains(&word.as_str()) {
                return Err(OxiError::Validation(format!(
                    "本地文件即查模式仅支持只读查询：WITH 语句中禁止出现写操作关键字 `{word}`（不允许数据修改 CTE 或管理语句）"
                )));
            }
            continue;
        }
        i += 1;
    }
    Ok(())
}

/// 校验单条 `PRAGMA ...` 是否为白名单内的只读探测。
fn check_pragma(rest: &str) -> OxiResult<()> {
    let trimmed = rest.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Err(pragma_denied("(空)"));
    }
    // 任何赋值形式（= 或 SET）都视为写操作，直接拒绝
    if trimmed.contains('=') {
        let name = pragma_name(trimmed).unwrap_or_else(|| "(未知)".into());
        return Err(pragma_denied(&name));
    }
    let Some(name) = pragma_name(trimmed) else {
        return Err(pragma_denied(trimmed));
    };
    if !READONLY_PRAGMAS.contains(&name.as_str()) {
        return Err(pragma_denied(&name));
    }
    Ok(())
}

/// 从 `PRAGMA [schema.]name [(arg)]` 中提取规范化后的 pragma 名称（小写、去引号与空白）。
fn pragma_name(statement: &str) -> Option<String> {
    let head = statement.split('(').next().unwrap_or("").trim();
    if head.is_empty() {
        return None;
    }
    // schema 限定形式：PRAGMA main.table_info(...) / PRAGMA "main"."table_info"(...)
    let last_segment = split_last_dotted(head);
    let mut name = last_segment.trim();
    // 去掉成对引号：双引号、反引号、方括号、单引号（SQLite 宽松接受）
    for (open, close) in [('"', '"'), ('`', '`'), ('[', ']'), ('\'', '\'')] {
        if name.len() >= 2 && name.starts_with(open) && name.ends_with(close) {
            name = &name[1..name.len() - 1];
            break;
        }
    }
    let normalized: String = name
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if normalized.is_empty()
        || !normalized
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    Some(normalized)
}

/// 按“引号外”的 `.` 切分，取最后一段（支持 `PRAGMA "main"."table_info"`）。
fn split_last_dotted(head: &str) -> &str {
    let mut last_dot = None;
    let mut quote: Option<char> = None;
    for (idx, ch) in head.char_indices() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                }
            }
            None => {
                if matches!(ch, '"' | '`' | '[' | '\'') {
                    quote = Some(if ch == '[' { ']' } else { ch });
                } else if ch == '.' {
                    last_dot = Some(idx);
                }
            }
        }
    }
    match last_dot {
        Some(idx) => &head[idx + 1..],
        None => head,
    }
}

fn pragma_denied(name: &str) -> OxiError {
    OxiError::Validation(format!(
        "本地文件即查模式禁止执行可能修改状态的 PRAGMA `{name}`（仅允许只读元数据探测，如 table_info / index_list / database_list）"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_readonly_queries_and_whitelisted_pragmas() {
        for sql in [
            "SELECT 1",
            "  /* 注释 */ -- 行注释\n WITH a AS (SELECT 1) SELECT * FROM a",
            "VALUES (1, 2)",
            "EXPLAIN QUERY PLAN SELECT * FROM data",
            "PRAGMA table_info('data')",
            "pragma main.table_list",
            "PRAGMA \"index_list\"(\"data\")",
            "PRAGMA [foreign_key_list](data);",
            "  PRAGMA `database_list`",
            "PRAGMA   TABLE_INFO ( 'data' )",
        ] {
            assert!(ensure_readonly_local_sql(sql).is_ok(), "应放行: {sql}");
        }
    }

    #[test]
    fn rejects_mutating_pragmas_and_bypass_attempts() {
        for sql in [
            "PRAGMA writable_schema=ON",
            "PRAGMA writable_schema = 1",
            "pragma main.writable_schema=1",
            "PRAGMA \"writable_schema\" = ON",
            "PRAGMA 'writable_schema'=ON",
            "PRAGMA `main`.`writable_schema`(1)",
            "PRAGMA journal_mode=WAL",
            "PRAGMA JOURNAL_MODE(DELETE)",
            "PRAGMA temp_store=MEMORY",
            "PRAGMA temp_store(2)",
            "PRAGMA page_size=4096",
            "PRAGMA page_size(8192)",
            "PRAGMA encoding='UTF-8'",
            "PRAGMA user_version=1",
            "PRAGMA schema_version=1",
            "PRAGMA foreign_keys=OFF",
            "PRAGMA case_sensitive_like=ON",
            "PRAGMA cache_size=-100",
            "/* 前置 */ PRAGMA writable_schema=1",
            "-- 行注释\nPRAGMA main.journal_mode = WAL",
            "PRAGMA",
        ] {
            assert!(ensure_readonly_local_sql(sql).is_err(), "应拒绝: {sql}");
        }
    }

    #[test]
    fn rejects_non_readonly_statements_after_comments() {
        for sql in [
            "DROP TABLE data",
            "INSERT INTO data VALUES (1)",
            "UPDATE data SET x = 1",
            "DELETE FROM data",
            "/* c */ ATTACH DATABASE 'x' AS y",
            "-- c\nCREATE TABLE t(a)",
            "VACUUM",
        ] {
            assert!(ensure_readonly_local_sql(sql).is_err(), "应拒绝: {sql}");
        }
    }

    #[test]
    fn pragma_name_normalizes_schema_and_quotes() {
        assert_eq!(
            pragma_name("main.table_info('x')").as_deref(),
            Some("table_info")
        );
        assert_eq!(
            pragma_name("\"main\".\"table_list\"").as_deref(),
            Some("table_list")
        );
        assert_eq!(
            pragma_name("[index_list](t)").as_deref(),
            Some("index_list")
        );
        assert_eq!(
            pragma_name("writable_schema").as_deref(),
            Some("writable_schema")
        );
        assert_eq!(pragma_name(""), None);
        assert_eq!(pragma_name("table_info; DROP"), None);
    }

    #[test]
    fn with_dml_and_admin_keywords_are_rejected_lexically() {
        for sql in [
            "WITH cte AS (SELECT 1) DELETE FROM data",
            "with cte as (select 1) delete from data where 1=1",
            "WITH cte AS (SELECT 1) UPDATE data SET x = 1",
            "WITH cte AS (SELECT 1) INSERT INTO data SELECT * FROM cte",
            "WITH cte AS (SELECT 1) REPLACE INTO data SELECT * FROM cte",
            "WITH cte AS (SELECT 1 /*
                DELETE 注释里的词不算但语句本身已含写关键字 */) UPDATE data SET x = 1",
            "WITH x AS (SELECT 1) SELECT * FROM x; DROP TABLE data",
            "WITH x AS (SELECT 1) PRAGMA writable_schema=1",
            "WITH x AS (SELECT 1) CREATE TABLE y(a)",
            "WITH x AS (SELECT 1) ALTER TABLE data RENAME TO other",
            "WITH x AS (SELECT 1) ATTACH DATABASE 'x.db' AS y",
            "WITH x AS (SELECT 1) VACUUM",
            "WITH x AS (SELECT 1) ANALYZE",
            "WITH x AS (SELECT 1) BEGIN",
        ] {
            let err = ensure_readonly_local_sql(sql).expect_err(sql);
            assert!(
                err.to_string().contains("WITH 语句中禁止出现写操作关键字"),
                "sql={sql} err={err}"
            );
        }
    }

    #[test]
    fn with_readonly_select_queries_still_allowed_including_literals_and_comments() {
        for sql in [
            "WITH cte AS (SELECT 1) SELECT * FROM cte",
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 3) SELECT sum(x) FROM cnt",
            "WITH x AS (SELECT 'DELETE FROM data' AS s) SELECT s FROM x",
            "WITH x AS (SELECT 'DROP TABLE t; UPDATE t SET a=1') SELECT * FROM x",
            "WITH \"delete\" AS (SELECT 1 AS n) SELECT n FROM \"delete\"",
            "WITH [update] AS (SELECT 1 AS n) SELECT n FROM [update]",
            "WITH `insert` AS (SELECT 1 AS n) SELECT n FROM `insert`",
            "WITH c AS (SELECT 1 /* DELETE UPDATE INSERT */ AS n) SELECT n FROM c",
            "WITH c AS (SELECT 1 AS n) SELECT n FROM c -- DROP TABLE data",
            "WITH c AS (SELECT '--' AS dash, '/*' AS slash) SELECT * FROM c",
        ] {
            assert!(ensure_readonly_local_sql(sql).is_ok(), "应放行: {sql}");
        }
    }
}
