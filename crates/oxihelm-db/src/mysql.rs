//! MySQL / MariaDB 异步原生驱动（基于 mysql_async + 系统 native-tls）。

use std::time::{Duration, Instant};

use mysql_async::prelude::*;
use mysql_async::{Conn, OptsBuilder, Row, Value as MysqlValue};
use oxihelm_types::{
    ConnectionSummary, DbDatabaseNode, DbQueryResult, DbSchemaTree, DbTableNode, DbTestResult,
    OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

/// 默认建连与查询超时时间，防止目标无响应导致界面挂起。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次查询最大预览行数。
const MAX_PREVIEW_ROWS: usize = 500;
/// 对象树自动展开表信息的非系统库数量上限。
const MAX_SCHEMA_DBS: usize = 10;

/// 构建单次 MySQL 连接（附带超时保护）。
async fn open_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Conn> {
    let mut builder = OptsBuilder::default()
        .ip_or_hostname(conn_info.host.clone())
        .tcp_port(if conn_info.port == 0 {
            3306
        } else {
            conn_info.port
        });

    if let Some(user) = conn_info.username.as_deref().filter(|s| !s.is_empty()) {
        builder = builder.user(Some(user.to_string()));
    }
    if let Some(pass) = password.filter(|s| !s.is_empty()) {
        builder = builder.pass(Some(pass.to_string()));
    }
    let effective_db = db_override.filter(|s| !s.trim().is_empty()).or_else(|| {
        conn_info
            .database
            .as_deref()
            .filter(|s| !s.trim().is_empty())
    });
    if let Some(db) = effective_db {
        builder = builder.db_name(Some(db.to_string()));
    }

    tokio::time::timeout(CONNECT_TIMEOUT, Conn::new(builder))
        .await
        .map_err(|_| {
            OxiError::Execution(format!(
                "连接 MySQL {}:{} 超时（{}秒）",
                conn_info.host,
                conn_info.port,
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| OxiError::Execution(format!("连接 MySQL 失败: {e}")))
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
    let _ = conn.disconnect().await;

    let server_version = version.unwrap_or_else(|| "unknown".to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: server_version.clone(),
        elapsed_ms,
        message: format!("连接成功，MySQL 版本 {server_version}"),
    })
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
        let tables = if target_dbs.contains(&db_name) {
            let rows: Vec<(String, String, Option<u64>, Option<String>)> = conn
                .exec(
                    "SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT
                     FROM information_schema.TABLES
                     WHERE TABLE_SCHEMA = ?
                     ORDER BY TABLE_TYPE ASC, TABLE_NAME ASC",
                    (&db_name,),
                )
                .await
                .unwrap_or_default();

            rows.into_iter()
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
                .collect()
        } else {
            vec![]
        };

        databases.push(DbDatabaseNode {
            name: db_name,
            tables,
        });
    }

    let _ = conn.disconnect().await;
    Ok(DbSchemaTree { databases })
}

/// 执行 MySQL 查询或变更语句并返回统一结构化结果。
pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("SQL 语句不能为空".to_string()));
    }
    let start = Instant::now();
    let mut conn = open_conn(conn_info, password, database).await?;

    let mut result = conn
        .query_iter(trimmed)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 执行失败: {e}")))?;

    let columns: Vec<String> = result
        .columns_ref()
        .iter()
        .map(|c| c.name_str().into_owned())
        .collect();

    if columns.is_empty() {
        let affected = result.affected_rows();
        let _ = result.drop_result().await;
        let _ = conn.disconnect().await;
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
        for i in 0..col_len {
            let v: MysqlValue = row.get(i).unwrap_or(MysqlValue::NULL);
            vals.push(mysql_val_to_json(v));
        }
        rows.push(vals);
    }

    let _ = conn.disconnect().await;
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

fn mysql_val_to_json(v: MysqlValue) -> JsonValue {
    match v {
        MysqlValue::NULL => JsonValue::Null,
        MysqlValue::Bytes(bytes) => match String::from_utf8(bytes) {
            Ok(s) => JsonValue::String(s),
            Err(e) => {
                let raw = e.into_bytes();
                JsonValue::String(format!("<BINARY {} bytes>", raw.len()))
            }
        },
        MysqlValue::Int(i) => JsonValue::from(i),
        MysqlValue::UInt(u) => JsonValue::from(u),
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
