//! MySQL / MariaDB 转储会话内的表结构读取（复用快照连接查询 information_schema）。

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbColumnMeta, DbIndexMeta, DbTableStructure, OxiError,
    OxiResult,
};

use super::{quote, resolve_mysql_db, sql_lit, text_cell};
use crate::sql_dump_conn::DumpConn;

pub(super) async fn mysql_structure(
    conn: &mut DumpConn,
    conn_info: &ConnectionSummary,
    db_opt: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let table_name = table.trim();
    if table_name.is_empty() {
        return Err(OxiError::Validation("表名不能为空".into()));
    }
    let db_name = resolve_mysql_db(conn, conn_info, db_opt).await?;
    let db_lit = sql_lit(&db_name);
    let tbl_lit = sql_lit(table_name);
    let cols_page = conn
        .fetch_page(&format!(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = {db_lit} AND TABLE_NAME = {tbl_lit} \
             ORDER BY ORDINAL_POSITION ASC"
        ))
        .await?;
    let columns: Vec<DbColumnMeta> = cols_page
        .rows
        .iter()
        .map(|r| DbColumnMeta {
            name: text_cell(r, 0).unwrap_or_default(),
            data_type: text_cell(r, 1).unwrap_or_default(),
            nullable: text_cell(r, 2)
                .map(|s| s.eq_ignore_ascii_case("YES"))
                .unwrap_or(true),
            is_primary_key: text_cell(r, 3)
                .map(|s| s.eq_ignore_ascii_case("PRI"))
                .unwrap_or(false),
            default_value: text_cell(r, 4),
            extra: text_cell(r, 5).filter(|s| !s.is_empty()),
            comment: text_cell(r, 6).filter(|s| !s.is_empty()),
        })
        .collect();
    let ddl = conn
        .fetch_page(&format!(
            "SHOW CREATE TABLE {}.{}",
            quote(ConnectionKind::Mysql, &db_name),
            quote(ConnectionKind::Mysql, table_name)
        ))
        .await
        .ok()
        .and_then(|p| p.rows.first().and_then(|r| text_cell(r, 1)));
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_page) = conn
        .fetch_page(&format!(
            "SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA = {db_lit} AND TABLE_NAME = {tbl_lit} \
             ORDER BY INDEX_NAME ASC, SEQ_IN_INDEX ASC"
        ))
        .await
    {
        for r in &idx_page.rows {
            let idx_name = text_cell(r, 0).unwrap_or_default();
            let col_name = text_cell(r, 1).unwrap_or_default();
            let non_unique = text_cell(r, 2).unwrap_or_else(|| "1".into());
            let idx_type = text_cell(r, 3).filter(|s| !s.is_empty());
            if idx_name.is_empty() {
                continue;
            }
            if let Some(existing) = indexes.iter_mut().find(|i| i.name == idx_name) {
                if !col_name.is_empty() {
                    existing.columns.push(col_name);
                }
            } else {
                indexes.push(DbIndexMeta {
                    is_primary: idx_name.eq_ignore_ascii_case("PRIMARY"),
                    is_unique: non_unique == "0",
                    name: idx_name,
                    columns: if col_name.is_empty() {
                        Vec::new()
                    } else {
                        vec![col_name]
                    },
                    index_type: idx_type,
                include_columns: Vec::new(), filter: None,
            });
            }
        }
    }
    Ok(DbTableStructure {
        database: db_name,
        table: table_name.to_string(),
        columns,
        indexes,
        foreign_keys: Vec::new(),
        ddl,
    })
}
