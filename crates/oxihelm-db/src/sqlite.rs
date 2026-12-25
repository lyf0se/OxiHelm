//! SQLite 本地嵌入式数据库驱动。
//!
//! 所有阻塞 I/O 均通过 `tokio::task::spawn_blocking` 隔离在专用线程池中执行。

use std::time::Instant;

use oxihelm_types::{
    DbBatchTxResult, DbColumnMeta, DbDatabaseNode, DbQueryResult, DbSchemaTree, DbTableNode,
    DbTableStructure, DbTestResult, OxiError, OxiResult,
};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::Value as JsonValue;

/// 单次查询最大预览行数，避免大表直接拖垮界面内存。
const MAX_PREVIEW_ROWS: usize = 500;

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

        Ok(DbSchemaTree {
            databases: vec![DbDatabaseNode {
                name: "main".to_string(),
                tables,
            }],
        })
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 任务执行异常: {e}")))?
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

/// 读取 SQLite 指定表或视图的字段结构与 DDL。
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

        let escaped = table_name.replace('"', "\"\"");
        let pragma_sql = format!("PRAGMA table_info(\"{escaped}\")");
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

        Ok(DbTableStructure {
            database: db_name,
            table: table_name,
            columns,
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

        let columns: Vec<String> = stmt
            .column_names()
            .iter()
            .map(|s| (*s).to_string())
            .collect();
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
