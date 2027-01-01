//! 按表恢复 SQL 备份的语句筛选（迭代 C P1-6）。
//!
//! 流式读取（自动编码识别）并切分 SQL 备份文件，仅保留属于所选表的语句
//! （DROP/CREATE/ALTER TABLE、CREATE INDEX、INSERT/REPLACE、TRUNCATE/DELETE、
//! SET IDENTITY_INSERT、COMMENT ON）以及会话/事务控制语句，其余表的语句跳过。

use std::path::Path;

use oxihelm_types::{ConnectionKind, OxiError, OxiResult};

/// 按表恢复提取结果。
#[derive(Debug, Clone)]
pub struct TableRestoreExtract {
    /// 过滤后的 SQL 文本（仅包含命中表的语句与会话控制语句）。
    pub sql: String,
    /// 保留的语句数。
    pub statement_count: usize,
    /// 被跳过的语句数（属于其它表或无法识别的对象语句）。
    pub skipped_statements: usize,
    /// 在备份文件中实际找到的所选表（按用户输入顺序）。
    pub found_tables: Vec<String>,
}

enum StatementTarget {
    Table(String),
    Session,
    Ignore,
}

fn skip_ws(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim_start();
        if let Some(rest) = trimmed.strip_prefix("--") {
            if let Some(idx) = rest.find('\n') {
                s = &rest[idx + 1..];
                continue;
            }
            return "";
        }
        // MySQL/MariaDB 可执行注释（/*! ... */、/*M! ... */）保留为会话语句，不作为普通注释跳过
        if trimmed.starts_with("/*") && !trimmed.starts_with("/*!") && !trimmed.starts_with("/*M!")
        {
            if let Some(idx) = trimmed[2..].find("*/") {
                s = &trimmed[2 + idx + 2..];
                continue;
            }
            return "";
        }
        return trimmed;
    }
}

fn take_word(s: &str) -> Option<(String, &str)> {
    let s = skip_ws(s);
    let end = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    Some((s[..end].to_ascii_uppercase(), &s[end..]))
}

fn take_ident_segment(s: &str) -> Option<(String, &str)> {
    let s = skip_ws(s);
    let first = s.chars().next()?;
    match first {
        '"' | '`' => {
            let quote = first;
            let mut out = String::new();
            let mut i = quote.len_utf8();
            while i < s.len() {
                let ch = s[i..].chars().next()?;
                if ch == quote {
                    let next = i + ch.len_utf8();
                    if s[next..].starts_with(quote) {
                        out.push(quote);
                        i = next + quote.len_utf8();
                        continue;
                    }
                    return Some((out, &s[next..]));
                }
                out.push(ch);
                i += ch.len_utf8();
            }
            None
        }
        '[' => {
            let mut out = String::new();
            let mut i = 1;
            while i < s.len() {
                let ch = s[i..].chars().next()?;
                if ch == ']' {
                    return Some((out, &s[i + 1..]));
                }
                out.push(ch);
                i += ch.len_utf8();
            }
            None
        }
        _ => {
            let end = s
                .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
                .unwrap_or(s.len());
            if end == 0 {
                return None;
            }
            Some((s[..end].to_string(), &s[end..]))
        }
    }
}

fn take_qualified_ident(s: &str) -> Option<(Vec<String>, &str)> {
    let (first, mut rest) = take_ident_segment(s)?;
    let mut parts = vec![first];
    loop {
        let trimmed = skip_ws(rest);
        if let Some(after_dot) = trimmed.strip_prefix('.') {
            let (next, next_rest) = take_ident_segment(after_dot)?;
            parts.push(next);
            rest = next_rest;
        } else {
            rest = trimmed;
            break;
        }
    }
    Some((parts, rest))
}

fn strip_optional_word<'a>(s: &'a str, expected: &str) -> &'a str {
    match take_word(s) {
        Some((word, rest)) if word == expected => rest,
        _ => s,
    }
}

fn strip_if_exists(s: &str) -> &str {
    if let Some((word, rest)) = take_word(s) {
        if word == "IF" {
            if let Some((word2, rest2)) = take_word(rest) {
                if word2 == "EXISTS" {
                    return rest2;
                }
            }
        }
    }
    s
}

fn strip_if_not_exists(s: &str) -> &str {
    if let Some((word, rest)) = take_word(s) {
        if word == "IF" {
            if let Some((word2, rest2)) = take_word(rest) {
                if word2 == "NOT" {
                    if let Some((word3, rest3)) = take_word(rest2) {
                        if word3 == "EXISTS" {
                            return rest3;
                        }
                    }
                }
            }
        }
    }
    s
}

fn last_ident(s: &str) -> Option<(String, &str)> {
    let (parts, rest) = take_qualified_ident(s)?;
    parts.last().cloned().map(|name| (name, rest))
}

fn classify_statement(stmt: &str) -> StatementTarget {
    let trimmed = skip_ws(stmt);
    if trimmed.is_empty() {
        return StatementTarget::Ignore;
    }
    if trimmed.starts_with("/*!") || trimmed.starts_with("/*M!") {
        return StatementTarget::Session;
    }
    let Some((kw, rest)) = take_word(trimmed) else {
        return StatementTarget::Ignore;
    };
    match kw.as_str() {
        "DROP" => match take_word(rest) {
            Some((w, r)) if w == "TABLE" => last_ident(strip_if_exists(r))
                .map(|(name, _)| StatementTarget::Table(name))
                .unwrap_or(StatementTarget::Ignore),
            _ => StatementTarget::Ignore,
        },
        "CREATE" => {
            let Some((next, r)) = take_word(rest) else {
                return StatementTarget::Ignore;
            };
            if next == "TABLE" {
                return last_ident(strip_if_not_exists(r))
                    .map(|(name, _)| StatementTarget::Table(name))
                    .unwrap_or(StatementTarget::Ignore);
            }
            let index_rest = if next == "INDEX" {
                r
            } else if next == "UNIQUE" {
                match take_word(r) {
                    Some((w, r2)) if w == "INDEX" => r2,
                    _ => return StatementTarget::Ignore,
                }
            } else {
                return StatementTarget::Ignore;
            };
            let index_rest = strip_optional_word(index_rest, "CONCURRENTLY");
            let index_rest = strip_if_not_exists(index_rest);
            let Some((_, after_index_name)) = take_qualified_ident(index_rest) else {
                return StatementTarget::Ignore;
            };
            match take_word(after_index_name) {
                Some((w, after_on)) if w == "ON" => {
                    let after_on = strip_optional_word(after_on, "ONLY");
                    last_ident(after_on)
                        .map(|(name, _)| StatementTarget::Table(name))
                        .unwrap_or(StatementTarget::Ignore)
                }
                _ => StatementTarget::Ignore,
            }
        }
        "ALTER" => match take_word(rest) {
            Some((w, r)) if w == "TABLE" => {
                let r = strip_optional_word(r, "ONLY");
                let r = strip_if_exists(r);
                last_ident(r)
                    .map(|(name, _)| StatementTarget::Table(name))
                    .unwrap_or(StatementTarget::Ignore)
            }
            _ => StatementTarget::Ignore,
        },
        "INSERT" | "REPLACE" => {
            let mut r = rest;
            if kw == "INSERT" {
                for _ in 0..2 {
                    match take_word(r) {
                        Some((w, r2))
                            if matches!(
                                w.as_str(),
                                "LOW_PRIORITY" | "DELAYED" | "HIGH_PRIORITY" | "IGNORE"
                            ) =>
                        {
                            r = r2;
                        }
                        Some((w, r2)) if w == "OR" => {
                            // INSERT OR REPLACE / IGNORE / ABORT / FAIL / ROLLBACK
                            let Some((_, r3)) = take_word(r2) else {
                                return StatementTarget::Ignore;
                            };
                            r = r3;
                        }
                        _ => break,
                    }
                }
            }
            let r = strip_optional_word(r, "INTO");
            last_ident(r)
                .map(|(name, _)| StatementTarget::Table(name))
                .unwrap_or(StatementTarget::Ignore)
        }
        "TRUNCATE" => {
            let r = strip_optional_word(rest, "TABLE");
            let r = strip_optional_word(r, "ONLY");
            last_ident(r)
                .map(|(name, _)| StatementTarget::Table(name))
                .unwrap_or(StatementTarget::Ignore)
        }
        "DELETE" => match take_word(rest) {
            Some((w, r)) if w == "FROM" => {
                let r = strip_optional_word(r, "ONLY");
                last_ident(r)
                    .map(|(name, _)| StatementTarget::Table(name))
                    .unwrap_or(StatementTarget::Ignore)
            }
            _ => StatementTarget::Ignore,
        },
        "SET" => match take_word(rest) {
            Some((w, r)) if w == "IDENTITY_INSERT" => last_ident(r)
                .map(|(name, _)| StatementTarget::Table(name))
                .unwrap_or(StatementTarget::Ignore),
            _ => StatementTarget::Session,
        },
        "COMMENT" => match take_word(rest) {
            Some((on, r)) if on == "ON" => match take_word(r) {
                Some((obj, r2)) if obj == "TABLE" => last_ident(r2)
                    .map(|(name, _)| StatementTarget::Table(name))
                    .unwrap_or(StatementTarget::Ignore),
                Some((obj, r2)) if obj == "COLUMN" => take_qualified_ident(r2)
                    .and_then(|(parts, _)| {
                        if parts.len() >= 2 {
                            parts.get(parts.len() - 2).cloned()
                        } else {
                            None
                        }
                    })
                    .map(StatementTarget::Table)
                    .unwrap_or(StatementTarget::Ignore),
                _ => StatementTarget::Ignore,
            },
            _ => StatementTarget::Ignore,
        },
        "BEGIN" | "START" | "COMMIT" | "ROLLBACK" | "USE" | "PRAGMA" | "LOCK" | "UNLOCK" => {
            StatementTarget::Session
        }
        _ => StatementTarget::Ignore,
    }
}

fn normalize_table_ref(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (parts, rest) = take_qualified_ident(trimmed)?;
    if !rest.trim().is_empty() {
        return None;
    }
    let last = parts.last()?.trim().to_ascii_lowercase();
    if last.is_empty() {
        None
    } else {
        Some(last)
    }
}

/// 从 SQL 备份文件中提取属于 `tables` 的语句（供按表恢复使用）。
pub fn extract_table_restore_sql(
    file_path: &str,
    kind: ConnectionKind,
    tables: &[String],
) -> OxiResult<TableRestoreExtract> {
    let display_tables: Vec<String> = tables
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if display_tables.is_empty() {
        return Err(OxiError::Validation("请至少选择一张待恢复的表".into()));
    }
    let mut selected: Vec<(String, String)> = Vec::new();
    for display in &display_tables {
        let Some(normalized) = normalize_table_ref(display) else {
            return Err(OxiError::Validation(format!(
                "表名不合法：{display}（请使用 表名 或 schema.表名）"
            )));
        };
        if !selected.iter().any(|(_, n)| n == &normalized) {
            selected.push((display.clone(), normalized));
        }
    }

    let is_mysql = matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb);
    let (mut reader, _encoding) =
        crate::data_io_ext::encoding::EncodedLines::open_path(Path::new(file_path))?;
    let mut splitter = crate::sql_stream_splitter::SqlStreamSplitter::new(is_mysql);

    let mut sql = String::new();
    let mut statement_count = 0usize;
    let mut skipped_statements = 0usize;

    let mut found_norm: Vec<String> = Vec::new();
    let process = |stmt: String,
                   sql: &mut String,
                   statement_count: &mut usize,
                   skipped_statements: &mut usize,
                   found_norm: &mut Vec<String>| {
        let trimmed = stmt.trim();
        if trimmed.is_empty() {
            return;
        }
        match classify_statement(trimmed) {
            StatementTarget::Table(name) => {
                let lowered = name.to_ascii_lowercase();
                if selected.iter().any(|(_, n)| n == &lowered) {
                    let body = trimmed.trim_end().trim_end_matches(';').trim_end();
                    sql.push_str(body);
                    sql.push_str(";\n");
                    *statement_count += 1;
                    if !found_norm.iter().any(|n| n == &lowered) {
                        found_norm.push(lowered);
                    }
                } else {
                    *skipped_statements += 1;
                }
            }
            StatementTarget::Session => {
                let body = trimmed.trim_end().trim_end_matches(';').trim_end();
                if !body.is_empty() {
                    sql.push_str(body);
                    sql.push_str(";\n");
                    *statement_count += 1;
                }
            }
            StatementTarget::Ignore => *skipped_statements += 1,
        }
    };

    while let Some(line) = reader.next_line()? {
        for stmt in splitter.push_line(&line) {
            process(
                stmt,
                &mut sql,
                &mut statement_count,
                &mut skipped_statements,
                &mut found_norm,
            );
        }
    }
    if let Some(last) = splitter.finish() {
        process(
            last,
            &mut sql,
            &mut statement_count,
            &mut skipped_statements,
            &mut found_norm,
        );
    }

    let found_tables: Vec<String> = selected
        .iter()
        .filter(|(_, normalized)| found_norm.iter().any(|n| n == normalized))
        .map(|(display, _)| display.clone())
        .collect();

    Ok(TableRestoreExtract {
        sql,
        statement_count,
        skipped_statements,
        found_tables,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dump(name: &str, content: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "oxi_table_restore_{}_{}_{}",
            std::process::id(),
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("dump.sql");
        fs::write(&path, content).unwrap();
        path.to_string_lossy().to_string()
    }

    const MYSQL_DUMP: &str = "-- MySQL dump\nSET NAMES utf8mb4;\nDROP TABLE IF EXISTS `shop`.`orders`;\nCREATE TABLE `shop`.`orders` (\n  `id` bigint NOT NULL,\n  `note` varchar(64) DEFAULT 'DROP TABLE x;',\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;\nINSERT INTO `shop`.`orders` (`id`, `note`) VALUES\n  (1, 'a;b'),\n  (2, 'c');\nCREATE INDEX `idx_note` ON `shop`.`orders` (`note`);\nDROP TABLE IF EXISTS `shop`.`users`;\nCREATE TABLE `shop`.`users` (`id` int);\nINSERT INTO `shop`.`users` VALUES (9);\n";

    #[test]
    fn extracts_only_selected_table_statements_for_mysql() {
        let path = temp_dump("mysql", MYSQL_DUMP);
        let out =
            extract_table_restore_sql(&path, ConnectionKind::Mysql, &["orders".into()]).unwrap();
        assert!(out.sql.contains("DROP TABLE IF EXISTS `shop`.`orders`"));
        assert!(out.sql.contains("INSERT INTO `shop`.`orders`"));
        assert!(out
            .sql
            .contains("CREATE INDEX `idx_note` ON `shop`.`orders`"));
        assert!(out.sql.contains("SET NAMES utf8mb4"));
        assert!(!out.sql.contains("`users`"));
        // 字符串字面量内的分号与关键字不破坏切分，原样保留
        assert!(out.sql.contains("DEFAULT 'DROP TABLE x;'"));
        assert_eq!(out.found_tables, vec!["orders".to_string()]);
        assert_eq!(out.statement_count, 5);
        assert_eq!(out.skipped_statements, 3);
    }

    #[test]
    fn supports_schema_qualified_quoted_and_bracket_identifiers_and_identity_insert() {
        let dump = "DROP TABLE IF EXISTS [dbo].[Orders];\nCREATE TABLE [dbo].[Orders] ([id] int);\nSET IDENTITY_INSERT [dbo].[Orders] ON;\nINSERT INTO [dbo].[Orders] ([id]) VALUES (1);\nSET IDENTITY_INSERT [dbo].[Orders] OFF;\nINSERT INTO [dbo].[Other] VALUES (2);\n";
        let path = temp_dump("mssql", dump);
        // 方括号/SQL Server 风格标识符按解析结果匹配（引擎范围由 core 限制，这里验证筛选逻辑）
        let out =
            extract_table_restore_sql(&path, ConnectionKind::Postgres, &["dbo.Orders".into()])
                .unwrap();
        assert!(out.sql.contains("SET IDENTITY_INSERT [dbo].[Orders] ON"));
        assert!(out.sql.contains("SET IDENTITY_INSERT [dbo].[Orders] OFF"));
        assert!(!out.sql.contains("[Other]"));
        assert_eq!(out.found_tables, vec!["dbo.Orders".to_string()]);
    }

    #[test]
    fn postgres_quotes_dollar_strings_and_missing_tables() {
        let dump = "CREATE TABLE public.\"Orders\" (id int, body text);\nINSERT INTO public.\"Orders\" (id, body) VALUES (1, $$ SELECT 1; DROP TABLE public.other; $$);\nINSERT INTO public.other (id) VALUES (2);\nCOMMENT ON TABLE public.\"Orders\" IS 'x';\n";
        let path = temp_dump("pg", dump);
        let out =
            extract_table_restore_sql(&path, ConnectionKind::Postgres, &["orders".into()]).unwrap();
        assert!(out.sql.contains("$$ SELECT 1; DROP TABLE public.other; $$"));
        assert!(out.sql.contains("COMMENT ON TABLE public.\"Orders\""));
        assert!(!out.sql.contains("INSERT INTO public.other"));
        assert_eq!(out.found_tables, vec!["orders".to_string()]);
        assert_eq!(out.statement_count, 3);

        let missing =
            extract_table_restore_sql(&path, ConnectionKind::Postgres, &["ghost".into()]).unwrap();
        assert!(missing.found_tables.is_empty());
        assert_eq!(missing.statement_count, 0);
        assert_eq!(missing.sql, "");
    }

    #[test]
    fn rejects_empty_or_invalid_table_input() {
        let path = temp_dump("invalid", MYSQL_DUMP);
        assert!(extract_table_restore_sql(&path, ConnectionKind::Mysql, &[]).is_err());
        assert!(extract_table_restore_sql(&path, ConnectionKind::Mysql, &["  ".into()]).is_err());
        assert!(extract_table_restore_sql(&path, ConnectionKind::Mysql, &["a b".into()]).is_err());
        // 去重：同一张表重复传入只记录一次
        let out = extract_table_restore_sql(
            &path,
            ConnectionKind::Mysql,
            &["orders".into(), "shop.orders".into()],
        )
        .unwrap();
        assert_eq!(out.found_tables, vec!["orders".to_string()]);
    }
}
