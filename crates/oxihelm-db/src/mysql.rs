//! MySQL / MariaDB 异步原生驱动（基于 mysql_async + 系统 native-tls）。
use crate::pool::acquire_mysql_conn;
use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::*;
use mysql_async::{Conn, Row, TxOpts, Value as MysqlValue};
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbBatchTxResult, DbColumnMeta, DbDatabaseNode, DbForeignKeyMeta,
    DbIndexMeta, DbObjectNode, DbQueryResult, DbSchemaTree, DbTableNode, DbTableStructure,
    DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;
use std::time::Instant;

/// 单次查询最大预览行数。
const MAX_PREVIEW_ROWS: usize = 2000;
/// 对象树自动展开表信息的非系统库数量上限。
const MAX_SCHEMA_DBS: usize = 10;
/// JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1），超出范围的 64 位整数保留字符串避免前端丢精度。
const MAX_JS_SAFE_INT: i64 = 9_007_199_254_740_991;
const MAX_JS_SAFE_UINT: u64 = 9_007_199_254_740_991;
/// 从连接复用池获取 MySQL 连接（附带超时保护与断线自动重建）。
pub(crate) async fn open_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Conn> {
    acquire_mysql_conn(conn_info, password, db_override).await
}

/// 测试 MySQL 连通性并返回服务端版本。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let mut conn = open_conn(conn_info, password, None).await?;
    let version: Option<String> = conn
        .query_first("SELECT VERSION()")
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MySQL 版本失败: {e}")))?;
    drop(conn);

    let server_version = version.unwrap_or_else(|| "unknown".to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: server_version.clone(),
        elapsed_ms,
        message: format!("连接成功，MySQL 版本 {server_version}"),
    })
}

/// 查询指定 MySQL 数据库下的表与视图列表。
async fn query_db_tables(conn: &mut Conn, db_name: &str) -> OxiResult<Vec<DbTableNode>> {
    let rows: Vec<(String, String, Option<u64>, Option<String>)> = conn
        .exec(
            "SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT
             FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_TYPE ASC, TABLE_NAME ASC",
            (db_name,),
        )
        .await
        .map_err(|e| OxiError::Execution(format!("读取数据库 `{db_name}` 表列表失败: {e}")))?;

    Ok(rows
        .into_iter()
        .map(|(name, ttype, row_estimate, comment)| DbTableNode {
            name,
            table_type: if ttype.contains("VIEW") {
                "VIEW".to_string()
            } else {
                "TABLE".to_string()
            },
            row_estimate,
            comment: comment.filter(|c| !c.is_empty()),
        })
        .collect())
}

/// 读取指定 MySQL 库下的函数、存储过程、触发器与事件元数据（任一项失败均降级为空，不阻断表列表）。
async fn query_db_objects(conn: &mut Conn, db_name: &str) -> Vec<DbObjectNode> {
    let mut objects = Vec::new();

    // 函数与存储过程（过滤系统库，参数化绑定库名）
    if let Ok(rows) = conn
        .exec::<Row, _, _>(
            "SELECT ROUTINE_NAME, ROUTINE_TYPE, ROUTINE_DEFINITION, ROUTINE_COMMENT
             FROM information_schema.ROUTINES
             WHERE ROUTINE_SCHEMA = ?
               AND ROUTINE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
             ORDER BY ROUTINE_TYPE ASC, ROUTINE_NAME ASC",
            (db_name,),
        )
        .await
    {
        for row in &rows {
            let name = mysql_row_string(row, 0).unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            let raw_type = mysql_row_string(row, 1).unwrap_or_default();
            let object_type = match raw_type.to_uppercase().as_str() {
                "FUNCTION" => "FUNCTION",
                "PROCEDURE" => "PROCEDURE",
                _ => continue,
            };
            objects.push(DbObjectNode {
                name,
                object_type: object_type.into(),
                definition: mysql_row_string(row, 2).filter(|s| !s.trim().is_empty()),
                comment: mysql_row_string(row, 3).filter(|s| !s.is_empty()),
                parent_table: None,
            });
        }
    }

    // 触发器（拼装可读的 CREATE TRIGGER 定义）
    if let Ok(rows) = conn
        .exec::<Row, _, _>(
            "SELECT TRIGGER_NAME, ACTION_STATEMENT, ACTION_TIMING,
                    EVENT_MANIPULATION, EVENT_OBJECT_TABLE
             FROM information_schema.TRIGGERS
             WHERE TRIGGER_SCHEMA = ?
               AND TRIGGER_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
             ORDER BY TRIGGER_NAME ASC",
            (db_name,),
        )
        .await
    {
        for row in &rows {
            let name = mysql_row_string(row, 0).unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            let statement = mysql_row_string(row, 1).unwrap_or_default();
            let timing = mysql_row_string(row, 2).unwrap_or_default();
            let event = mysql_row_string(row, 3).unwrap_or_default();
            let table = mysql_row_string(row, 4).unwrap_or_default();
            let definition = if statement.trim().is_empty() {
                None
            } else {
                Some(format!(
                    "CREATE TRIGGER {} {} {} ON {} FOR EACH ROW\n{}",
                    crate::dialect::quote_ident(ConnectionKind::Mysql, &name),
                    timing,
                    event,
                    crate::dialect::quote_ident(ConnectionKind::Mysql, &table),
                    statement
                ))
            };
            objects.push(DbObjectNode {
                name,
                object_type: "TRIGGER".into(),
                definition,
                comment: None,
                parent_table: Some(table),
            });
        }
    }

    // 定时事件
    if let Ok(rows) = conn
        .exec::<Row, _, _>(
            "SELECT EVENT_NAME, EVENT_DEFINITION, EVENT_COMMENT
             FROM information_schema.EVENTS
             WHERE EVENT_SCHEMA = ?
               AND EVENT_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
             ORDER BY EVENT_NAME ASC",
            (db_name,),
        )
        .await
    {
        for row in &rows {
            let name = mysql_row_string(row, 0).unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            objects.push(DbObjectNode {
                name,
                object_type: "EVENT".into(),
                definition: mysql_row_string(row, 1).filter(|s| !s.trim().is_empty()),
                comment: mysql_row_string(row, 2).filter(|s| !s.is_empty()),
                parent_table: None,
            });
        }
    }

    objects.sort_by(|a, b| {
        a.object_type
            .cmp(&b.object_type)
            .then_with(|| a.name.cmp(&b.name))
    });
    objects
}

/// 读取 MySQL 数据库列表及表/视图对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let mut conn = open_conn(conn_info, password, None).await?;
    let db_names: Vec<String> = conn
        .query("SHOW DATABASES")
        .await
        .map_err(|e| OxiError::Execution(format!("获取数据库列表失败: {e}")))?;

    let mut target_dbs: Vec<String> = Vec::new();
    if let Some(default_db) = conn_info.database.as_deref().filter(|s| !s.is_empty()) {
        if db_names.iter().any(|d| d == default_db) {
            target_dbs.push(default_db.to_string());
        }
    }
    for name in &db_names {
        let lower = name.to_lowercase();
        let is_sys = matches!(
            lower.as_str(),
            "information_schema" | "performance_schema" | "mysql" | "sys"
        );
        if !is_sys && !target_dbs.contains(name) && target_dbs.len() < MAX_SCHEMA_DBS {
            target_dbs.push(name.clone());
        }
    }

    let mut databases = Vec::with_capacity(db_names.len());
    for db_name in db_names {
        if target_dbs.contains(&db_name) {
            let tables = query_db_tables(&mut conn, &db_name)
                .await
                .unwrap_or_default();
            let objects = query_db_objects(&mut conn, &db_name).await;
            databases.push(DbDatabaseNode {
                name: db_name,
                tables,
                objects,
            });
        } else {
            databases.push(DbDatabaseNode {
                name: db_name,
                tables: vec![],
                objects: vec![],
            });
        }
    }

    drop(conn);
    Ok(DbSchemaTree { databases })
}

/// 按库懒加载指定 MySQL 数据库（含系统库）的表与视图列表。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let target = database.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("数据库名不能为空".to_string()));
    }
    let mut conn = open_conn(conn_info, password, Some(target)).await?;
    let tables = query_db_tables(&mut conn, target).await?;
    drop(conn);
    Ok(tables)
}

/// 按库懒加载指定 MySQL 数据库的表/视图与例程/触发器/事件元数据。
pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let target = database.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("数据库名不能为空".to_string()));
    }
    let tables = list_database_tables(conn_info, password, target).await?;
    let mut conn = open_conn(conn_info, password, Some(target)).await?;
    let objects = query_db_objects(&mut conn, target).await;
    drop(conn);
    Ok(DbDatabaseNode {
        name: target.into(),
        tables,
        objects,
    })
}

/// 读取 MySQL 协议行中指定列的文本值（兼容 NULL 与 Bytes）。
fn mysql_row_string(row: &Row, idx: usize) -> Option<String> {
    match row.get_opt::<MysqlValue, _>(idx)?.ok()? {
        MysqlValue::NULL => None,
        MysqlValue::Bytes(bytes) => String::from_utf8(bytes).ok(),
        MysqlValue::Int(i) => Some(i.to_string()),
        MysqlValue::UInt(u) => Some(u.to_string()),
        MysqlValue::Float(f) => Some(f.to_string()),
        MysqlValue::Double(d) => Some(d.to_string()),
        _ => None,
    }
}

/// 将 MySQL 标识符以反引号包裹并翻倍内部反引号。
/// 读取 MySQL 指定表的字段结构与建表 DDL。
pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let table_name = table.trim();
    if table_name.is_empty() {
        return Err(OxiError::Validation("表名不能为空".to_string()));
    }

    let mut conn = open_conn(conn_info, password, database).await?;
    let db_name = if let Some(d) = database.map(str::trim).filter(|s| !s.is_empty()) {
        d.to_string()
    } else if let Some(d) = conn_info
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        d.to_string()
    } else {
        let current: Option<String> = conn.query_first("SELECT DATABASE()").await.unwrap_or(None);
        current
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| OxiError::Validation("未指定目标数据库名".to_string()))?
    };

    let rows: Vec<Row> = conn
        .exec(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
             ORDER BY ORDINAL_POSITION ASC",
            (&db_name, table_name),
        )
        .await
        .map_err(|e| OxiError::Execution(format!("读取表结构失败: {e}")))?;

    let columns: Vec<DbColumnMeta> = rows
        .iter()
        .map(|row| {
            let name = mysql_row_string(row, 0).unwrap_or_default();
            let data_type = mysql_row_string(row, 1).unwrap_or_default();
            let is_nullable = mysql_row_string(row, 2)
                .map(|s| s.eq_ignore_ascii_case("YES"))
                .unwrap_or(true);
            let is_primary_key = mysql_row_string(row, 3)
                .map(|s| s.eq_ignore_ascii_case("PRI"))
                .unwrap_or(false);
            let default_value = mysql_row_string(row, 4);
            let extra = mysql_row_string(row, 5).filter(|s| !s.is_empty());
            let comment = mysql_row_string(row, 6).filter(|s| !s.is_empty());
            DbColumnMeta {
                name,
                data_type,
                nullable: is_nullable,
                is_primary_key,
                default_value,
                extra,
                comment,
            }
        })
        .collect();

    let ddl_sql = format!(
        "SHOW CREATE TABLE {}.{}",
        crate::dialect::quote_ident(ConnectionKind::Mysql, &db_name),
        crate::dialect::quote_ident(ConnectionKind::Mysql, table_name)
    );
    let ddl = conn
        .query_first::<Row, _>(&ddl_sql)
        .await
        .ok()
        .flatten()
        .and_then(|row| mysql_row_string(&row, 1));

    // 读取索引元数据（information_schema.STATISTICS）
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_rows) = conn
        .exec::<Row, _, _>(
            "SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE
             FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
             ORDER BY INDEX_NAME ASC, SEQ_IN_INDEX ASC",
            (&db_name, table_name),
        )
        .await
    {
        for row in &idx_rows {
            let idx_name = mysql_row_string(row, 0).unwrap_or_default();
            let col_name = mysql_row_string(row, 1).unwrap_or_default();
            let non_unique = mysql_row_string(row, 2).unwrap_or_else(|| "1".to_string());
            let idx_type = mysql_row_string(row, 3).filter(|s| !s.is_empty());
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
                });
            }
        }
    }

    // 读取外键约束元数据（KEY_COLUMN_USAGE + REFERENTIAL_CONSTRAINTS）
    let mut foreign_keys: Vec<DbForeignKeyMeta> = Vec::new();
    if let Ok(fk_rows) = conn
        .exec::<Row, _, _>(
            "SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_NAME,
                    kcu.REFERENCED_COLUMN_NAME, rc.UPDATE_RULE, rc.DELETE_RULE
             FROM information_schema.KEY_COLUMN_USAGE kcu
             LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
               ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
              AND kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
              AND kcu.TABLE_NAME = rc.TABLE_NAME
             WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ?
               AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
             ORDER BY kcu.CONSTRAINT_NAME ASC, kcu.ORDINAL_POSITION ASC",
            (&db_name, table_name),
        )
        .await
    {
        for row in &fk_rows {
            let fk_name = mysql_row_string(row, 0).unwrap_or_default();
            let col_name = mysql_row_string(row, 1).unwrap_or_default();
            let ref_table = mysql_row_string(row, 2).unwrap_or_default();
            let ref_col = mysql_row_string(row, 3).unwrap_or_default();
            let on_update = mysql_row_string(row, 4).filter(|s| !s.is_empty());
            let on_delete = mysql_row_string(row, 5).filter(|s| !s.is_empty());
            if fk_name.is_empty() || ref_table.is_empty() {
                continue;
            }
            if let Some(existing) = foreign_keys.iter_mut().find(|f| f.name == fk_name) {
                if !col_name.is_empty() {
                    existing.columns.push(col_name);
                }
                if !ref_col.is_empty() {
                    existing.referenced_columns.push(ref_col);
                }
            } else {
                foreign_keys.push(DbForeignKeyMeta {
                    name: fk_name,
                    columns: if col_name.is_empty() {
                        Vec::new()
                    } else {
                        vec![col_name]
                    },
                    referenced_table: ref_table,
                    referenced_columns: if ref_col.is_empty() {
                        Vec::new()
                    } else {
                        vec![ref_col]
                    },
                    on_update,
                    on_delete,
                });
            }
        }
    }

    drop(conn);
    Ok(DbTableStructure {
        database: db_name,
        table: table_name.to_string(),
        columns,
        indexes,
        foreign_keys,
        ddl,
    })
}

/// 执行 MySQL 查询或变更语句并返回统一结构化结果。
pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    execute_query_cancellable(conn_info, password, database, sql, None).await
}

/// 执行可取消的 MySQL 查询语句（通过连接线程 ID 发起 `KILL QUERY <id>` 中断慢查询）。
pub async fn execute_query_cancellable(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    query_id: Option<&str>,
) -> OxiResult<DbQueryResult> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("SQL 语句不能为空".to_string()));
    }
    let start = Instant::now();
    let mut conn = open_conn(conn_info, password, database).await?;
    let server_conn_id = conn.id();
    let _cancel_guard = if query_id.is_some() {
        let info_clone = conn_info.clone();
        let pass_clone = password.map(str::to_string);
        let db_clone = database.map(str::to_string);
        crate::query_cancel::QueryCancelGuard::register(
            query_id,
            Box::new(move || {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        if let Ok(mut killer) =
                            open_conn(&info_clone, pass_clone.as_deref(), db_clone.as_deref()).await
                        {
                            let _ = killer
                                .query_drop(format!("KILL QUERY {server_conn_id}"))
                                .await;
                        }
                    });
                }
            }),
        )
    } else {
        crate::query_cancel::QueryCancelGuard::none()
    };

    let mut result = conn
        .query_iter(trimmed)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 执行失败: {e}")))?;

    let col_meta: Vec<(String, ColumnType, ColumnFlags)> = result
        .columns_ref()
        .iter()
        .map(|c| (c.name_str().into_owned(), c.column_type(), c.flags()))
        .collect();
    let columns: Vec<String> = col_meta.iter().map(|(name, _, _)| name.clone()).collect();

    if columns.is_empty() {
        let affected = result.affected_rows();
        let _ = result.drop_result().await;
        drop(conn);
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

    let collected: Vec<Row> = result
        .collect()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MySQL 结果集失败: {e}")))?;
    let truncated = collected.len() > MAX_PREVIEW_ROWS;
    let col_len = columns.len();
    let mut rows = Vec::with_capacity(collected.len().min(MAX_PREVIEW_ROWS));

    for row in collected.into_iter().take(MAX_PREVIEW_ROWS) {
        let mut vals = Vec::with_capacity(col_len);
        for (i, (_, col_type, col_flags)) in col_meta.iter().enumerate() {
            let v: MysqlValue = row.get(i).unwrap_or(MysqlValue::NULL);
            vals.push(mysql_val_to_json(v, *col_type, *col_flags));
        }
        rows.push(vals);
    }

    drop(conn);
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
}

/// 在单个 MySQL 事务内原子执行多条写语句，任一条失败即自动整批回滚。
pub async fn execute_batch_tx(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    if statements.is_empty() {
        return Err(OxiError::Validation("批量事务语句列表不能为空".to_string()));
    }
    let start = Instant::now();
    let mut conn = open_conn(conn_info, password, database).await?;
    let mut tx = conn
        .start_transaction(TxOpts::default())
        .await
        .map_err(|e| OxiError::Execution(format!("开启 MySQL 事务失败: {e}")))?;

    let mut total_affected = 0u64;
    let mut executed = 0usize;
    for (idx, raw_sql) in statements.iter().enumerate() {
        let trimmed = raw_sql.trim();
        if trimmed.is_empty() {
            continue;
        }
        match tx.query_iter(trimmed).await {
            Ok(res) => {
                total_affected += res.affected_rows();
                if let Err(e) = res.drop_result().await {
                    let _ = tx.rollback().await;
                    return Err(OxiError::Execution(format!(
                        "第 {} 条 SQL 执行失败（已整批回滚）：{e}",
                        idx + 1
                    )));
                }
                executed += 1;
            }
            Err(e) => {
                let _ = tx.rollback().await;
                return Err(OxiError::Execution(format!(
                    "第 {} 条 SQL 执行失败（已整批回滚）：{e}",
                    idx + 1
                )));
            }
        }
    }

    tx.commit()
        .await
        .map_err(|e| OxiError::Execution(format!("提交 MySQL 事务失败: {e}")))?;
    drop(conn);

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbBatchTxResult {
        executed_count: executed,
        total_affected_rows: total_affected,
        elapsed_ms,
        message: format!("原子事务提交成功：共执行 {executed} 条语句，影响 {total_affected} 行"),
    })
}

fn safe_i64_to_json(i: i64) -> JsonValue {
    if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(&i) {
        JsonValue::from(i)
    } else {
        JsonValue::String(i.to_string())
    }
}

fn safe_u64_to_json(u: u64) -> JsonValue {
    if u <= MAX_JS_SAFE_UINT {
        JsonValue::from(u)
    } else {
        JsonValue::String(u.to_string())
    }
}

/// 依据 MySQL 列元数据（`ColumnType` / `ColumnFlags`）将协议值转换为精确的 JSON 值。
///
/// MySQL 文本协议（`query_iter`）会将数字、JSON 与时间列均以 `Bytes` 下发；
/// 此处仅在列类型明确时才转换原生数字或 JSON 对象，并对超出 JS 安全范围的 64 位整数
/// 及 `DECIMAL` 金融小数保留字符串，避免前端精度丢失。
pub(crate) fn mysql_val_to_json(
    v: MysqlValue,
    col_type: ColumnType,
    col_flags: ColumnFlags,
) -> JsonValue {
    match v {
        MysqlValue::NULL => JsonValue::Null,
        MysqlValue::Bytes(bytes) => match col_type {
            ColumnType::MYSQL_TYPE_BIT => {
                if bytes.is_empty() {
                    JsonValue::from(0)
                } else if bytes.len() <= 8 {
                    let val = bytes.iter().fold(0u64, |acc, &b| (acc << 8) | b as u64);
                    safe_u64_to_json(val)
                } else {
                    JsonValue::String(format!("<BINARY {} bytes>", bytes.len()))
                }
            }
            ColumnType::MYSQL_TYPE_TINY
            | ColumnType::MYSQL_TYPE_SHORT
            | ColumnType::MYSQL_TYPE_INT24
            | ColumnType::MYSQL_TYPE_LONG
            | ColumnType::MYSQL_TYPE_LONGLONG
            | ColumnType::MYSQL_TYPE_YEAR => match String::from_utf8(bytes) {
                Ok(s) => {
                    if col_flags.contains(ColumnFlags::UNSIGNED_FLAG) {
                        s.parse::<u64>()
                            .map(safe_u64_to_json)
                            .unwrap_or_else(|_| JsonValue::String(s))
                    } else {
                        s.parse::<i64>()
                            .map(safe_i64_to_json)
                            .unwrap_or_else(|_| JsonValue::String(s))
                    }
                }
                Err(e) => {
                    let raw = e.into_bytes();
                    JsonValue::String(format!("<BINARY {} bytes>", raw.len()))
                }
            },
            ColumnType::MYSQL_TYPE_FLOAT | ColumnType::MYSQL_TYPE_DOUBLE => {
                match String::from_utf8(bytes) {
                    Ok(s) => s
                        .parse::<f64>()
                        .ok()
                        .and_then(serde_json::Number::from_f64)
                        .map(JsonValue::Number)
                        .unwrap_or_else(|| JsonValue::String(s)),
                    Err(e) => {
                        let raw = e.into_bytes();
                        JsonValue::String(format!("<BINARY {} bytes>", raw.len()))
                    }
                }
            }
            ColumnType::MYSQL_TYPE_JSON => match String::from_utf8(bytes) {
                Ok(s) => serde_json::from_str::<JsonValue>(&s).unwrap_or(JsonValue::String(s)),
                Err(e) => {
                    let raw = e.into_bytes();
                    JsonValue::String(format!("<BINARY {} bytes>", raw.len()))
                }
            },
            // DECIMAL / NEWDECIMAL 与其余文本、日期列保持精确字符串，避免精度或尾部 0 丢失
            _ => match String::from_utf8(bytes) {
                Ok(s) => JsonValue::String(s),
                Err(e) => {
                    let raw = e.into_bytes();
                    JsonValue::String(format!("<BINARY {} bytes>", raw.len()))
                }
            },
        },
        MysqlValue::Int(i) => safe_i64_to_json(i),
        MysqlValue::UInt(u) => safe_u64_to_json(u),
        MysqlValue::Float(f) => serde_json::Number::from_f64(f as f64)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        MysqlValue::Double(d) => serde_json::Number::from_f64(d)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        MysqlValue::Date(y, m, d, h, min, s, us) => {
            if h == 0 && min == 0 && s == 0 && us == 0 {
                JsonValue::String(format!("{y:04}-{m:02}-{d:02}"))
            } else if us == 0 {
                JsonValue::String(format!("{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}"))
            } else {
                JsonValue::String(format!(
                    "{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}.{us:06}"
                ))
            }
        }
        MysqlValue::Time(neg, d, h, m, s, us) => {
            let sign = if neg { "-" } else { "" };
            let total_h = d as u64 * 24 + h as u64;
            if us == 0 {
                JsonValue::String(format!("{sign}{total_h:02}:{m:02}:{s:02}"))
            } else {
                JsonValue::String(format!("{sign}{total_h:02}:{m:02}:{s:02}.{us:06}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_mysql_val_to_json_integers_and_safe_bigint() {
        let empty = ColumnFlags::empty();
        let unsigned = ColumnFlags::UNSIGNED_FLAG;

        // 普通有符号/无符号整型 -> 原生 JSON Number
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"42".to_vec()),
                ColumnType::MYSQL_TYPE_LONG,
                empty
            ),
            json!(42)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"-7".to_vec()),
                ColumnType::MYSQL_TYPE_TINY,
                empty
            ),
            json!(-7)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"65535".to_vec()),
                ColumnType::MYSQL_TYPE_SHORT,
                unsigned
            ),
            json!(65535)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"2026".to_vec()),
                ColumnType::MYSQL_TYPE_YEAR,
                empty
            ),
            json!(2026)
        );

        // 安全边界内 64 位整数仍转数字；超出 2^53 - 1 的雪花 ID 保留字符串防 JS 精度丢失
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"9007199254740991".to_vec()),
                ColumnType::MYSQL_TYPE_LONGLONG,
                empty
            ),
            json!(9_007_199_254_740_991_i64)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"1864293847261923456".to_vec()),
                ColumnType::MYSQL_TYPE_LONGLONG,
                empty
            ),
            json!("1864293847261923456")
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"-9007199254740992".to_vec()),
                ColumnType::MYSQL_TYPE_LONGLONG,
                empty
            ),
            json!("-9007199254740992")
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"18446744073709551615".to_vec()),
                ColumnType::MYSQL_TYPE_LONGLONG,
                unsigned
            ),
            json!("18446744073709551615")
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Int(1864293847261923456),
                ColumnType::MYSQL_TYPE_LONGLONG,
                empty
            ),
            json!("1864293847261923456")
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::UInt(u64::MAX),
                ColumnType::MYSQL_TYPE_LONGLONG,
                unsigned
            ),
            json!(u64::MAX.to_string())
        );
    }

    #[test]
    fn test_mysql_val_to_json_float_decimal_json_bit_and_strings() {
        let empty = ColumnFlags::empty();

        // FLOAT / DOUBLE -> 原生 JSON Number
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"98.5".to_vec()),
                ColumnType::MYSQL_TYPE_DOUBLE,
                empty
            ),
            json!(98.5)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"3.25".to_vec()),
                ColumnType::MYSQL_TYPE_FLOAT,
                empty
            ),
            json!(3.25)
        );

        // DECIMAL / NEWDECIMAL -> 保留精确字符串与尾部 0
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"12345.60".to_vec()),
                ColumnType::MYSQL_TYPE_NEWDECIMAL,
                empty
            ),
            json!("12345.60")
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"99.00".to_vec()),
                ColumnType::MYSQL_TYPE_DECIMAL,
                empty
            ),
            json!("99.00")
        );

        // MYSQL_TYPE_JSON -> 原生 JSON 对象
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(br#"{"env":"dev","ok":true}"#.to_vec()),
                ColumnType::MYSQL_TYPE_JSON,
                empty
            ),
            json!({"env": "dev", "ok": true})
        );

        // MYSQL_TYPE_BIT -> 原生 JSON 整数
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(vec![1]),
                ColumnType::MYSQL_TYPE_BIT,
                empty
            ),
            json!(1)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(vec![0]),
                ColumnType::MYSQL_TYPE_BIT,
                empty
            ),
            json!(0)
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(vec![0x01, 0x02]),
                ColumnType::MYSQL_TYPE_BIT,
                empty
            ),
            json!(258)
        );

        // VARCHAR 中的纯数字绝不误转
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(b"42".to_vec()),
                ColumnType::MYSQL_TYPE_VAR_STRING,
                empty
            ),
            json!("42")
        );

        // NULL 与非法 UTF-8 二进制
        assert_eq!(
            mysql_val_to_json(MysqlValue::NULL, ColumnType::MYSQL_TYPE_NULL, empty),
            JsonValue::Null
        );
        assert_eq!(
            mysql_val_to_json(
                MysqlValue::Bytes(vec![0xff, 0xfe, 0x01]),
                ColumnType::MYSQL_TYPE_BLOB,
                empty
            ),
            json!("<BINARY 3 bytes>")
        );
    }
}
