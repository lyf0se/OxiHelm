//! 原生多结果集执行与手动事务会话管理（连接独立于连接池，避免未提交事务回流连接池）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mysql_async::prelude::Queryable;
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbQueryResult, DbResultSetItem, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;
use tokio_postgres::SimpleQueryMessage;

const MAX_RESULT_ROWS: usize = 2000;
const TX_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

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

/// 按分号切分 SQL（忽略单/双引号与行注释内的分号）。
pub fn split_sql_simple(sql: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut in_line_comment = false;
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if in_line_comment {
            if c == '\n' {
                in_line_comment = false;
                buf.push(c);
            }
            i += 1;
            continue;
        }
        if !in_single && !in_double && c == '-' && i + 1 < chars.len() && chars[i + 1] == '-' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if c == '\'' && !in_double {
            if in_single && i + 1 < chars.len() && chars[i + 1] == '\'' {
                buf.push(c);
                buf.push(c);
                i += 2;
                continue;
            }
            in_single = !in_single;
        } else if c == '"' && !in_single {
            in_double = !in_double;
        }
        if c == ';' && !in_single && !in_double {
            let s = buf.trim();
            if !s.is_empty() {
                out.push(s.to_string());
            }
            buf.clear();
        } else {
            buf.push(c);
        }
        i += 1;
    }
    let tail = buf.trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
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
                let vals = (0..cur_cols.len())
                    .map(|i| {
                        let s: &str = row.get(i).unwrap_or("");
                        JsonValue::String(s.to_string())
                    })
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
    Ok(sets)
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
}

struct ActiveTxSession {
    connection_id: String,
    backend: tokio::sync::Mutex<TxBackend>,
    last_used: Mutex<Instant>,
}

static TX_SESSIONS: OnceLock<Mutex<HashMap<String, Arc<ActiveTxSession>>>> = OnceLock::new();
static TX_SEQ: AtomicU64 = AtomicU64::new(1);
static TX_REAPER_STARTED: OnceLock<()> = OnceLock::new();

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
    }
}

pub async fn begin_session(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
) -> OxiResult<String> {
    ensure_reaper();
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
    if let Ok(mut map) = sessions_map().lock() {
        map.insert(tx_id.clone(), session);
    }
    Ok(tx_id)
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

pub async fn exec_in_session(tx_id: &str, sql: &str) -> OxiResult<DbQueryResult> {
    let session = get_session(tx_id)?;
    if let Ok(mut t) = session.last_used.lock() {
        *t = Instant::now();
    }
    let start = Instant::now();
    let mut guard = session.backend.lock().await;
    match &mut *guard {
        TxBackend::Mysql(c) => {
            let sets = execute_mysql_multi(c, sql).await?;
            let first = sets.into_iter().next().unwrap_or(DbResultSetItem {
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: 0,
            });
            let rows_len = first.rows.len() as u64;
            Ok(DbQueryResult {
                columns: first.columns,
                rows: first.rows,
                affected_rows: if first.affected_rows > 0 {
                    first.affected_rows
                } else {
                    rows_len
                },
                elapsed_ms: start.elapsed().as_millis() as u64,
                truncated: false,
                message: format!(
                    "事务内执行完成（未提交，影响 {} 行）",
                    first.affected_rows.max(rows_len)
                ),
            })
        }
        TxBackend::Pg(client) => {
            let sets = execute_pg_multi(client, sql).await?;
            let first = sets.into_iter().next().unwrap_or(DbResultSetItem {
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: 0,
            });
            let affected = first.affected_rows;
            let rows_len = first.rows.len() as u64;
            Ok(DbQueryResult {
                columns: first.columns,
                rows: first.rows,
                affected_rows: if affected > 0 { affected } else { rows_len },
                elapsed_ms: start.elapsed().as_millis() as u64,
                truncated: false,
                message: format!("事务内执行完成（未提交，影响 {affected} 行）"),
            })
        }
        TxBackend::Sqlite(c) => {
            let conn = c.clone();
            let sql_owned = sql.to_string();
            tokio::task::spawn_blocking(move || {
                let start_ms = start.elapsed().as_millis() as u64;
                let g = conn
                    .lock()
                    .map_err(|_| OxiError::Execution("SQLite 事务连接锁异常".into()))?;
                let mut stmt = g
                    .prepare(&sql_owned)
                    .map_err(|e| OxiError::Execution(format!("SQL 解析失败: {e}")))?;
                let col_count = stmt.column_count();
                if col_count == 0 {
                    let affected = stmt
                        .execute([])
                        .map_err(|e| OxiError::Execution(format!("执行失败: {e}")))?
                        as u64;
                    return Ok(DbQueryResult {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        affected_rows: affected,
                        elapsed_ms: start_ms,
                        truncated: false,
                        message: format!("事务内执行完成（未提交，影响 {affected} 行）"),
                    });
                }
                let columns: Vec<String> = stmt.column_names().map(str::to_owned).collect();
                let mut cur = stmt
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
                        vals.push(match v {
                            rusqlite::types::Value::Null => JsonValue::Null,
                            rusqlite::types::Value::Integer(n) => JsonValue::Number(n.into()),
                            rusqlite::types::Value::Real(f) => serde_json::Number::from_f64(f)
                                .map(JsonValue::Number)
                                .unwrap_or(JsonValue::Null),
                            rusqlite::types::Value::Text(t) => JsonValue::String(t),
                            rusqlite::types::Value::Blob(b) => {
                                JsonValue::String(format!("<BLOB {}B>", b.len()))
                            }
                        });
                    }
                    rows.push(vals);
                }
                Ok(DbQueryResult {
                    columns,
                    rows,
                    affected_rows: 0,
                    elapsed_ms: start_ms,
                    truncated: false,
                    message: "事务内查询完成（未提交）".into(),
                })
            })
            .await
            .map_err(|e| OxiError::Execution(format!("SQLite 执行异常: {e}")))?
        }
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
