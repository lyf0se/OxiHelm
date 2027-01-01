//! 原生多结果集执行与手动事务会话管理（连接独立于连接池，避免未提交事务回流连接池）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mysql_async::prelude::Queryable;
use oxihelm_types::{ConnectionKind, ConnectionSummary, DbResultSetItem, OxiError, OxiResult};
use serde_json::Value as JsonValue;
use tokio_postgres::SimpleQueryMessage;

const MAX_RESULT_ROWS: usize = 2000;
const TX_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// 全局手动事务会话数量上限，防止泄漏或恶意堆积耗尽数据库连接。
pub(crate) const MAX_TX_SESSIONS: usize = 16;

fn mysql_val_to_json(v: &mysql_async::Value) -> JsonValue {
    use mysql_async::Value as Mv;
    match v {
        Mv::NULL => JsonValue::Null,
        Mv::Int(i) => JsonValue::Number((*i).into()),
        Mv::UInt(u) => JsonValue::Number((*u).into()),
        Mv::Float(f) => serde_json::Number::from_f64(*f as f64)
            .map_or_else(|| JsonValue::String(format!("{f}")), JsonValue::Number),
        Mv::Double(d) => serde_json::Number::from_f64(*d)
            .map_or_else(|| JsonValue::String(format!("{d}")), JsonValue::Number),
        Mv::Bytes(b) => JsonValue::String(String::from_utf8_lossy(b).into_owned()),
        Mv::Date(y, m, d, hh, mm, ss, micro) => {
            if *micro == 0 {
                JsonValue::String(format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}"))
            } else {
                JsonValue::String(format!(
                    "{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}.{micro:06}"
                ))
            }
        }
        Mv::Time(neg, days, hh, mm, ss, micro) => {
            let sign = if *neg { "-" } else { "" };
            let hours = u64::from(*days) * 24 + u64::from(*hh);
            if *micro == 0 {
                JsonValue::String(format!("{sign}{hours:02}:{mm:02}:{ss:02}"))
            } else {
                JsonValue::String(format!("{sign}{hours:02}:{mm:02}:{ss:02}.{micro:06}"))
            }
        }
    }
}

/// 按分号切分 SQL：复用与前端 `sqlSplit.ts` 同语义的词法切分器（识别引号 / 注释 / 美元引号）。
pub fn split_sql_simple(sql: &str) -> Vec<String> {
    crate::sql_split::split_sql_statements(sql)
}

async fn execute_mysql_multi(
    conn: &mut mysql_async::Conn,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    let mut qr = conn
        .query_iter(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 多语句执行失败: {e}")))?;
    let mut sets = Vec::new();
    while !qr.is_empty() {
        let affected = qr.affected_rows();
        let cols: Vec<String> = qr
            .columns()
            .map(|c| c.iter().map(|col| col.name_str().to_string()).collect())
            .unwrap_or_default();
        let raw_rows: Vec<mysql_async::Row> = qr
            .collect()
            .await
            .map_err(|e| OxiError::Execution(format!("读取 MySQL 结果集失败: {e}")))?;
        let rows: Vec<Vec<JsonValue>> = raw_rows
            .iter()
            .take(MAX_RESULT_ROWS)
            .map(|row| {
                (0..cols.len())
                    .map(|i| mysql_val_to_json(&row[i]))
                    .collect()
            })
            .collect();
        if !cols.is_empty() || affected > 0 {
            sets.push(DbResultSetItem {
                columns: cols,
                rows,
                affected_rows: if affected > 0 {
                    affected
                } else {
                    raw_rows.len() as u64
                },
            });
        }
    }
    if sets.is_empty() {
        sets.push(DbResultSetItem {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: 0,
        });
    }
    Ok(sets)
}

async fn execute_pg_multi(
    client: &tokio_postgres::Client,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    let messages = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("PostgreSQL 多语句执行失败: {e}")))?;
    let mut sets = Vec::new();
    let mut cur_cols: Vec<String> = Vec::new();
    let mut cur_rows: Vec<Vec<JsonValue>> = Vec::new();
    for msg in messages {
        match msg {
            SimpleQueryMessage::RowDescription(cols) => {
                cur_cols = cols.iter().map(|c| c.name().to_string()).collect();
            }
            SimpleQueryMessage::Row(row) => {
                if cur_rows.len() >= MAX_RESULT_ROWS {
                    continue;
                }
                // PG Simple Query 的 NULL 与空字符串必须严格区分：Option<&str> -> JsonValue::Null
                let vals = (0..cur_cols.len())
                    .map(|i| pg_text_to_json(row.get(i)))
                    .collect();
                cur_rows.push(vals);
            }
            SimpleQueryMessage::CommandComplete(affected)
                if !cur_cols.is_empty() || affected > 0 =>
            {
                sets.push(DbResultSetItem {
                    columns: std::mem::take(&mut cur_cols),
                    rows: std::mem::take(&mut cur_rows),
                    affected_rows: affected,
                });
            }
            _ => {}
        }
    }
    if sets.is_empty() {
        sets.push(DbResultSetItem {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: 0,
        });
    }
    Ok(sets)
}

/// 将 PG 文本协议单元格转为 JSON：`None` 保留为 `NULL`，`Some("")` 保留为空字符串。
pub(crate) fn pg_text_to_json(cell: Option<&str>) -> JsonValue {
    match cell {
        Some(text) => JsonValue::String(text.to_string()),
        None => JsonValue::Null,
    }
}

async fn execute_sqlite_multi(path: &str, sql: &str) -> OxiResult<Vec<DbResultSetItem>> {
    let statements = split_sql_simple(sql);
    let mut sets = Vec::new();
    for stmt in statements {
        let res = crate::sqlite::execute_query_cancellable(path.to_string(), stmt, None).await?;
        sets.push(DbResultSetItem {
            columns: res.columns,
            rows: res.rows,
            affected_rows: res.affected_rows,
        });
    }
    Ok(sets)
}

pub async fn execute_multi_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    if sql.trim().is_empty() {
        return Err(OxiError::Validation("SQL 不能为空".into()));
    }
    match conn_info.kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let mut conn = crate::mysql::open_conn(conn_info, password, database).await?;
            let res = execute_mysql_multi(&mut conn, sql).await;
            let _ = conn.disconnect().await;
            res
        }
        ConnectionKind::Postgres => {
            let client = crate::postgres::open_client(conn_info, password, database).await?;
            execute_pg_multi(&client, sql).await
        }
        ConnectionKind::Sqlite => execute_sqlite_multi(conn_info.host.trim(), sql).await,
        ConnectionKind::Sqlserver => {
            let mut client = crate::sqlserver::open_client(conn_info, password, database).await?;
            crate::multi_query_mssql::execute_mssql_multi(&mut client, sql).await
        }
        ConnectionKind::Oracle => {
            crate::oracle_driver::execute_multi(conn_info, password, sql).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "原生多结果集暂不支持 {other:?}，请逐条执行"
        ))),
    }
}

// ===========================================================================
// 手动事务会话（独立于连接池，支持闲置自动回滚）
// ===========================================================================

enum TxBackend {
    Mysql(mysql_async::Conn),
    Pg(Arc<tokio_postgres::Client>),
    Sqlite(Arc<Mutex<rusqlite::Connection>>),
    Mssql(crate::sqlserver::MssqlClient),
    Oracle(oracle_rs::Connection),
}

struct ActiveTxSession {
    connection_id: String,
    backend: tokio::sync::Mutex<TxBackend>,
    last_used: Mutex<Instant>,
}

static TX_SESSIONS: OnceLock<Mutex<HashMap<String, Arc<ActiveTxSession>>>> = OnceLock::new();
static TX_SEQ: AtomicU64 = AtomicU64::new(1);
static TX_REAPER_STARTED: OnceLock<()> = OnceLock::new();
#[cfg(test)]
pub(crate) static SESSION_TEST_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn sessions_map() -> &'static Mutex<HashMap<String, Arc<ActiveTxSession>>> {
    TX_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ensure_reaper() {
    TX_REAPER_STARTED.get_or_init(|| {
        tokio::spawn(async {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                let stale: Vec<(String, Arc<ActiveTxSession>)> = {
                    let Ok(mut guard) = sessions_map().lock() else {
                        continue;
                    };
                    let mut taken = Vec::new();
                    guard.retain(|id, session| {
                        let expired = session
                            .last_used
                            .lock()
                            .map(|t| t.elapsed() > TX_IDLE_TIMEOUT)
                            .unwrap_or(false);
                        if expired {
                            taken.push((id.clone(), session.clone()));
                        }
                        !expired
                    });
                    taken
                };
                for (_, session) in stale {
                    rollback_backend(&session.backend).await;
                }
            }
        });
    });
}

async fn rollback_backend(backend: &tokio::sync::Mutex<TxBackend>) {
    let mut guard = backend.lock().await;
    match &mut *guard {
        TxBackend::Mysql(c) => {
            let _ = c.query_drop("ROLLBACK").await;
        }
        TxBackend::Pg(c) => {
            let _ = c.batch_execute("ROLLBACK").await;
        }
        TxBackend::Sqlite(c) => {
            let conn = c.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(g) = conn.lock() {
                    let _ = g.execute_batch("ROLLBACK;");
                }
            })
            .await;
        }
        TxBackend::Mssql(c) => {
            let _ = c.execute("ROLLBACK", &[]).await;
        }
        TxBackend::Oracle(c) => {
            let _ = c.execute("ROLLBACK", &[]).await;
        }
    }
}

pub async fn begin_session(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
) -> OxiResult<String> {
    ensure_reaper();
    {
        let map = sessions_map()
            .lock()
            .map_err(|_| OxiError::Execution("事务会话锁异常".into()))?;
        if map.len() >= MAX_TX_SESSIONS {
            return Err(OxiError::Validation(format!(
                "当前手动事务会话数量已达上限（{MAX_TX_SESSIONS} 个），请先提交或回滚不再使用的事务"
            )));
        }
    }
    let backend = match conn_info.kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let mut c = crate::mysql::open_conn(conn_info, password, database).await?;
            c.query_drop("START TRANSACTION")
                .await
                .map_err(|e| OxiError::Execution(format!("开启 MySQL 事务失败: {e}")))?;
            TxBackend::Mysql(c)
        }
        ConnectionKind::Postgres => {
            let client = crate::postgres::open_client(conn_info, password, database).await?;
            let client = Arc::new(client);
            client
                .batch_execute("BEGIN")
                .await
                .map_err(|e| OxiError::Execution(format!("开启 PostgreSQL 事务失败: {e}")))?;
            TxBackend::Pg(client)
        }
        ConnectionKind::Sqlite => {
            let path = conn_info.host.trim().to_string();
            let conn = tokio::task::spawn_blocking(move || {
                let c = rusqlite::Connection::open(&path)
                    .map_err(|e| OxiError::Execution(format!("打开 SQLite 失败: {e}")))?;
                c.execute_batch("BEGIN IMMEDIATE;")
                    .map_err(|e| OxiError::Execution(format!("开启 SQLite 事务失败: {e}")))?;
                Ok::<_, OxiError>(c)
            })
            .await
            .map_err(|e| OxiError::Execution(format!("SQLite 事务任务异常: {e}")))??;
            TxBackend::Sqlite(Arc::new(Mutex::new(conn)))
        }
        ConnectionKind::Sqlserver => {
            let mut c = crate::sqlserver::open_client(conn_info, password, database).await?;
            crate::multi_query_mssql::exec_control(&mut c, "BEGIN TRANSACTION").await?;
            TxBackend::Mssql(c)
        }
        ConnectionKind::Oracle => {
            let c = crate::oracle_driver::open_conn(conn_info, password).await?;
            c.execute("SET TRANSACTION READ WRITE", &[])
                .await
                .map_err(|e| OxiError::Execution(format!("开启 Oracle 事务失败: {e}")))?;
            TxBackend::Oracle(c)
        }
        other => {
            return Err(OxiError::NotImplemented(format!(
                "手动事务会话暂不支持 {other:?}"
            )))
        }
    };
    let seq = TX_SEQ.fetch_add(1, Ordering::Relaxed);
    let tx_id = format!("tx_{}_{}", std::process::id(), seq);
    let session = Arc::new(ActiveTxSession {
        connection_id: conn_info.id.clone(),
        backend: tokio::sync::Mutex::new(backend),
        last_used: Mutex::new(Instant::now()),
    });
    {
        let mut map = sessions_map()
            .lock()
            .map_err(|_| OxiError::Execution("事务会话锁异常".into()))?;
        if map.len() >= MAX_TX_SESSIONS {
            return Err(OxiError::Validation(format!(
                "当前手动事务会话数量已达上限（{MAX_TX_SESSIONS} 个），请先提交或回滚不再使用的事务"
            )));
        }
        map.insert(tx_id.clone(), session);
    }
    Ok(tx_id)
}

/// 回收并回滚全部活跃手动事务会话（保险库锁定或应用退出时调用）。
pub fn clear_all_sessions() -> usize {
    let drained: Vec<Arc<ActiveTxSession>> = match sessions_map().lock() {
        Ok(mut map) => map.drain().map(|(_, v)| v).collect(),
        Err(_) => return 0,
    };
    let count = drained.len();
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move {
            for session in drained {
                rollback_backend(&session.backend).await;
            }
        });
    }
    count
}

/// 当前活跃手动事务会话数量（用于泄漏防护与单测断言）。
pub fn active_session_count() -> usize {
    sessions_map().lock().map(|m| m.len()).unwrap_or(0)
}

fn get_session(tx_id: &str) -> OxiResult<Arc<ActiveTxSession>> {
    sessions_map()
        .lock()
        .map_err(|_| OxiError::Execution("事务会话锁异常".into()))?
        .get(tx_id)
        .cloned()
        .ok_or_else(|| OxiError::Validation(format!("事务会话 {tx_id} 不存在或已结束")))
}

pub fn session_connection_id(tx_id: &str) -> OxiResult<String> {
    Ok(get_session(tx_id)?.connection_id.clone())
}

/// 在已开启的事务会话内执行一条或多条 SQL，返回全部结果集（不再丢弃第 2+ 个结果集）。
pub async fn exec_in_session(tx_id: &str, sql: &str) -> OxiResult<Vec<DbResultSetItem>> {
    let session = get_session(tx_id)?;
    if let Ok(mut t) = session.last_used.lock() {
        *t = Instant::now();
    }
    let mut guard = session.backend.lock().await;
    match &mut *guard {
        TxBackend::Mysql(c) => execute_mysql_multi(c, sql).await,
        TxBackend::Pg(client) => execute_pg_multi(client, sql).await,
        TxBackend::Mssql(c) => crate::multi_query_mssql::execute_mssql_multi(c, sql).await,
        TxBackend::Oracle(c) => crate::oracle_driver::exec_in_tx_conn(c, sql).await,
        TxBackend::Sqlite(c) => {
            let conn = c.clone();
            let sql_owned = sql.to_string();
            tokio::task::spawn_blocking(move || {
                let g = conn
                    .lock()
                    .map_err(|_| OxiError::Execution("SQLite 事务连接锁异常".into()))?;
                let statements = split_sql_simple(&sql_owned);
                let mut sets = Vec::new();
                for stmt in statements {
                    let mut prepared = g
                        .prepare(&stmt)
                        .map_err(|e| OxiError::Execution(format!("SQL 解析失败（{stmt}）: {e}")))?;
                    let col_count = prepared.column_count();
                    if col_count == 0 {
                        let affected = prepared
                            .execute([])
                            .map_err(|e| OxiError::Execution(format!("执行失败: {e}")))?
                            as u64;
                        sets.push(DbResultSetItem {
                            columns: Vec::new(),
                            rows: Vec::new(),
                            affected_rows: affected,
                        });
                        continue;
                    }
                    let columns: Vec<String> = prepared.column_names().map(str::to_owned).collect();
                    let mut cur = prepared
                        .query([])
                        .map_err(|e| OxiError::Execution(format!("查询失败: {e}")))?;
                    let mut rows = Vec::new();
                    while let Some(row) = cur
                        .next()
                        .map_err(|e| OxiError::Execution(format!("读取行失败: {e}")))?
                    {
                        if rows.len() >= MAX_RESULT_ROWS {
                            break;
                        }
                        let mut vals = Vec::with_capacity(col_count);
                        for i in 0..col_count {
                            let v: rusqlite::types::Value =
                                row.get(i).unwrap_or(rusqlite::types::Value::Null);
                            vals.push(sqlite_value_to_json(v));
                        }
                        rows.push(vals);
                    }
                    sets.push(DbResultSetItem {
                        columns,
                        rows,
                        affected_rows: 0,
                    });
                }
                if sets.is_empty() {
                    sets.push(DbResultSetItem {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        affected_rows: 0,
                    });
                }
                Ok(sets)
            })
            .await
            .map_err(|e| OxiError::Execution(format!("SQLite 执行异常: {e}")))?
        }
    }
}

fn sqlite_value_to_json(v: rusqlite::types::Value) -> JsonValue {
    match v {
        rusqlite::types::Value::Null => JsonValue::Null,
        rusqlite::types::Value::Integer(n) => JsonValue::Number(n.into()),
        rusqlite::types::Value::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        rusqlite::types::Value::Text(t) => JsonValue::String(t),
        rusqlite::types::Value::Blob(b) => JsonValue::String(format!("<BLOB {}B>", b.len())),
    }
}

pub async fn end_session(tx_id: &str, commit: bool) -> OxiResult<String> {
    let session = sessions_map()
        .lock()
        .map_err(|_| OxiError::Execution("事务会话锁异常".into()))?
        .remove(tx_id)
        .ok_or_else(|| OxiError::Validation(format!("事务会话 {tx_id} 不存在或已结束")))?;
    let mut guard = session.backend.lock().await;
    match &mut *guard {
        TxBackend::Mysql(c) => {
            if commit {
                c.query_drop("COMMIT")
                    .await
                    .map_err(|e| OxiError::Execution(format!("COMMIT 失败: {e}")))?;
            } else {
                c.query_drop("ROLLBACK")
                    .await
                    .map_err(|e| OxiError::Execution(format!("ROLLBACK 失败: {e}")))?;
            }
        }
        TxBackend::Pg(client) => {
            let sql = if commit { "COMMIT" } else { "ROLLBACK" };
            client
                .batch_execute(sql)
                .await
                .map_err(|e| OxiError::Execution(format!("{sql} 失败: {e}")))?;
        }
        TxBackend::Sqlite(c) => {
            let conn = c.clone();
            tokio::task::spawn_blocking(move || {
                if let Ok(g) = conn.lock() {
                    let sql = if commit { "COMMIT;" } else { "ROLLBACK;" };
                    g.execute_batch(sql)
                        .map_err(|e| OxiError::Execution(format!("{sql} 失败: {e}")))?;
                }
                Ok::<_, OxiError>(())
            })
            .await
            .map_err(|e| OxiError::Execution(format!("结束事务异常: {e}")))??
        }
        TxBackend::Mssql(c) => {
            let sql = if commit { "COMMIT" } else { "ROLLBACK" };
            crate::multi_query_mssql::exec_control(c, sql).await?;
        }
        TxBackend::Oracle(c) => {
            let sql = if commit { "COMMIT" } else { "ROLLBACK" };
            c.execute(sql, &[])
                .await
                .map_err(|e| OxiError::Execution(format!("{sql} 失败: {e}")))?;
        }
    }
    Ok(format!(
        "事务 {} 已{}",
        tx_id,
        if commit {
            "提交（COMMIT）"
        } else {
            "回滚（ROLLBACK）"
        }
    ))
}
