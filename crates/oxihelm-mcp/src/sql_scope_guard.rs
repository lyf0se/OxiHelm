//! MCP 库路径作用域下的 SQL 跨库访问守卫（P1 阻断修复）。
//!
//! 仅在连接受 `--scope .../<db-glob>` 库路径约束时生效：
//! - SQLite：禁止 `ATTACH` / `DETACH` / `VACUUM ... INTO` 以及非 `main`/`temp` 的库限定名，阻断跨文件写入；
//! - MySQL / MariaDB / ClickHouse：`db.table` 的库名必须命中作用域；
//! - SQL Server：三段式 `db.schema.table` 的库名必须命中作用域，拒绝四段式链接服务器；
//! - Oracle：`owner.table` 的 owner 必须命中作用域；
//! - PostgreSQL：单次查询天然限于当前数据库（schema 限定名属于同库内），不做额外限制；
//! - 无法解析的 SQL 在受库路径约束时 fail-closed 拒绝，避免解析绕过。

use oxihelm_types::{ConnectionKind, ConnectionSummary};
use serde_json::Value;
use sqlparser::ast::ObjectName;

use crate::policy::McpPolicy;
use crate::sql_scope_ast::parse_relation_names;

/// 提取 SQL 词法关键字（忽略字符串字面量、注释与引号标识符内容），用于危险关键字检查。
fn sql_keywords(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if ch == '\'' {
            i += 1;
            while i < chars.len() {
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
        if ch == '-' && next == Some('-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && next == Some('*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        if ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < chars.len() {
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
            while i < chars.len() && chars[i] != ']' {
                i += 1;
            }
            i = (i + 1).min(chars.len());
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            out.push(word.to_lowercase());
            continue;
        }
        i += 1;
    }
    out
}

/// 提取 SQL 中函数调用名（标识符后紧跟可选空白与 `(`，忽略字符串/注释/引号标识符）。
fn sql_call_names(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if ch == '\'' {
            i += 1;
            while i < chars.len() {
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
        if ch == '-' && next == Some('-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && next == Some('*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        if ch == '"' || ch == '`' {
            let quote = ch;
            i += 1;
            while i < chars.len() {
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
            while i < chars.len() && chars[i] != ']' {
                i += 1;
            }
            i = (i + 1).min(chars.len());
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let mut j = i;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if chars.get(j) == Some(&'(') {
                out.push(word.to_lowercase());
            }
            continue;
        }
        i += 1;
    }
    out
}

fn ident_parts(name: &ObjectName) -> Vec<String> {
    name.0
        .iter()
        .map(|ident| ident.value.trim().to_lowercase())
        .collect()
}

fn deny(policy: &McpPolicy, message: impl Into<String>) -> Value {
    policy.scope_violation_response(message)
}

/// 校验 SQL 是否越过库路径作用域；不受库路径约束时直接放行。
pub(crate) fn validate_scoped_sql(
    policy: &McpPolicy,
    conn: &ConnectionSummary,
    effective_db: Option<&str>,
    sql: &str,
) -> Result<(), Value> {
    if !policy.db_path_restricted(conn) {
        return Ok(());
    }
    let keywords = sql_keywords(sql);
    match conn.kind {
        ConnectionKind::Sqlite => {
            let has_vacuum_into = keywords
                .iter()
                .zip(keywords.iter().skip(1))
                .any(|(a, b)| a == "vacuum" && b == "into");
            if keywords
                .iter()
                .any(|word| word == "attach" || word == "detach")
                || has_vacuum_into
            {
                return Err(deny(
                    policy,
                    format!(
                        "超出 MCP 作用域限权：连接「{}」受库路径「{}」约束，禁止 ATTACH / DETACH / VACUUM INTO 等跨库或跨文件语句",
                        conn.name,
                        effective_db.unwrap_or("(未指定)")
                    ),
                ));
            }
        }
        ConnectionKind::Clickhouse => {
            // 禁止通过外部表函数绕过数据库作用域（remote/remoteSecure/url/file/s3 等）
            const DENIED_TABLE_FUNCTIONS: &[&str] = &[
                "remote",
                "remotesecure",
                "url",
                "file",
                "s3",
                "mysql",
                "postgresql",
                "jdbc",
                "odbc",
                "hdfs",
                "azureblobstorage",
            ];
            let calls = sql_call_names(sql);
            if calls
                .iter()
                .any(|name| DENIED_TABLE_FUNCTIONS.contains(&name.as_str()))
            {
                return Err(deny(
                    policy,
                    format!(
                        "超出 MCP 作用域限权：ClickHouse 连接「{}」受库路径约束，禁止使用外部表函数（remote/url/file/s3 等）",
                        conn.name
                    ),
                ));
            }
        }
        _ => {}
    }

    let relations = parse_relation_names(conn.kind, sql).map_err(|e| {
        deny(
            policy,
            format!("超出 MCP 作用域限权：SQL 解析失败，无法校验库路径作用域（{e}）"),
        )
    })?;
    let deny_db = |db_name: &str| {
        deny(
            policy,
            format!(
                "超出 MCP 作用域限权：连接「{}」不允许访问库/模式「{}」（当前允许：{}）",
                conn.name,
                db_name,
                effective_db.unwrap_or("(未指定)")
            ),
        )
    };
    for name in relations {
        let parts = ident_parts(&name);
        if parts.is_empty() {
            continue;
        }
        match conn.kind {
            ConnectionKind::Sqlite => {
                if parts.len() >= 2 && parts[0] != "main" && parts[0] != "temp" {
                    return Err(deny_db(&parts[0]));
                }
            }
            ConnectionKind::Mysql | ConnectionKind::Mariadb | ConnectionKind::Clickhouse => {
                if parts.len() >= 2 && !policy.scope_allows(conn, Some(&parts[0])) {
                    return Err(deny_db(&parts[0]));
                }
            }
            ConnectionKind::Sqlserver => {
                if parts.len() >= 4 {
                    return Err(deny(
                        policy,
                        format!(
                            "超出 MCP 作用域限权：SQL Server 连接「{}」禁止四段式链接服务器访问",
                            conn.name
                        ),
                    ));
                }
                if parts.len() == 3 && !policy.scope_allows(conn, Some(&parts[0])) {
                    return Err(deny_db(&parts[0]));
                }
            }
            ConnectionKind::Oracle => {
                if parts.len() >= 2 && !policy.scope_allows(conn, Some(&parts[0])) {
                    return Err(deny_db(&parts[0]));
                }
            }
            ConnectionKind::Postgres => {}
            _ => {}
        }
    }
    Ok(())
}

/// 校验收表名限定符（如 `owner.table` / `db.table`）是否越过库路径作用域。
pub(crate) fn validate_scoped_table_name(
    policy: &McpPolicy,
    conn: &ConnectionSummary,
    table: &str,
) -> Result<(), Value> {
    if !policy.db_path_restricted(conn) {
        return Ok(());
    }
    let Some((qualifier, _)) = table.trim().split_once('.') else {
        return Ok(());
    };
    let qualifier = qualifier
        .trim()
        .trim_matches(|c| c == '`' || c == '"' || c == '[' || c == ']');
    if qualifier.is_empty() {
        return Ok(());
    }
    match conn.kind {
        ConnectionKind::Sqlite => {
            if qualifier.eq_ignore_ascii_case("main") || qualifier.eq_ignore_ascii_case("temp") {
                Ok(())
            } else {
                Err(deny(
                    policy,
                    format!(
                        "超出 MCP 作用域限权：SQLite 连接「{}」不允许访问非 main/temp 限定名「{qualifier}」",
                        conn.name
                    ),
                ))
            }
        }
        ConnectionKind::Postgres => Ok(()),
        _ => {
            if policy.scope_allows(conn, Some(qualifier)) {
                Ok(())
            } else {
                Err(deny(
                    policy,
                    format!(
                        "超出 MCP 作用域限权：连接「{}」不允许访问表所属库/模式「{qualifier}」",
                        conn.name
                    ),
                ))
            }
        }
    }
}

#[cfg(test)]
#[path = "sql_scope_guard_tests.rs"]
mod tests;
