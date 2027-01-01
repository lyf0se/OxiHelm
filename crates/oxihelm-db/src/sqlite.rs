//! SQLite 本地嵌入式数据库驱动。
//!
//! 所有阻塞 I/O 均通过 `tokio::task::spawn_blocking` 隔离在专用线程池中执行。

use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, DbBatchTxResult, DbColumnMeta, DbDatabaseNode, DbForeignKeyMeta, DbIndexMeta,
    DbObjectNode, DbQueryResult, DbSchemaTree, DbTableNode, DbTableStructure, DbTestResult,
    OxiError, OxiResult,
};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::Value as JsonValue;

/// 单次查询最大预览行数，避免大表直接拖垮界面内存。
const MAX_PREVIEW_ROWS: usize = 2000;

/// 测试 SQLite 本地文件连通性并读取版本。
pub async fn test_connection(path: String) -> OxiResult<DbTestResult> {
    tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let conn = Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let version: String = conn
            .query_row("SELECT sqlite_version()", [], |r| r.get(0))
            .map_err(|e| OxiError::Execution(format!("查询 SQLite 版本失败: {e}")))?;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbTestResult {
            ok: true,
            server_version: version.clone(),
            elapsed_ms,
            message: format!("连接成功，SQLite 版本 {version}"),
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 任务执行异常: {e}")))?
}

/// 读取 SQLite 的 Schema 对象树（表与视图）。
pub async fn fetch_schema_tree(path: String) -> OxiResult<DbSchemaTree> {
    tokio::task::spawn_blocking(move || {
        let conn = Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let mut stmt = conn
            .prepare(
                "SELECT name, type FROM sqlite_master
                 WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
                 ORDER BY type ASC, name ASC",
            )
            .map_err(|e| OxiError::Execution(format!("读取 SQLite 对象树失败: {e}")))?;

        let rows = stmt
            .query_map([], |row| {
                let name: String = row.get(0)?;
                let raw_type: String = row.get(1)?;
                Ok((name, raw_type.to_uppercase()))
            })
            .map_err(|e| OxiError::Execution(format!("遍历 SQLite 对象树失败: {e}")))?;

        let mut tables = Vec::new();
        for item in rows {
            let (name, table_type) =
                item.map_err(|e| OxiError::Execution(format!("解析 SQLite 对象失败: {e}")))?;
            tables.push(DbTableNode {
                name,
                table_type,
                row_estimate: None,
                comment: None,
            });
        }

        let objects = query_trigger_objects(&conn);

        Ok(DbSchemaTree {
            databases: vec![DbDatabaseNode {
                name: "main".to_string(),
                tables,
                objects,
            }],
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 任务执行异常: {e}")))?
}

/// 读取 SQLite `sqlite_master` 中的触发器定义（查询失败时降级为空列表）。
fn query_trigger_objects(conn: &Connection) -> Vec<DbObjectNode> {
    let mut stmt = match conn.prepare(
        "SELECT name, sql, tbl_name FROM sqlite_master
         WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return Vec::new(),
    };
    let rows = match stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    }) {
        Ok(rows) => rows,
        Err(_) => return Vec::new(),
    };
    rows.filter_map(Result::ok)
        .map(|(name, definition, parent_table)| DbObjectNode {
            name,
            object_type: "TRIGGER".into(),
            definition: definition.filter(|s| !s.trim().is_empty()),
            comment: None,
            parent_table,
        })
        .collect()
}

/// 按库读取 SQLite 表与视图列表（统一返回 `main` 库）。
pub async fn list_database_tables(path: String, _database: String) -> OxiResult<Vec<DbTableNode>> {
    let tree = fetch_schema_tree(path).await?;
    Ok(tree
        .databases
        .into_iter()
        .next()
        .map(|d| d.tables)
        .unwrap_or_default())
}

/// 按库读取 SQLite 表/视图与触发器等对象元数据。
pub async fn list_database_objects(path: String, _database: String) -> OxiResult<DbDatabaseNode> {
    let tree = fetch_schema_tree(path).await?;
    Ok(tree.databases.into_iter().next().unwrap_or(DbDatabaseNode {
        name: "main".into(),
        tables: Vec::new(),
        objects: Vec::new(),
    }))
}

/// 读取 SQLite 指定表或视图的字段结构与 DDL。
/// 从 SQLite `CREATE INDEX ... WHERE <expr>` 语句中提取部分索引过滤谓词。
fn extract_sqlite_index_filter(sql: &str) -> Option<String> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    let lower = trimmed.to_ascii_lowercase();
    let pos = lower.rfind(" where ")?;
    let filter = trimmed[pos + " where ".len()..].trim();
    if filter.is_empty() {
        None
    } else {
        Some(filter.to_owned())
    }
}

pub async fn fetch_table_structure(
    path: String,
    database: Option<String>,
    table: String,
) -> OxiResult<DbTableStructure> {
    tokio::task::spawn_blocking(move || {
        let table_name = table.trim().to_string();
        if table_name.is_empty() {
            return Err(OxiError::Validation("表名不能为空".to_string()));
        }
        let db_name = database
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| "main".to_string());

        let conn = Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;

        let quoted_table = crate::dialect::quote_ident(ConnectionKind::Sqlite, &table_name);
        let pragma_sql = format!("PRAGMA table_info({quoted_table})");
        let mut stmt = conn
            .prepare(&pragma_sql)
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
                        Some("PRIMARY KEY".to_string())
                    } else {
                        None
                    },
                    comment: None,
                })
            })
            .map_err(|e| OxiError::Execution(format!("遍历 SQLite 表字段失败: {e}")))?;

        let mut columns = Vec::new();
        for item in rows {
            columns.push(
                item.map_err(|e| OxiError::Execution(format!("解析 SQLite 表字段失败: {e}")))?,
            );
        }

        let ddl: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE name = ?1 AND type IN ('table', 'view')",
                [&table_name],
                |r| r.get(0),
            )
            .ok();

        // 读取索引元数据（PRAGMA index_list + index_info）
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
                let filter = conn
                    .query_row(
                        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?1",
                        [&idx_name],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .ok()
                    .flatten()
                    .and_then(|sql| extract_sqlite_index_filter(&sql));
                indexes.push(DbIndexMeta {
                    name: idx_name,
                    columns: cols,
                    is_unique,
                    is_primary: origin.eq_ignore_ascii_case("pk"),
                    index_type: Some("BTREE".to_string()),
                    include_columns: Vec::new(),
                    filter,
                });
            }
        }

        // 读取外键约束元数据（PRAGMA foreign_key_list，按 id 聚合多列外键）
        let mut fk_map: std::collections::BTreeMap<i64, DbForeignKeyMeta> =
            std::collections::BTreeMap::new();
        if let Ok(mut fk_stmt) = conn.prepare(&format!("PRAGMA foreign_key_list({quoted_table})")) {
            if let Ok(rows) = fk_stmt.query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4).unwrap_or_default(),
                    row.get::<_, String>(5).ok(),
                    row.get::<_, String>(6).ok(),
                ))
            }) {
                for item in rows.filter_map(Result::ok) {
                    let (fk_id, ref_table, from_col, to_col, on_update, on_delete) = item;
                    let entry = fk_map.entry(fk_id).or_insert_with(|| DbForeignKeyMeta {
                        name: format!("fk_{table_name}_{fk_id}"),
                        columns: Vec::new(),
                        referenced_table: ref_table,
                        referenced_columns: Vec::new(),
                        on_update: on_update.filter(|s| !s.is_empty()),
                        on_delete: on_delete.filter(|s| !s.is_empty()),
                    });
                    entry.columns.push(from_col);
                    if !to_col.is_empty() {
                        entry.referenced_columns.push(to_col);
                    }
                }
            }
        }
        let foreign_keys: Vec<DbForeignKeyMeta> = fk_map.into_values().collect();

        Ok(DbTableStructure {
            database: db_name,
            table: table_name,
            columns,
            indexes,
            foreign_keys,
            ddl,
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 任务执行异常: {e}")))?
}

/// 执行 SQLite SQL 语句并自动区分查询结果集与写入变更。
pub async fn execute_query(path: String, sql: String) -> OxiResult<DbQueryResult> {
    execute_query_cancellable(path, sql, None).await
}

/// 执行可取消的 SQLite SQL 语句（通过 `rusqlite::InterruptHandle` 原生中断慢查询）。
pub async fn execute_query_cancellable(
    path: String,
    sql: String,
    query_id: Option<String>,
) -> OxiResult<DbQueryResult> {
    tokio::task::spawn_blocking(move || {
        let trimmed = sql.trim();
        if trimmed.is_empty() {
            return Err(OxiError::Validation("SQL 语句不能为空".to_string()));
        }
        let start = Instant::now();
        let conn = Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let interrupt = conn.get_interrupt_handle();
        let _cancel_guard = crate::query_cancel::QueryCancelGuard::register(
            query_id.as_deref(),
            Box::new(move || interrupt.interrupt()),
        );

        // 若为多语句脚本（包含多个非空片段），使用 execute_batch 顺序执行
        let stmts: Vec<&str> = trimmed
            .split(';')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if stmts.len() > 1 {
            let before = conn.total_changes();
            conn.execute_batch(trimmed)
                .map_err(|e| OxiError::Execution(format!("执行多语句 SQL 失败: {e}")))?;
            let affected = conn.total_changes().saturating_sub(before);
            let elapsed_ms = start.elapsed().as_millis() as u64;
            return Ok(DbQueryResult {
                columns: vec![],
                rows: vec![],
                affected_rows: affected,
                elapsed_ms,
                truncated: false,
                message: format!("多语句执行成功，累计影响 {affected} 行"),
            });
        }

        let mut stmt = conn
            .prepare(trimmed)
            .map_err(|e| OxiError::Execution(format!("SQL 语法或准备失败: {e}")))?;
        let col_count = stmt.column_count();

        if col_count == 0 {
            let affected = stmt
                .execute([])
                .map_err(|e| OxiError::Execution(format!("SQL 写入执行失败: {e}")))?
                as u64;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            return Ok(DbQueryResult {
                columns: vec![],
                rows: vec![],
                affected_rows: affected,
                elapsed_ms,
                truncated: false,
                message: format!("执行成功，影响 {affected} 行"),
            });
        }

        let columns: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
        let mut raw_rows = stmt
            .query([])
            .map_err(|e| OxiError::Execution(format!("SQL 查询执行失败: {e}")))?;

        let mut rows = Vec::new();
        let mut truncated = false;
        while let Some(row) = raw_rows
            .next()
            .map_err(|e| OxiError::Execution(format!("读取结果行失败: {e}")))?
        {
            if rows.len() >= MAX_PREVIEW_ROWS {
                truncated = true;
                break;
            }
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let val_ref = row
                    .get_ref(i)
                    .map_err(|e| OxiError::Execution(format!("读取列值失败: {e}")))?;
                vals.push(sqlite_val_to_json(val_ref));
            }
            rows.push(vals);
        }

        let elapsed_ms = start.elapsed().as_millis() as u64;
        let msg = if truncated {
            format!("返回超过 {MAX_PREVIEW_ROWS} 行，已截断预览前 {MAX_PREVIEW_ROWS} 行")
        } else {
            format!("查询成功，返回 {} 行", rows.len())
        };

        Ok(DbQueryResult {
            columns,
            rows,
            affected_rows: 0,
            elapsed_ms,
            truncated,
            message: msg,
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 任务执行异常: {e}")))?
}

fn sqlite_val_to_json(v: ValueRef<'_>) -> JsonValue {
    match v {
        ValueRef::Null => JsonValue::Null,
        ValueRef::Integer(i) => JsonValue::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => JsonValue::String(format!("<BLOB {} bytes>", bytes.len())),
    }
}

/// 在单个 SQLite 事务内原子执行多条写语句，任一条失败即自动整批回滚。
pub async fn execute_batch_tx(path: String, statements: Vec<String>) -> OxiResult<DbBatchTxResult> {
    if statements.is_empty() {
        return Err(OxiError::Validation("批量事务语句列表不能为空".to_string()));
    }
    tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let mut conn = Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let tx = conn
            .transaction()
            .map_err(|e| OxiError::Execution(format!("开启 SQLite 事务失败: {e}")))?;

        let mut total_affected = 0u64;
        let mut executed = 0usize;
        for (idx, raw_sql) in statements.iter().enumerate() {
            let trimmed = raw_sql.trim();
            if trimmed.is_empty() {
                continue;
            }
            match tx.execute(trimmed, []) {
                Ok(affected) => {
                    total_affected += affected as u64;
                    executed += 1;
                }
                Err(e) => {
                    return Err(OxiError::Execution(format!(
                        "第 {} 条 SQL 执行失败（已整批回滚）：{e}",
                        idx + 1
                    )));
                }
            }
        }

        tx.commit()
            .map_err(|e| OxiError::Execution(format!("提交 SQLite 事务失败: {e}")))?;

        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbBatchTxResult {
            executed_count: executed,
            total_affected_rows: total_affected,
            elapsed_ms,
            message: format!(
                "原子事务提交成功：共执行 {executed} 条语句，影响 {total_affected} 行"
            ),
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 事务任务异常: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_sqlite_fetch_table_structure_indexes_and_foreign_keys() {
        let dir = std::env::temp_dir().join(format!(
            "oxihelm_sqlite_idx_fk_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("schema_meta.db");
        let path_str = db_path.to_string_lossy().to_string();

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                PRAGMA foreign_keys = ON;
                CREATE TABLE users (
                    id INTEGER PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE
                );
                CREATE TABLE orders (
                    id INTEGER PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    order_no TEXT NOT NULL,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE CASCADE
                );
                CREATE UNIQUE INDEX idx_orders_no ON orders(order_no);
                CREATE INDEX idx_orders_user ON orders(user_id, order_no);
                ",
            )
            .unwrap();
        }

        let structure =
            fetch_table_structure(path_str, Some("main".to_string()), "orders".to_string())
                .await
                .unwrap();

        assert_eq!(structure.columns.len(), 3);
        let uniq_idx = structure
            .indexes
            .iter()
            .find(|i| i.name == "idx_orders_no")
            .expect("应包含唯一索引 idx_orders_no");
        assert!(uniq_idx.is_unique);
        assert_eq!(uniq_idx.columns, vec!["order_no"]);

        let comp_idx = structure
            .indexes
            .iter()
            .find(|i| i.name == "idx_orders_user")
            .expect("应包含复合索引 idx_orders_user");
        assert!(!comp_idx.is_unique);
        assert_eq!(comp_idx.columns, vec!["user_id", "order_no"]);

        assert_eq!(structure.foreign_keys.len(), 1);
        let fk = &structure.foreign_keys[0];
        assert_eq!(fk.columns, vec!["user_id"]);
        assert_eq!(fk.referenced_table, "users");
        assert_eq!(fk.referenced_columns, vec!["id"]);
        assert_eq!(fk.on_update.as_deref(), Some("RESTRICT"));
        assert_eq!(fk.on_delete.as_deref(), Some("CASCADE"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
