//! 跨模块统一的 SQL 值字面量格式化（`data_import` 向导导入与 `transfer_runner` 流式传输共用同一真相）。
//!
//! 规则：
//! - 字符串按目标方言转义：MySQL/MariaDB 反斜杠转义 + `''`；ClickHouse 反斜杠转义 + `''`；
//!   PostgreSQL 含反斜杠时使用 `E'...'`；SQL Server 使用 `N'...'` 前缀；其余使用 `''` 双写；
//! - 布尔值：SQLite / SQL Server / Oracle 输出 `1` / `0`，其余引擎输出 `TRUE` / `FALSE`；
//! - 目标列类型为数值时，形如数字的字符串按数值字面量输出；布尔列按布尔字面量输出；
//! - 流式传输路径（`reject_lossy_placeholders = true`）遇到驱动占位文本（`<BINARY N bytes>` 等）直接拒绝；
//!   向导导入路径把单元格视为用户真实数据（允许字面量文本恰为 `<BINARY 4 bytes>`）。

use oxihelm_types::{ConnectionKind, DbColumnMeta, OxiError, OxiResult};
use serde_json::Value as JsonValue;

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

/// 判断字符串是否呈现为十进制数字字面量（支持符号、小数点与科学计数法）。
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

/// 按目标方言转义并引用字符串字面量。
pub(crate) fn quote_string_literal(kind: ConnectionKind, raw: &str) -> String {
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

fn bool_literal(kind: ConnectionKind, flag: bool) -> &'static str {
    match kind {
        ConnectionKind::Sqlite | ConnectionKind::Sqlserver | ConnectionKind::Oracle => {
            if flag {
                "1"
            } else {
                "0"
            }
        }
        _ => {
            if flag {
                "TRUE"
            } else {
                "FALSE"
            }
        }
    }
}

fn format_impl(
    kind: ConnectionKind,
    value: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
    reject_lossy_placeholders: bool,
) -> OxiResult<String> {
    let type_lower = col_meta
        .map(|m| m.data_type.to_ascii_lowercase())
        .unwrap_or_default();
    let target_is_numeric = is_numeric_sql_type(&type_lower);
    let target_is_bool = is_bool_sql_type(&type_lower);

    Ok(match value {
        JsonValue::Null => "NULL".to_string(),
        JsonValue::Bool(flag) => bool_literal(kind, *flag).to_string(),
        JsonValue::Number(n) => n.to_string(),
        JsonValue::String(text) => {
            if reject_lossy_placeholders && is_lossy_placeholder(text) {
                return Err(OxiError::Validation(format!(
                    "源单元格为驱动占位文本「{}」，流式传输无法保真还原 BLOB / 高精度数值，已中止以避免写入占位文本；请改用 SQL 转储/导入导出该表",
                    text.trim()
                )));
            }
            let trimmed = text.trim();
            if target_is_numeric && looks_like_number(trimmed) {
                trimmed.to_string()
            } else if target_is_bool && (trimmed.eq_ignore_ascii_case("true") || trimmed == "1") {
                bool_literal(kind, true).to_string()
            } else if target_is_bool && (trimmed.eq_ignore_ascii_case("false") || trimmed == "0") {
                bool_literal(kind, false).to_string()
            } else {
                quote_string_literal(kind, text)
            }
        }
        other => quote_string_literal(kind, &other.to_string()),
    })
}

/// 流式传输路径：按目标字段类型与方言格式化 JSON 单元格值；驱动占位文本（BLOB/高精度数值占位）直接拒绝。
pub fn format_value_literal(
    kind: ConnectionKind,
    value: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
) -> OxiResult<String> {
    format_impl(kind, value, col_meta, true)
}

/// 向导导入路径：与 `format_value_literal` 共用同一套方言转义/布尔/数值规则，但把单元格视为用户真实数据
/// （允许文本内容恰好形如 `<BINARY 4 bytes>`）。
pub fn format_value_literal_allow_placeholder(
    kind: ConnectionKind,
    value: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
) -> String {
    format_impl(kind, value, col_meta, false).unwrap_or_else(|_| "NULL".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn col(name: &str, data_type: &str) -> DbColumnMeta {
        DbColumnMeta {
            name: name.to_string(),
            data_type: data_type.to_string(),
            nullable: true,
            is_primary_key: false,
            default_value: None,
            extra: None,
            comment: None,
        }
    }

    #[test]
    fn string_quoting_matches_dialect_escaping_rules() {
        assert_eq!(
            quote_string_literal(ConnectionKind::Mysql, "a'b\\c\n"),
            "'a''b\\\\c\\n'"
        );
        assert_eq!(
            quote_string_literal(ConnectionKind::Clickhouse, "a\\b'"),
            "'a\\\\b'''"
        );
        assert_eq!(
            quote_string_literal(ConnectionKind::Postgres, "a'b"),
            "'a''b'"
        );
        assert_eq!(
            quote_string_literal(ConnectionKind::Postgres, "a\\b"),
            "E'a\\\\b'"
        );
        assert_eq!(
            quote_string_literal(ConnectionKind::Sqlserver, "O'Brien"),
            "N'O''Brien'"
        );
        assert_eq!(
            quote_string_literal(ConnectionKind::Sqlite, "a'b"),
            "'a''b'"
        );
    }

    #[test]
    fn bool_literals_are_engine_safe_for_sqlserver_oracle_and_sqlite() {
        let meta = col("flag", "BOOLEAN");
        for kind in [
            ConnectionKind::Sqlite,
            ConnectionKind::Sqlserver,
            ConnectionKind::Oracle,
        ] {
            assert_eq!(
                format_value_literal(kind, &json!(true), Some(&meta)).unwrap(),
                "1"
            );
            assert_eq!(
                format_value_literal(kind, &json!(false), Some(&meta)).unwrap(),
                "0"
            );
            assert_eq!(
                format_value_literal(kind, &json!("true"), Some(&meta)).unwrap(),
                "1"
            );
        }
        for kind in [
            ConnectionKind::Postgres,
            ConnectionKind::Mysql,
            ConnectionKind::Clickhouse,
        ] {
            assert_eq!(
                format_value_literal(kind, &json!(true), Some(&meta)).unwrap(),
                "TRUE"
            );
            assert_eq!(
                format_value_literal(kind, &json!(false), Some(&meta)).unwrap(),
                "FALSE"
            );
        }
    }

    #[test]
    fn placeholder_policy_differs_between_transfer_and_import_paths() {
        let meta = col("payload", "TEXT");
        let placeholder = json!("<BINARY 12 bytes>");
        let err =
            format_value_literal(ConnectionKind::Sqlite, &placeholder, Some(&meta)).unwrap_err();
        assert!(err.to_string().contains("占位文本"), "{err}");
        // 向导导入路径允许用户真实数据字面量恰为占位样式文本
        assert_eq!(
            format_value_literal_allow_placeholder(
                ConnectionKind::Sqlite,
                &placeholder,
                Some(&meta)
            ),
            "'<BINARY 12 bytes>'"
        );
        // 十六进制截断占位同样只被流式路径拒绝
        let hex = json!("0xDEAD... (4 B)");
        assert!(format_value_literal(ConnectionKind::Sqlite, &hex, Some(&meta)).is_err());
        assert_eq!(
            format_value_literal_allow_placeholder(ConnectionKind::Sqlite, &hex, Some(&meta)),
            "'0xDEAD... (4 B)'"
        );
        // 普通真正二进制占位写法（非占位符）两边都不拒绝
        assert_eq!(
            format_value_literal(ConnectionKind::Postgres, &json!("<BINARY>"), Some(&meta))
                .unwrap(),
            "'<BINARY>'"
        );
    }

    #[test]
    fn numeric_and_bool_typed_columns_emit_unquoted_literals() {
        let num = col("amount", "DECIMAL(10,2)");
        let text = col("note", "TEXT");
        assert_eq!(
            format_value_literal(ConnectionKind::Postgres, &json!("-12.5"), Some(&num)).unwrap(),
            "-12.5"
        );
        assert_eq!(
            format_value_literal(ConnectionKind::Postgres, &json!("1e-3"), Some(&num)).unwrap(),
            "1e-3"
        );
        assert_eq!(
            format_value_literal(ConnectionKind::Postgres, &json!("10"), Some(&text)).unwrap(),
            "'10'"
        );
        assert_eq!(
            format_value_literal(ConnectionKind::Sqlserver, &json!("10.5"), Some(&num)).unwrap(),
            "10.5"
        );
        assert_eq!(
            format_value_literal(ConnectionKind::Oracle, &json!(null), Some(&num)).unwrap(),
            "NULL"
        );
    }
}
