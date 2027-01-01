//! PostgreSQL 转储会话内的表结构读取（复用快照连接查询 pg_catalog）。

use oxihelm_types::{
    ConnectionKind, DbColumnMeta, DbIndexMeta, DbTableStructure, OxiError, OxiResult,
};

use super::{bool_cell, quote, sql_lit, text_cell};
use crate::sql_dump_conn::DumpConn;

pub(super) async fn pg_structure(
    conn: &mut DumpConn,
    db_opt: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let raw_table = table.trim();
    if raw_table.is_empty() {
        return Err(OxiError::Validation("表名不能为空".into()));
    }
    let (schema_name, relname) = match raw_table.split_once('.') {
        Some((s, r)) if !s.trim().is_empty() && !r.trim().is_empty() => (s.trim(), r.trim()),
        _ => ("public", raw_table),
    };
    let s_lit = sql_lit(schema_name);
    let r_lit = sql_lit(relname);
    let cols_page = conn
        .fetch_page(&format!(
            "SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type, \
                    NOT a.attnotnull AS is_nullable, \
                    EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS is_pk, \
                    pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value, \
                    pg_catalog.col_description(c.oid, a.attnum) AS col_comment \
             FROM pg_catalog.pg_attribute a \
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
             WHERE n.nspname = {s_lit} AND c.relname = {r_lit} AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum ASC"
        ))
        .await?;
    let columns: Vec<DbColumnMeta> = cols_page
        .rows
        .iter()
        .map(|r| DbColumnMeta {
            name: text_cell(r, 0).unwrap_or_default(),
            data_type: text_cell(r, 1).unwrap_or_default(),
            nullable: bool_cell(r, 2),
            is_primary_key: bool_cell(r, 3),
            default_value: text_cell(r, 4),
            extra: None,
            comment: text_cell(r, 5).filter(|s| !s.is_empty()),
        })
        .collect();
    let q_full = format!(
        "{}.{}",
        quote(ConnectionKind::Postgres, schema_name),
        quote(ConnectionKind::Postgres, relname)
    );
    let ddl = if columns.is_empty() {
        None
    } else {
        let mut defs: Vec<String> = columns
            .iter()
            .map(|col| {
                let mut line = format!(
                    "  {} {}",
                    quote(ConnectionKind::Postgres, &col.name),
                    col.data_type
                );
                if !col.nullable {
                    line.push_str(" NOT NULL");
                }
                if let Some(def) = &col.default_value {
                    line.push_str(&format!(" DEFAULT {def}"));
                }
                line
            })
            .collect();
        let pk_cols: Vec<String> = columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| quote(ConnectionKind::Postgres, &c.name))
            .collect();
        if !pk_cols.is_empty() {
            defs.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
        }
        Some(format!("CREATE TABLE {q_full} (\n{}\n);", defs.join(",\n")))
    };
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_page) = conn
        .fetch_page(&format!(
            "SELECT ic.relname AS index_name, ix.indisunique, ix.indisprimary, am.amname AS index_type, \
                    COALESCE(array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) \
                        JOIN pg_catalog.pg_attribute a ON a.attrelid = tc.oid AND a.attnum = k.attnum ORDER BY k.ord), ','), '') AS col_list \
             FROM pg_catalog.pg_index ix \
             JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace \
             JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid \
             JOIN pg_catalog.pg_am am ON am.oid = ic.relam \
             WHERE n.nspname = {s_lit} AND tc.relname = {r_lit} \
             ORDER BY ix.indisprimary DESC, ic.relname ASC"
        ))
        .await
    {
        for r in &idx_page.rows {
            let name = text_cell(r, 0).unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            let col_csv = text_cell(r, 4).unwrap_or_default();
            let cols: Vec<String> = col_csv
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            indexes.push(DbIndexMeta {
                name,
                columns: cols,
                is_unique: bool_cell(r, 1),
                is_primary: bool_cell(r, 2),
                index_type: text_cell(r, 3).map(|s| s.to_uppercase()),
            include_columns: Vec::new(), filter: None,
        });
        }
    }
    Ok(DbTableStructure {
        database: db_opt.unwrap_or("postgres").to_string(),
        table: raw_table.to_string(),
        columns,
        indexes,
        foreign_keys: Vec::new(),
        ddl,
    })
}
