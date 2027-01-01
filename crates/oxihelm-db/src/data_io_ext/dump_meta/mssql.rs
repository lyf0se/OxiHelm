//! SQL Server 转储会话内的表结构读取（复用快照连接查询 INFORMATION_SCHEMA / sys.*）。

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbColumnMeta, DbIndexMeta, DbTableStructure, OxiResult,
};

use super::{bool_cell, int_cell, quote, sql_lit, text_cell};
use crate::sql_dump_conn::DumpConn;

fn split_mssql_schema_table(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim();
    if let Some((schema, tbl)) = trimmed.split_once('.') {
        let s = schema
            .trim()
            .trim_matches(|c| c == '[' || c == ']' || c == '"');
        let t = tbl
            .trim()
            .trim_matches(|c| c == '[' || c == ']' || c == '"');
        if !s.is_empty() && !t.is_empty() {
            return (s, t);
        }
    }
    (
        "dbo",
        trimmed.trim_matches(|c| c == '[' || c == ']' || c == '"'),
    )
}

fn format_mssql_type(
    base: &str,
    char_len: Option<i64>,
    num_prec: Option<i64>,
    num_scale: Option<i64>,
) -> String {
    let lower = base.to_lowercase();
    if matches!(
        lower.as_str(),
        "varchar" | "nvarchar" | "char" | "nchar" | "varbinary" | "binary"
    ) {
        if let Some(len) = char_len {
            if len == -1 {
                return format!("{base}(MAX)");
            }
            return format!("{base}({len})");
        }
    }
    if matches!(lower.as_str(), "decimal" | "numeric") {
        if let Some(p) = num_prec {
            return format!("{base}({p},{})", num_scale.unwrap_or(0));
        }
    }
    base.to_string()
}

pub(super) async fn mssql_structure(
    conn: &mut DumpConn,
    conn_info: &ConnectionSummary,
    db_opt: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let db_name = db_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("master")
        .to_string();
    let (schema_name, table_name) = split_mssql_schema_table(table);
    let s_lit = sql_lit(schema_name);
    let t_lit = sql_lit(table_name);
    let cols_page = conn
        .fetch_page(&format!(
            "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH, c.NUMERIC_PRECISION, c.NUMERIC_SCALE, \
                    c.IS_NULLABLE, c.COLUMN_DEFAULT, \
                    COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') AS is_identity \
             FROM INFORMATION_SCHEMA.COLUMNS c WHERE c.TABLE_SCHEMA = {s_lit} AND c.TABLE_NAME = {t_lit} \
             ORDER BY c.ORDINAL_POSITION"
        ))
        .await?;
    let mut pk_cols: Vec<String> = Vec::new();
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_page) = conn
        .fetch_page(&format!(
            "SELECT i.name, i.is_unique, i.is_primary_key, i.type_desc, col.name AS col_name \
             FROM sys.indexes i \
             INNER JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id \
             INNER JOIN sys.columns col ON ic.object_id = col.object_id AND ic.column_id = col.column_id \
             INNER JOIN sys.tables t ON i.object_id = t.object_id \
             INNER JOIN sys.schemas s ON t.schema_id = s.schema_id \
             WHERE s.name = {s_lit} AND t.name = {t_lit} AND i.name IS NOT NULL AND ic.is_included_column = 0 \
             ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal"
        ))
        .await
    {
        for r in &idx_page.rows {
            let idx_name = text_cell(r, 0).unwrap_or_default();
            if idx_name.is_empty() {
                continue;
            }
            let is_unique = bool_cell(r, 1);
            let is_primary = bool_cell(r, 2);
            let type_desc = text_cell(r, 3);
            let col_name = text_cell(r, 4).unwrap_or_default();
            if is_primary && !col_name.is_empty() && !pk_cols.contains(&col_name) {
                pk_cols.push(col_name.clone());
            }
            if let Some(existing) = indexes.iter_mut().find(|i| i.name == idx_name) {
                if !col_name.is_empty() {
                    existing.columns.push(col_name);
                }
            } else {
                indexes.push(DbIndexMeta {
                    name: idx_name,
                    columns: if col_name.is_empty() {
                        Vec::new()
                    } else {
                        vec![col_name]
                    },
                    is_unique,
                    is_primary,
                    index_type: type_desc,
                });
            }
        }
    }
    let columns: Vec<DbColumnMeta> = cols_page
        .rows
        .iter()
        .map(|r| {
            let name = text_cell(r, 0).unwrap_or_default();
            let data_type = format_mssql_type(
                &text_cell(r, 1).unwrap_or_else(|| "nvarchar".into()),
                int_cell(r, 2),
                int_cell(r, 3),
                int_cell(r, 4),
            );
            let nullable = text_cell(r, 5).is_some_and(|s| s.eq_ignore_ascii_case("YES"));
            let default_value = text_cell(r, 6);
            let is_identity = int_cell(r, 7).unwrap_or(0) == 1;
            let is_primary_key = pk_cols.iter().any(|c| c.eq_ignore_ascii_case(&name));
            DbColumnMeta {
                name,
                data_type,
                nullable,
                is_primary_key,
                default_value,
                extra: if is_identity {
                    Some("IDENTITY".into())
                } else {
                    None
                },
                comment: None,
            }
        })
        .collect();
    let mut defs: Vec<String> = columns
        .iter()
        .map(|c| {
            let mut line = format!(
                "  {} {}",
                quote(ConnectionKind::Sqlserver, &c.name),
                c.data_type
            );
            if c.extra.as_deref() == Some("IDENTITY") {
                line.push_str(" IDENTITY(1,1)");
            }
            if !c.nullable || c.is_primary_key {
                line.push_str(" NOT NULL");
            } else {
                line.push_str(" NULL");
            }
            line
        })
        .collect();
    if !pk_cols.is_empty() {
        defs.push(format!(
            "  PRIMARY KEY ({})",
            pk_cols
                .iter()
                .map(|c| quote(ConnectionKind::Sqlserver, c))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    let ddl = format!(
        "CREATE TABLE {}.{} (\n{}\n);",
        quote(ConnectionKind::Sqlserver, schema_name),
        quote(ConnectionKind::Sqlserver, table_name),
        defs.join(",\n")
    );
    Ok(DbTableStructure {
        database: db_name,
        table: table.to_string(),
        columns,
        indexes,
        foreign_keys: Vec::new(),
        ddl: Some(ddl),
    })
}
