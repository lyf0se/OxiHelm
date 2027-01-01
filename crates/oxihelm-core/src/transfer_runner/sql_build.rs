//! 跨库数据传输的 SQL 构造与类型映射纯函数（不触达任何 I/O，便于单测与风控文案复用）。

use oxihelm_types::{ConnectionKind, DbColumnMeta, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use oxihelm_db::sql_dump::{quote_ident, quote_table};

mod sql_ddl;
pub(crate) use sql_ddl::{build_create_table_sql, map_structure_for_target};

/// 传输写入模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransferMode {
    Append,
    Replace,
    Upsert,
}

impl TransferMode {
    pub(crate) fn parse(raw: &str) -> OxiResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "append" => Ok(Self::Append),
            "replace" => Ok(Self::Replace),
            "upsert" => Ok(Self::Upsert),
            other => Err(OxiError::Validation(format!(
                "不支持的传输写入模式：{other}（仅支持 append / replace / upsert）"
            ))),
        }
    }
}

/// 校验源端是否支持流式读取（`query_export::stream_query_export`）。
pub(crate) fn ensure_supported_source_kind(kind: ConnectionKind) -> OxiResult<()> {
    match kind {
        ConnectionKind::Mysql
        | ConnectionKind::Mariadb
        | ConnectionKind::Sqlite
        | ConnectionKind::Postgres
        | ConnectionKind::Sqlserver
        | ConnectionKind::Clickhouse
        | ConnectionKind::Oracle => Ok(()),
        other => Err(OxiError::Validation(format!(
            "源连接类型 {other:?} 不支持关系型流式读取，无法作为数据传输源端"
        ))),
    }
}

/// 校验目标端是否支持批量事务写入与指定写入模式。
pub(crate) fn ensure_supported_target_kind(
    kind: ConnectionKind,
    mode: TransferMode,
) -> OxiResult<()> {
    match kind {
        ConnectionKind::Mysql
        | ConnectionKind::Mariadb
        | ConnectionKind::Sqlite
        | ConnectionKind::Postgres
        | ConnectionKind::Sqlserver
        | ConnectionKind::Clickhouse => {}
        ConnectionKind::Oracle => {
            return Err(OxiError::Validation(
                "目标端暂不支持批量事务写入：Oracle（可改用 SQL 转储/导入）".into(),
            ));
        }
        other => {
            return Err(OxiError::Validation(format!(
                "目标连接类型 {other:?} 不支持批量事务写入"
            )));
        }
    }
    if mode == TransferMode::Upsert
        && !matches!(
            kind,
            ConnectionKind::Mysql
                | ConnectionKind::Mariadb
                | ConnectionKind::Sqlite
                | ConnectionKind::Postgres
        )
    {
        return Err(OxiError::Validation(format!(
            "Upsert 模式仅支持 MySQL / MariaDB / PostgreSQL / SQLite，当前目标引擎为 {kind:?}；请改用 append 或 replace，或先在目标库手动处理冲突"
        )));
    }
    Ok(())
}

/// 驱动展示层对二进制 / 未解码高精度数值使用的占位文本（与前端 `isBinaryPlaceholder` 对齐）。
fn is_lossy_placeholder(text: &str) -> bool {
    let trimmed = text.trim();
    if let Some(inner) = trimmed.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        let mut parts = inner.split_whitespace();
        let tag = parts.next().unwrap_or("");
        let rest: Vec<&str> = parts.collect();
        if matches!(tag, "BINARY" | "BLOB" | "NUMERIC") && rest.len() == 2 {
            let unit_ok = matches!(rest[1], "bytes" | "B");
            return unit_ok && !rest[0].is_empty() && rest[0].chars().all(|c| c.is_ascii_digit());
        }
        return false;
    }
    // 十六进制截断占位：0xDEAD... (4 B)
    if let Some(hex_part) = trimmed.strip_prefix("0x") {
        if let Some((digits, tail)) = hex_part.split_once(" (") {
            let hex_ok = digits
                .strip_suffix("...")
                .unwrap_or(digits)
                .chars()
                .all(|c| c.is_ascii_hexdigit());
            let tail_ok = tail
                .strip_suffix(')')
                .and_then(|s| s.strip_suffix(" B"))
                .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
            return hex_ok && tail_ok;
        }
    }
    false
}

fn is_numeric_sql_type(lower: &str) -> bool {
    lower.contains("int")
        || lower.contains("decimal")
        || lower.contains("numeric")
        || lower.contains("float")
        || lower.contains("double")
        || lower.contains("real")
        || lower.contains("serial")
        || lower.contains("number")
}

fn is_bool_sql_type(lower: &str) -> bool {
    lower == "bool" || lower == "boolean" || lower.starts_with("bit")
}

fn looks_like_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut idx = 0;
    if matches!(bytes[0], b'+' | b'-') {
        idx = 1;
    }
    let mut digits = 0usize;
    let mut dot_seen = false;
    while idx < bytes.len() {
        let ch = bytes[idx];
        if ch.is_ascii_digit() {
            digits += 1;
        } else if ch == b'.' && !dot_seen {
            dot_seen = true;
        } else if ch == b'e' || ch == b'E' {
            return digits > 0 && is_valid_exponent(&text[idx + 1..]);
        } else {
            return false;
        }
        idx += 1;
    }
    digits > 0
}

fn is_valid_exponent(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut idx = 0;
    if matches!(bytes[0], b'+' | b'-') {
        idx = 1;
    }
    if idx >= bytes.len() {
        return false;
    }
    bytes[idx..].iter().all(u8::is_ascii_digit)
}

fn quote_string_literal(kind: ConnectionKind, raw: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let escaped = raw
                .replace('\\', "\\\\")
                .replace('\0', "\\0")
                .replace('\r', "\\r")
                .replace('\n', "\\n")
                .replace('\'', "''");
            format!("'{escaped}'")
        }
        ConnectionKind::Clickhouse => {
            let escaped = raw.replace('\\', "\\\\").replace('\'', "''");
            format!("'{escaped}'")
        }
        ConnectionKind::Postgres if raw.contains('\\') => {
            let escaped = raw.replace('\\', "\\\\").replace('\'', "''");
            format!("E'{escaped}'")
        }
        ConnectionKind::Sqlserver => format!("N'{}'", raw.replace('\'', "''")),
        _ => format!("'{}'", raw.replace('\'', "''")),
    }
}

/// 按目标字段类型与方言把 JSON 单元格值格式化为安全 SQL 字面量。
///
/// 遇到二进制/高精度占位文本（`<BINARY N bytes>` 等）直接拒绝，避免把占位文本写入目标库。
pub(crate) fn format_value_literal(
    kind: ConnectionKind,
    value: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
) -> OxiResult<String> {
    let type_lower = col_meta
        .map(|m| m.data_type.to_ascii_lowercase())
        .unwrap_or_default();
    let target_is_numeric = is_numeric_sql_type(&type_lower);
    let target_is_bool = is_bool_sql_type(&type_lower);

    Ok(match value {
        JsonValue::Null => "NULL".to_string(),
        JsonValue::Bool(flag) => match kind {
            ConnectionKind::Sqlite | ConnectionKind::Sqlserver | ConnectionKind::Oracle => {
                if *flag { "1" } else { "0" }.to_string()
            }
            _ => if *flag { "TRUE" } else { "FALSE" }.to_string(),
        },
        JsonValue::Number(n) => n.to_string(),
        JsonValue::String(text) => {
            if is_lossy_placeholder(text) {
                return Err(OxiError::Validation(format!(
                    "源单元格为驱动占位文本「{}」，流式传输无法保真还原 BLOB / 高精度数值，已中止以避免写入占位文本；请改用 SQL 转储/导入导出该表",
                    text.trim()
                )));
            }
            let trimmed = text.trim();
            if target_is_numeric && looks_like_number(trimmed) {
                trimmed.to_string()
            } else if target_is_bool && (trimmed.eq_ignore_ascii_case("true") || trimmed == "1") {
                match kind {
                    ConnectionKind::Sqlite | ConnectionKind::Sqlserver | ConnectionKind::Oracle => {
                        "1".to_string()
                    }
                    _ => "TRUE".to_string(),
                }
            } else if target_is_bool && (trimmed.eq_ignore_ascii_case("false") || trimmed == "0") {
                match kind {
                    ConnectionKind::Sqlite | ConnectionKind::Sqlserver | ConnectionKind::Oracle => {
                        "0".to_string()
                    }
                    _ => "FALSE".to_string(),
                }
            } else {
                quote_string_literal(kind, text)
            }
        }
        other => quote_string_literal(kind, &other.to_string()),
    })
}

/// 将源查询列映射到目标表的实际列名与列元数据（精确匹配优先，其次忽略大小写）。
/// 源列在目标表中不存在时返回明确校验错误。
pub(crate) fn resolve_target_columns(
    source_columns: &[String],
    target_columns: &[DbColumnMeta],
) -> OxiResult<(Vec<String>, Vec<DbColumnMeta>)> {
    if source_columns.is_empty() {
        return Err(OxiError::Validation("源表没有可写入的列".into()));
    }
    let mut names = Vec::with_capacity(source_columns.len());
    let mut metas = Vec::with_capacity(source_columns.len());
    let mut missing = Vec::new();
    for src in source_columns {
        let exact = target_columns.iter().find(|c| c.name == *src);
        let matched = exact.or_else(|| {
            target_columns
                .iter()
                .find(|c| c.name.eq_ignore_ascii_case(src))
        });
        match matched {
            Some(meta) => {
                names.push(meta.name.clone());
                metas.push(meta.clone());
            }
            None => missing.push(src.clone()),
        }
    }
    if !missing.is_empty() {
        return Err(OxiError::Validation(format!(
            "源列在目标表中不存在：{}（请先在目标表补齐列，或关闭自动建表并手动建表后重试）",
            missing.join(", ")
        )));
    }
    Ok((names, metas))
}

fn upsert_suffix(
    kind: ConnectionKind,
    target_cols: &[String],
    pk_cols: &[String],
) -> OxiResult<String> {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let update_cols: Vec<String> = target_cols
                .iter()
                .filter(|c| !pk_cols.iter().any(|pk| pk.eq_ignore_ascii_case(c)))
                .map(|c| {
                    let q = quote_ident(kind, c);
                    format!("{q} = VALUES({q})")
                })
                .collect();
            if update_cols.is_empty() {
                let pk = pk_cols
                    .first()
                    .ok_or_else(|| OxiError::Validation("Upsert 需要目标表具有主键".into()))?;
                let q = quote_ident(kind, pk);
                Ok(format!(" ON DUPLICATE KEY UPDATE {q} = {q}"))
            } else {
                Ok(format!(
                    " ON DUPLICATE KEY UPDATE {}",
                    update_cols.join(", ")
                ))
            }
        }
        ConnectionKind::Sqlite | ConnectionKind::Postgres => {
            // ON CONFLICT (主键) DO UPDATE SET 非主键列 = EXCLUDED.列
            let pk_sql = pk_cols
                .iter()
                .map(|c| quote_ident(kind, c))
                .collect::<Vec<_>>()
                .join(", ");
            let update_cols: Vec<String> = target_cols
                .iter()
                .filter(|c| !pk_cols.iter().any(|pk| pk.eq_ignore_ascii_case(c)))
                .map(|c| {
                    let q = quote_ident(kind, c);
                    format!("{q} = EXCLUDED.{q}")
                })
                .collect();
            if update_cols.is_empty() {
                Ok(format!(" ON CONFLICT ({pk_sql}) DO NOTHING"))
            } else {
                Ok(format!(
                    " ON CONFLICT ({pk_sql}) DO UPDATE SET {}",
                    update_cols.join(", ")
                ))
            }
        }
        other => Err(OxiError::Validation(format!(
            "Upsert 模式不支持目标引擎 {other:?}"
        ))),
    }
}

/// 校验 Upsert 所需的主键元数据：MySQL 允许无主键但语义退化，因此统一要求目标表存在主键列。
pub(crate) fn collect_primary_keys(target_columns: &[DbColumnMeta]) -> Vec<String> {
    target_columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| c.name.clone())
        .collect()
}

/// 构造一批多行 INSERT 所需的上下文（避免多参数函数，便于流式写入复用）。
#[derive(Clone, Copy)]
pub(crate) struct InsertSqlSpec<'a> {
    pub(crate) kind: ConnectionKind,
    pub(crate) database: Option<&'a str>,
    pub(crate) table: &'a str,
    pub(crate) target_cols: &'a [String],
    pub(crate) target_metas: &'a [DbColumnMeta],
    pub(crate) pk_cols: &'a [String],
    pub(crate) mode: TransferMode,
}

/// 构造一批行的多行 INSERT（含 append/replace/upsert 方言差异）。
pub(crate) fn build_batch_insert_sql(
    spec: &InsertSqlSpec<'_>,
    rows: &[Vec<JsonValue>],
) -> OxiResult<String> {
    let InsertSqlSpec {
        kind,
        database,
        table,
        target_cols,
        target_metas,
        pk_cols,
        mode,
    } = *spec;
    if target_cols.is_empty() {
        return Err(OxiError::Validation("目标表列不能为空".into()));
    }
    if rows.is_empty() {
        return Err(OxiError::Validation("没有可写入的数据行".into()));
    }
    if pk_cols.is_empty() && mode == TransferMode::Upsert {
        return Err(OxiError::Validation(
            "Upsert 模式需要目标表具有主键（当前未识别到主键列），请改用 append/replace 或补充主键"
                .into(),
        ));
    }
    let q_table = quote_table(kind, database, table);
    let cols_sql = target_cols
        .iter()
        .map(|c| quote_ident(kind, c))
        .collect::<Vec<_>>()
        .join(", ");

    let verb = "INSERT INTO";

    let mut tuples = Vec::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        if row.len() != target_cols.len() {
            return Err(OxiError::Validation(format!(
                "源数据第 {} 行列数 {} 与目标列数 {} 不一致",
                row_idx + 1,
                row.len(),
                target_cols.len()
            )));
        }
        let mut formatted = Vec::with_capacity(row.len());
        for (idx, value) in row.iter().enumerate() {
            let meta = target_metas.get(idx);
            formatted.push(format_value_literal(kind, value, meta)?);
        }
        tuples.push(format!("({})", formatted.join(", ")));
    }

    let suffix = if mode == TransferMode::Upsert {
        upsert_suffix(kind, target_cols, pk_cols)?
    } else {
        String::new()
    };
    Ok(format!(
        "{verb} {q_table} ({cols_sql}) VALUES {}{suffix};",
        tuples.join(", ")
    ))
}

/// 目标表清空语句（SQLite 不支持 TRUNCATE，统一降级为无 WHERE 的 DELETE）。
pub(crate) fn build_clear_target_sql(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
) -> String {
    let q = quote_table(kind, database, table);
    if kind == ConnectionKind::Sqlite {
        format!("DELETE FROM {q};")
    } else {
        format!("TRUNCATE TABLE {q};")
    }
}

/// 构造代表性风控命令所需的上下文（避免多参数函数）。
#[derive(Clone, Copy)]
pub(crate) struct RiskCommandSpec<'a> {
    pub(crate) kind: ConnectionKind,
    pub(crate) database: Option<&'a str>,
    pub(crate) table: &'a str,
    pub(crate) insert_cols: &'a [String],
    pub(crate) pk_cols: &'a [String],
    pub(crate) mode: TransferMode,
    pub(crate) will_clear: bool,
    pub(crate) create_sql: Option<&'a str>,
}

/// 为服务端风控评估构造代表性命令文本（覆盖自动建表、前置清空与写入语义）。
pub(crate) fn build_risk_command(spec: &RiskCommandSpec<'_>) -> OxiResult<String> {
    let RiskCommandSpec {
        kind,
        database,
        table,
        insert_cols,
        pk_cols,
        mode,
        will_clear,
        create_sql,
    } = *spec;
    let mut parts: Vec<String> = Vec::new();
    if let Some(create) = create_sql {
        parts.push(create.to_string());
    }
    if will_clear {
        parts.push(build_clear_target_sql(kind, database, table));
    }
    let q_table = quote_table(kind, database, table);
    let cols_sql = if insert_cols.is_empty() {
        String::new()
    } else {
        format!(
            " ({})",
            insert_cols
                .iter()
                .map(|c| quote_ident(kind, c))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let placeholders = if insert_cols.is_empty() {
        "NULL".to_string()
    } else {
        vec!["NULL"; insert_cols.len()].join(", ")
    };
    let suffix = if mode == TransferMode::Upsert {
        if pk_cols.is_empty() {
            // 交由后续校验给出明确错误；此处仅用于代表性风控文本
            String::new()
        } else {
            upsert_suffix(kind, insert_cols, pk_cols)?
        }
    } else {
        String::new()
    };
    parts.push(format!(
        "INSERT INTO {q_table}{cols_sql} VALUES ({placeholders}){suffix};"
    ));
    Ok(parts.join("\n"))
}

#[cfg(test)]
#[path = "sql_build_tests.rs"]
mod tests;
