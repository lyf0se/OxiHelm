//! 数据传输的参数归一化、同连接交集检测与错误文案辅助（纯函数，无 I/O）。

use std::collections::HashSet;

use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError, OxiResult};

pub(super) fn cancelled_error(
    completed_tables: usize,
    total_tables: usize,
    rows_written: u64,
) -> OxiError {
    OxiError::Execution(format!(
        "数据传输已取消：已完成 {completed_tables}/{total_tables} 张表，已提交 {rows_written} 行；未提交批次事务已回滚，已提交批次保持写入"
    ))
}

/// 计算指定连接的有效数据库名（SQLite 固定 `main`，其余回退连接默认库）。
pub(super) fn effective_database(
    conn: &ConnectionSummary,
    requested: Option<&str>,
) -> Option<String> {
    // SQLite 单个文件只有一个主库（附加库不在传输范围内）：无论前端填写什么库名都归一化为 main，
    // 避免 `main` / `other` 等任意库名把同一文件的同一张表误判为不同库作用域。
    if conn.kind == ConnectionKind::Sqlite {
        return Some(String::from("main"));
    }
    if let Some(db) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(String::from(db));
    }
    conn.database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(super) fn normalize_source_tables(raw: &[String]) -> OxiResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    if out.is_empty() {
        return Err(OxiError::Validation(
            "请至少选择一个源表（sourceTables 不能为空）".into(),
        ));
    }
    Ok(out)
}

pub(super) fn resolve_target_tables(
    input: &[String],
    source_tables: &[String],
) -> OxiResult<Vec<String>> {
    let targets: Vec<String> = if input.iter().all(|t| t.trim().is_empty()) {
        source_tables.to_vec()
    } else {
        input.iter().map(|t| t.trim().to_string()).collect()
    };
    if targets.len() != source_tables.len() {
        return Err(OxiError::Validation(format!(
            "目标表映射数量（{}）必须与源表数量（{}）一致；同名传输可留空目标表列表",
            targets.len(),
            source_tables.len()
        )));
    }
    if targets.iter().any(|t| t.is_empty()) {
        return Err(OxiError::Validation(
            "目标表名不能为空（请为每张源表指定同名的目标表或显式映射）".into(),
        ));
    }
    for (idx, name) in targets.iter().enumerate() {
        if targets[..idx]
            .iter()
            .any(|prev| prev.eq_ignore_ascii_case(name))
        {
            return Err(OxiError::Validation(format!(
                "目标表不能重复映射同一张表：{name}"
            )));
        }
    }
    Ok(targets)
}

/// Oracle 目标表按显式目标 Schema 限定为 `OWNER.TABLE`（并归一化为大写），
/// 避免连接默认库为 Service Name 时把目标表写到当前用户 Schema 而非所选 OWNER。
/// 其它引擎或未显式指定目标 Schema 时原样返回。
pub(super) fn qualify_target_tables(
    kind: ConnectionKind,
    explicit_target_schema: Option<&str>,
    tables: Vec<String>,
) -> Vec<String> {
    if kind != ConnectionKind::Oracle {
        return tables;
    }
    let Some(owner) = explicit_target_schema
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return tables;
    };
    tables
        .into_iter()
        .map(|table| {
            let trimmed = table.trim();
            if trimmed.is_empty() || trimmed.contains('.') {
                trimmed.to_ascii_uppercase()
            } else {
                format!("{owner}.{trimmed}").to_ascii_uppercase()
            }
        })
        .collect()
}

/// 去掉单个标识符段的成对引号（`"x"` / `` `x` `` / `[x]`）并还原双写转义。
fn strip_ident_quotes(segment: &str) -> String {
    let trimmed = segment.trim();
    let mut chars = trimmed.chars();
    let (Some(first), Some(last)) = (chars.next(), trimmed.chars().last()) else {
        return trimmed.to_string();
    };
    if trimmed.len() < 2 {
        return trimmed.to_string();
    }
    if (first == '"' && last == '"') || (first == '`' && last == '`') {
        let inner = &trimmed[first.len_utf8()..trimmed.len() - last.len_utf8()];
        let doubled = format!("{first}{first}");
        return inner.replace(&doubled, &first.to_string());
    }
    if first == '[' && last == ']' {
        return trimmed[1..trimmed.len() - 1].replace("]]", "]");
    }
    trimmed.to_string()
}

/// 归一化表名：忽略限定名（取最后一段）、去除首尾引号/反引号/方括号并转小写，用于交集检测。
pub(super) fn normalize_table_ident(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut parts: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut quote: Option<char> = None;
    for ch in trimmed.chars() {
        match quote {
            Some(closing) => {
                if ch == closing {
                    quote = None;
                }
                buf.push(ch);
            }
            None => {
                if ch == '"' || ch == '`' {
                    quote = Some(ch);
                    buf.push(ch);
                } else if ch == '[' {
                    quote = Some(']');
                    buf.push(ch);
                } else if ch == '.' {
                    parts.push(std::mem::take(&mut buf));
                } else {
                    buf.push(ch);
                }
            }
        }
    }
    parts.push(buf);
    let last = parts.last().map(String::as_str).unwrap_or("");
    strip_ident_quotes(last).trim().to_ascii_lowercase()
}

/// 计算端点存储标识：SQLite 按规范化文件路径识别（不同连接条目指向同一文件也视为同一库），
/// 其余引擎按连接 ID 识别。
pub(super) fn endpoint_storage_key(
    kind: ConnectionKind,
    connection_id: &str,
    host: &str,
) -> String {
    if kind == ConnectionKind::Sqlite {
        let trimmed = host.trim();
        let canonical = std::fs::canonicalize(trimmed)
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| trimmed.to_string());
        format!("sqlite:{}", canonical.to_ascii_lowercase())
    } else {
        format!("conn:{connection_id}")
    }
}

/// 源/目标端点信息（用于同存储源表与目标表交集检测）。
pub(super) struct TransferEndpoints<'a> {
    pub(super) source_storage_key: &'a str,
    pub(super) target_storage_key: &'a str,
    pub(super) source_database: Option<&'a str>,
    pub(super) target_database: Option<&'a str>,
    pub(super) source_tables: &'a [String],
    pub(super) target_tables: &'a [String],
}

/// 检测同一存储、同一数据库作用域内源表与目标表的交集（大小写不敏感、忽略 schema 限定与引号）。
///
/// 只要存在交集，流式传输就可能先清空/写入仍在读取的源表，因此规划阶段必须直接拒绝（append 亦拒绝）。
/// 不同连接/存储或不同库作用域不存在读写互扰，返回空集合。
pub(super) fn same_connection_table_overlap(ep: &TransferEndpoints<'_>) -> Vec<String> {
    if ep.source_storage_key != ep.target_storage_key {
        return Vec::new();
    }
    let normalize_db = |db: Option<&str>| db.map(|d| d.trim().to_ascii_lowercase());
    // SQLite 的同一文件始终只有一个可操作库：忽略客户端填写的库名（main/other 等均指同一存储作用域）
    let sqlite_storage = ep.source_storage_key.starts_with("sqlite:");
    if !sqlite_storage && normalize_db(ep.source_database) != normalize_db(ep.target_database) {
        return Vec::new();
    }
    let source_set: HashSet<String> = ep
        .source_tables
        .iter()
        .map(|t| normalize_table_ident(t))
        .collect();
    let mut overlap: Vec<String> = Vec::new();
    for target in ep.target_tables {
        let normalized = normalize_table_ident(target);
        if source_set.contains(&normalized)
            && !overlap
                .iter()
                .any(|existing| normalize_table_ident(existing) == normalized)
        {
            overlap.push(target.clone());
        }
    }
    overlap
}

/// 判断目标表结构读取错误是否明确属于「表不存在」。
///
/// 仅明确的 not-found 文案返回 `true`；连接失败、认证/权限、超时、库不存在等其它错误一律 `false`，
/// 由调用方直接传播，避免把网络/权限故障误当成缺表而触发自动建表。
pub(super) fn is_table_not_found_error(kind: ConnectionKind, message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let infra_failure = [
        "connection",
        "refused",
        "timeout",
        "timed out",
        "access denied",
        "authentication",
        "permission",
        "denied",
        "network",
        "unreachable",
        "unknown database",
        "database \"",
        "does not exist: database",
    ];
    if infra_failure.iter().any(|needle| lower.contains(needle)) {
        return false;
    }
    let mentions_table =
        lower.contains("table") || lower.contains("relation") || lower.contains("object");
    match kind {
        ConnectionKind::Sqlite => lower.contains("no such table"),
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            (lower.contains("table")
                && (lower.contains("doesn't exist") || lower.contains("unknown table")))
                || lower.contains("unknown_table")
        }
        ConnectionKind::Postgres => {
            (lower.contains("relation") || lower.contains("table"))
                && lower.contains("does not exist")
        }
        ConnectionKind::Sqlserver => lower.contains("invalid object name"),
        ConnectionKind::Clickhouse => {
            (mentions_table
                && (lower.contains("doesn't exist") || lower.contains("does not exist")))
                || lower.contains("unknown_table")
        }
        ConnectionKind::Oracle => {
            lower.contains("ora-00942") || lower.contains("table or view does not exist")
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tables(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn oracle_target_tables_are_qualified_only_with_explicit_schema() {
        let tables = vec!["users".to_string(), "HR.ORDERS".to_string()];
        let qualified = qualify_target_tables(ConnectionKind::Oracle, Some("hr"), tables.clone());
        assert_eq!(
            qualified,
            vec!["HR.USERS".to_string(), "HR.ORDERS".to_string()]
        );
        // 未显式指定 Schema（例如 Service Name 默认值）时不得误加前缀
        assert_eq!(
            qualify_target_tables(ConnectionKind::Oracle, None, tables.clone()),
            tables
        );
        assert_eq!(
            qualify_target_tables(ConnectionKind::Oracle, Some("  "), tables.clone()),
            tables
        );
        // 其它引擎不受影响
        assert_eq!(
            qualify_target_tables(ConnectionKind::Postgres, Some("public"), tables.clone()),
            tables
        );
    }

    #[test]
    fn normalize_table_ident_handles_quotes_schema_and_case() {
        assert_eq!(normalize_table_ident(" Orders "), "orders");
        assert_eq!(normalize_table_ident("shop.orders"), "orders");
        assert_eq!(normalize_table_ident("`shop`.`Orders`"), "orders");
        assert_eq!(normalize_table_ident("\"public\".\"Orders\""), "orders");
        assert_eq!(normalize_table_ident("[dbo].[Orders]"), "orders");
        assert_eq!(normalize_table_ident("[dbo].[a]]b]"), "a]b");
        assert_eq!(normalize_table_ident("\"a.b\""), "a.b");
    }

    #[test]
    fn overlap_detects_same_connection_same_db_and_allows_cross_connection_or_db() {
        let src = tables(&["orders", "users"]);
        let dst = tables(&["ORDERS", "`shop`.`users`"]);
        let ep = TransferEndpoints {
            source_storage_key: "conn:c1",
            target_storage_key: "conn:c1",
            source_database: Some("shop"),
            target_database: Some("SHOP"),
            source_tables: &src,
            target_tables: &dst,
        };
        let overlap = same_connection_table_overlap(&ep);
        assert_eq!(overlap.len(), 2);
        assert_eq!(overlap[0], "ORDERS");
        assert_eq!(overlap[1], "`shop`.`users`");

        // 跨连接同名表允许
        let cross_conn = TransferEndpoints {
            source_storage_key: "conn:c1",
            target_storage_key: "conn:c2",
            source_database: Some("shop"),
            target_database: Some("shop"),
            source_tables: &src,
            target_tables: &tables(&["orders"]),
        };
        assert!(same_connection_table_overlap(&cross_conn).is_empty());

        // 同连接不同库作用域允许
        let cross_db = TransferEndpoints {
            source_storage_key: "conn:c1",
            target_storage_key: "conn:c1",
            source_database: Some("shop"),
            target_database: Some("archive"),
            source_tables: &src,
            target_tables: &tables(&["orders"]),
        };
        assert!(same_connection_table_overlap(&cross_db).is_empty());

        // 不同表名允许
        let disjoint = TransferEndpoints {
            source_storage_key: "conn:c1",
            target_storage_key: "conn:c1",
            source_database: None,
            target_database: None,
            source_tables: &tables(&["a"]),
            target_tables: &tables(&["b"]),
        };
        assert!(same_connection_table_overlap(&disjoint).is_empty());
    }

    #[test]
    fn not_found_error_classification_only_matches_explicit_missing_table() {
        assert!(is_table_not_found_error(
            ConnectionKind::Sqlite,
            "读取 SQLite 表结构失败: no such table: orders"
        ));
        assert!(is_table_not_found_error(
            ConnectionKind::Mysql,
            "Table 'shop.orders' doesn't exist"
        ));
        assert!(!is_table_not_found_error(
            ConnectionKind::Mysql,
            "Unknown database 'shop'"
        ));
        assert!(is_table_not_found_error(
            ConnectionKind::Postgres,
            "relation \"public.orders\" does not exist"
        ));
        assert!(!is_table_not_found_error(
            ConnectionKind::Postgres,
            "database \"shop\" does not exist"
        ));
        assert!(is_table_not_found_error(
            ConnectionKind::Sqlserver,
            "Invalid object name 'dbo.orders'."
        ));
        assert!(is_table_not_found_error(
            ConnectionKind::Clickhouse,
            "Code: 60. Table default.orders doesn't exist"
        ));
        assert!(is_table_not_found_error(
            ConnectionKind::Oracle,
            "ORA-00942: table or view does not exist"
        ));
        for kind in [
            ConnectionKind::Mysql,
            ConnectionKind::Postgres,
            ConnectionKind::Sqlite,
        ] {
            assert!(!is_table_not_found_error(kind, "connection refused"));
            assert!(!is_table_not_found_error(
                kind,
                "Access denied for user 'root'"
            ));
            assert!(!is_table_not_found_error(kind, "connection timed out"));
            assert!(!is_table_not_found_error(
                kind,
                "permission denied for table orders"
            ));
            assert!(!is_table_not_found_error(
                kind,
                "读取表结构失败: 网络不可达"
            ));
        }
    }
}
