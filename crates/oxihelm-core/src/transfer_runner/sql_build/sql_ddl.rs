//! 自动建表的源类型归类与目标方言类型映射（`sql_build` 子模块，避免单文件超 600 行）。

use oxihelm_db::sql_dump::{quote_ident, quote_table};
use oxihelm_types::{ConnectionKind, DbColumnMeta, DbTableStructure, OxiError, OxiResult};

/// 将源列类型归类为可移植的通用类型族。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PortableType {
    Integer,
    Float,
    Decimal,
    Bool,
    Text,
    Binary,
    Date,
    DateTime,
    Json,
}

fn classify_source_type(raw: &str) -> OxiResult<PortableType> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Err(OxiError::Validation(
            "源列缺少类型信息，无法自动建表".into(),
        ));
    }
    let base = lower.split('(').next().unwrap_or("").trim();
    let base = base.split_whitespace().next().unwrap_or(base);
    if base.contains("bool") || base == "bit" {
        return Ok(PortableType::Bool);
    }
    if base.contains("json") {
        return Ok(PortableType::Json);
    }
    if base.contains("bytea")
        || base.contains("blob")
        || base.contains("binary")
        || base == "image"
        || base == "raw"
    {
        return Ok(PortableType::Binary);
    }
    if base == "date" {
        return Ok(PortableType::Date);
    }
    if base.contains("timestamp") || base.contains("datetime") {
        return Ok(PortableType::DateTime);
    }
    if base.contains("decimal")
        || base.contains("numeric")
        || base.contains("number")
        || base.contains("money")
        || base == "dec"
    {
        return Ok(PortableType::Decimal);
    }
    if base.contains("float") || base.contains("double") || base == "real" {
        return Ok(PortableType::Float);
    }
    if base.contains("int") || base.contains("serial") {
        return Ok(PortableType::Integer);
    }
    if base.contains("char")
        || base.contains("text")
        || base.contains("clob")
        || base.contains("string")
        || base.contains("enum")
        || base.contains("set")
        || base.contains("uuid")
        || base.contains("time")
        || base.contains("interval")
        || base.contains("xml")
    {
        return Ok(PortableType::Text);
    }
    Err(OxiError::Validation(format!(
        "自动建表无法映射源列类型「{raw}」，请先在目标库手动建表后关闭自动建表再重试"
    )))
}

fn portable_sql_type(target: ConnectionKind, portable: PortableType) -> &'static str {
    match (target, portable) {
        (ConnectionKind::Sqlite, PortableType::Integer) => "INTEGER",
        (ConnectionKind::Sqlite, PortableType::Float) => "REAL",
        (ConnectionKind::Sqlite, PortableType::Decimal) => "NUMERIC",
        (ConnectionKind::Sqlite, PortableType::Bool) => "INTEGER",
        (ConnectionKind::Sqlite, PortableType::Text) => "TEXT",
        (ConnectionKind::Sqlite, PortableType::Binary) => "BLOB",
        (ConnectionKind::Sqlite, PortableType::Date) => "TEXT",
        (ConnectionKind::Sqlite, PortableType::DateTime) => "TEXT",
        (ConnectionKind::Sqlite, PortableType::Json) => "TEXT",

        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Integer) => "BIGINT",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Float) => "DOUBLE",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Decimal) => {
            "DECIMAL(38,10)"
        }
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Bool) => "TINYINT(1)",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Text) => "LONGTEXT",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Binary) => "LONGBLOB",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Date) => "DATE",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::DateTime) => "DATETIME",
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, PortableType::Json) => "JSON",

        (ConnectionKind::Postgres, PortableType::Integer) => "BIGINT",
        (ConnectionKind::Postgres, PortableType::Float) => "DOUBLE PRECISION",
        (ConnectionKind::Postgres, PortableType::Decimal) => "NUMERIC",
        (ConnectionKind::Postgres, PortableType::Bool) => "BOOLEAN",
        (ConnectionKind::Postgres, PortableType::Text) => "TEXT",
        (ConnectionKind::Postgres, PortableType::Binary) => "BYTEA",
        (ConnectionKind::Postgres, PortableType::Date) => "DATE",
        (ConnectionKind::Postgres, PortableType::DateTime) => "TIMESTAMP",
        (ConnectionKind::Postgres, PortableType::Json) => "JSONB",

        (ConnectionKind::Sqlserver, PortableType::Integer) => "BIGINT",
        (ConnectionKind::Sqlserver, PortableType::Float) => "FLOAT",
        (ConnectionKind::Sqlserver, PortableType::Decimal) => "DECIMAL(38,10)",
        (ConnectionKind::Sqlserver, PortableType::Bool) => "BIT",
        (ConnectionKind::Sqlserver, PortableType::Text) => "NVARCHAR(MAX)",
        (ConnectionKind::Sqlserver, PortableType::Binary) => "VARBINARY(MAX)",
        (ConnectionKind::Sqlserver, PortableType::Date) => "DATE",
        (ConnectionKind::Sqlserver, PortableType::DateTime) => "DATETIME2",
        (ConnectionKind::Sqlserver, PortableType::Json) => "NVARCHAR(MAX)",

        (ConnectionKind::Clickhouse, PortableType::Integer) => "Int64",
        (ConnectionKind::Clickhouse, PortableType::Float) => "Float64",
        (ConnectionKind::Clickhouse, PortableType::Decimal) => "Decimal(38,10)",
        (ConnectionKind::Clickhouse, PortableType::Bool) => "UInt8",
        (ConnectionKind::Clickhouse, PortableType::Text) => "String",
        (ConnectionKind::Clickhouse, PortableType::Binary) => "String",
        (ConnectionKind::Clickhouse, PortableType::Date) => "Date",
        (ConnectionKind::Clickhouse, PortableType::DateTime) => "DateTime",
        (ConnectionKind::Clickhouse, PortableType::Json) => "String",

        (_, PortableType::Integer) => "INTEGER",
        (_, PortableType::Float) => "DOUBLE PRECISION",
        (_, PortableType::Decimal) => "DECIMAL(38,10)",
        (_, PortableType::Bool) => "BOOLEAN",
        (_, PortableType::Text) => "TEXT",
        (_, PortableType::Binary) => "BLOB",
        (_, PortableType::Date) => "DATE",
        (_, PortableType::DateTime) => "TIMESTAMP",
        (_, PortableType::Json) => "TEXT",
    }
}

/// 由源表结构推导目标表的列元数据（用于自动建表后的 upsert 主键识别与字面量类型格式化）。
pub(crate) fn map_structure_for_target(
    target: ConnectionKind,
    source: &DbTableStructure,
) -> OxiResult<Vec<DbColumnMeta>> {
    if source.columns.is_empty() {
        return Err(OxiError::Validation(format!(
            "无法读取源表 {} 的字段结构，自动建表缺少列定义",
            source.table
        )));
    }
    let mut mapped = Vec::with_capacity(source.columns.len());
    for col in &source.columns {
        let portable = classify_source_type(&col.data_type)?;
        mapped.push(DbColumnMeta {
            name: col.name.clone(),
            data_type: portable_sql_type(target, portable).to_string(),
            nullable: col.nullable,
            is_primary_key: col.is_primary_key,
            default_value: portable_default_for_target(
                target,
                col.default_value.as_deref(),
                portable,
            ),
            extra: None,
            comment: None,
        });
    }
    Ok(mapped)
}

/// 布尔默认值按目标方言归一化（SQLite / SQL Server / Oracle 用 `1`/`0`，其余用 `TRUE`/`FALSE`）。
fn target_bool_literal(kind: ConnectionKind, flag: bool) -> &'static str {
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

/// 去除包裹整个表达式的最外层括号（如 SQL Server `((0))` → `0`）。
fn strip_outer_parens(mut value: &str) -> &str {
    loop {
        let bytes = value.as_bytes();
        if bytes.len() < 2 || bytes[0] != b'(' || bytes[bytes.len() - 1] != b')' {
            return value;
        }
        let mut depth = 0usize;
        let mut wraps_all = false;
        for (idx, byte) in bytes.iter().enumerate() {
            match byte {
                b'(' => depth += 1,
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        wraps_all = idx == bytes.len() - 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        if !wraps_all {
            return value;
        }
        value = value[1..value.len() - 1].trim();
    }
}

fn looks_like_numeric_literal(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut idx = usize::from(matches!(bytes[0], b'+' | b'-'));
    let mut digits = 0usize;
    let mut dot_seen = false;
    while idx < bytes.len() {
        match bytes[idx] {
            b'0'..=b'9' => digits += 1,
            b'.' if !dot_seen => dot_seen = true,
            b'e' | b'E' => {
                if digits == 0 {
                    return false;
                }
                let rest = &bytes[idx + 1..];
                let start = usize::from(matches!(rest.first(), Some(b'+' | b'-')));
                return rest.len() > start && rest[start..].iter().all(u8::is_ascii_digit);
            }
            _ => return false,
        }
        idx += 1;
    }
    digits > 0
}

/// 仅接受标准单引号字符串字面量（内部 `''` 转义，无反斜杠/换行跨方言歧义）。
fn is_standard_string_literal(value: &str) -> bool {
    if value.len() < 2 || !value.starts_with('\'') || !value.ends_with('\'') {
        return false;
    }
    let inner = &value[1..value.len() - 1];
    if inner.contains('\\') || inner.contains('\n') || inner.contains('\r') {
        return false;
    }
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\'' && chars.next() != Some('\'') {
            return false;
        }
    }
    true
}

/// 将源列默认值映射为跨方言可移植的默认值表达式；方言强相关表达式（序列/函数/类型转换）返回 `None` 跳过。
fn portable_default_for_target(
    kind: ConnectionKind,
    raw: Option<&str>,
    portable: PortableType,
) -> Option<String> {
    let value = strip_outer_parens(raw?.trim());
    if value.is_empty() {
        return None;
    }
    let upper = value.to_ascii_uppercase();
    if upper == "NULL" {
        return None;
    }
    if portable == PortableType::Bool {
        let lower = value.to_ascii_lowercase();
        let flag = match lower.as_str() {
            "true" | "t" | "1" | "'1'" => Some(true),
            "false" | "f" | "0" | "'0'" => Some(false),
            _ => None,
        };
        return flag.map(|f| String::from(target_bool_literal(kind, f)));
    }
    if matches!(
        upper.as_str(),
        "CURRENT_TIMESTAMP" | "CURRENT_DATE" | "CURRENT_TIME"
    ) {
        return Some(upper);
    }
    if matches!(
        upper.as_str(),
        "CURRENT_TIMESTAMP()" | "NOW()" | "GETDATE()"
    ) {
        return Some(String::from("CURRENT_TIMESTAMP"));
    }
    if looks_like_numeric_literal(value) || is_standard_string_literal(value) {
        return Some(String::from(value));
    }
    None
}

/// 自动建表列类型：主键列必须使用目标方言可索引的有界类型（超长文本/二进制主键会导致建表失败）。
fn column_sql_type(kind: ConnectionKind, col: &DbColumnMeta) -> String {
    if !col.is_primary_key {
        return col.data_type.clone();
    }
    let lower = col.data_type.trim().to_ascii_lowercase();
    let text_like = lower.contains("text")
        || lower.contains("clob")
        || lower.contains("char")
        || lower.contains("string")
        || lower.contains("json");
    let binary_like = lower.contains("blob") || lower.contains("binary") || lower.contains("bytea");
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if text_like {
                return "VARCHAR(255)".into();
            }
            if binary_like {
                return "VARBINARY(255)".into();
            }
        }
        ConnectionKind::Sqlserver => {
            if text_like {
                return "NVARCHAR(450)".into();
            }
            if binary_like {
                return "VARBINARY(450)".into();
            }
        }
        ConnectionKind::Postgres => {
            // PostgreSQL btree 索引没有 json/jsonb 默认操作符类，主键列降级为 TEXT
            if lower.contains("json") {
                return "TEXT".into();
            }
        }
        _ => {}
    }
    col.data_type.clone()
}

/// 渲染建表语句（列 + 可移植默认值 + 主键 + 额外内联约束，供 `build_create_table_sql` 与自动建表语句组共用）。
fn render_create_table_sql(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
    target_columns: &[DbColumnMeta],
    inline_constraints: &[String],
) -> OxiResult<String> {
    if target_columns.is_empty() {
        return Err(OxiError::Validation("自动建表缺少列定义".into()));
    }
    let q_table = quote_table(kind, database, table);
    let mut defs = Vec::with_capacity(target_columns.len() + inline_constraints.len() + 1);
    for col in target_columns {
        let null_sql = if col.nullable { "" } else { " NOT NULL" };
        // ClickHouse 列定义不追加 DEFAULT/NOT NULL 组合，保持既有 MergeTree 形态
        let default_sql = if kind == ConnectionKind::Clickhouse {
            String::new()
        } else {
            col.default_value
                .as_deref()
                .map(|v| format!(" DEFAULT {v}"))
                .unwrap_or_default()
        };
        defs.push(format!(
            "{} {}{}{}",
            quote_ident(kind, &col.name),
            column_sql_type(kind, col),
            default_sql,
            null_sql
        ));
    }
    let pk_cols: Vec<String> = target_columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| quote_ident(kind, &c.name))
        .collect();
    if kind == ConnectionKind::Clickhouse {
        // ClickHouse 不支持传统 PRIMARY KEY 约束语句，使用 MergeTree 默认排序键（列类型均为非 Nullable）
        return Ok(format!(
            "CREATE TABLE IF NOT EXISTS {q_table} ({}) ENGINE = MergeTree ORDER BY tuple();",
            defs.join(", ")
        ));
    }
    if !pk_cols.is_empty() {
        defs.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
    }
    defs.extend(inline_constraints.iter().cloned());
    let body = defs.join(", ");
    if kind == ConnectionKind::Sqlserver {
        let object_name = q_table.replace('\'', "''");
        return Ok(format!(
            "IF OBJECT_ID(N'{object_name}', N'U') IS NULL BEGIN CREATE TABLE {q_table} ({body}); END;"
        ));
    }
    Ok(format!("CREATE TABLE IF NOT EXISTS {q_table} ({body});"))
}

/// 生成自动建表语句（仅列与主键约束；默认值在 `map_structure_for_target` 已映射为可移植表达式）。
///
/// - SQLite / PostgreSQL / MySQL / MariaDB / ClickHouse 使用 `CREATE TABLE IF NOT EXISTS`；
/// - SQL Server 不支持 `CREATE TABLE IF NOT EXISTS`，改为 `IF OBJECT_ID(N'...', N'U') IS NULL BEGIN ... END`；
/// - 文本/二进制主键（如 MySQL `LONGTEXT`、SQL Server `NVARCHAR(MAX)`）改用可索引有界类型。
#[cfg(test)]
pub(crate) fn build_create_table_sql(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
    target_columns: &[DbColumnMeta],
) -> OxiResult<String> {
    render_create_table_sql(kind, database, table, target_columns, &[])
}

mod constraints;
pub(crate) use constraints::build_auto_create_statements;
