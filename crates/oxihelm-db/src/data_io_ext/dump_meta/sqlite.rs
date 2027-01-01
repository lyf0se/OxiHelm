//! SQLite 转储会话内的表结构读取（复用转储连接的事务快照视图）。

use oxihelm_types::{
    ConnectionKind, DbColumnMeta, DbIndexMeta, DbTableStructure, OxiError, OxiResult,
};

pub(super) fn sqlite_structure(
    conn: &rusqlite::Connection,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let table_name = table.trim();
    if table_name.is_empty() {
        return Err(OxiError::Validation("表名不能为空".into()));
    }
    let quoted_table = crate::dialect::quote_ident(ConnectionKind::Sqlite, table_name);
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({quoted_table})"))
        .map_err(|e| OxiError::Execution(format!("读取 SQLite 表结构失败: {e}")))?;
    let rows = stmt
        .query_map([], |row| {
            let name: String = row.get(1)?;
            let data_type: String = row.get(2)?;
            let notnull: i64 = row.get(3)?;
            let default_value: Option<String> = row.get(4).ok();
            let pk: i64 = row.get(5)?;
            Ok(DbColumnMeta {
                name,
                data_type,
                nullable: notnull == 0,
                is_primary_key: pk > 0,
                default_value,
                extra: if pk > 0 {
                    Some("PRIMARY KEY".into())
                } else {
                    None
                },
                comment: None,
            })
        })
        .map_err(|e| OxiError::Execution(format!("遍历 SQLite 表字段失败: {e}")))?;
    let mut columns = Vec::new();
    for item in rows {
        columns
            .push(item.map_err(|e| OxiError::Execution(format!("解析 SQLite 表字段失败: {e}")))?);
    }
    let ddl: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE name = ?1 AND type IN ('table', 'view')",
            [table_name],
            |r| r.get(0),
        )
        .ok();
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(mut idx_stmt) = conn.prepare(&format!("PRAGMA index_list({quoted_table})")) {
        let idx_entries: Vec<(String, bool, String)> = idx_stmt
            .query_map([], |row| {
                let name: String = row.get(1)?;
                let unique: i64 = row.get(2)?;
                let origin: String = row.get(3).unwrap_or_default();
                Ok((name, unique != 0, origin))
            })
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default();
        for (idx_name, is_unique, origin) in idx_entries {
            let cols: Vec<String> = conn
                .prepare(&format!(
                    "PRAGMA index_info({})",
                    crate::dialect::quote_ident(ConnectionKind::Sqlite, &idx_name)
                ))
                .and_then(|mut s| {
                    let mapped = s.query_map([], |r| r.get::<_, String>(2))?;
                    Ok(mapped.filter_map(Result::ok).collect())
                })
                .unwrap_or_default();
            indexes.push(DbIndexMeta {
                name: idx_name,
                columns: cols,
                is_unique,
                is_primary: origin.eq_ignore_ascii_case("pk"),
                index_type: Some("BTREE".into()),
                include_columns: Vec::new(),
                filter: None,
            });
        }
    }
    Ok(DbTableStructure {
        database: database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string(),
        table: table_name.to_string(),
        columns,
        indexes,
        foreign_keys: Vec::new(),
        ddl,
    })
}
