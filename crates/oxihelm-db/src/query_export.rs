//! 独立的全量查询导出通道（供 Excel 导出复用，不复用 2000 行预览截断）。
//!
//! 与 `execute_sql*` 的预览接口分开：预览上限固定 2000 行只服务界面网格；
//! 导出按调用方给定的 `max_rows`（上限 1_048_000）流式读取结果，保留精确数值类型。

use std::time::Instant;

use oxihelm_types::{ConnectionKind, ConnectionSummary, DbQueryResult, OxiError, OxiResult};
use serde_json::Value as JsonValue;

/// Excel 单次导出允许的最大行数（与 `excel_io::MAX_EXCEL_EXPORT_ROWS` 对齐）。
pub const MAX_EXPORT_ROWS: usize = 1_048_000;

/// 执行只读查询并按 `max_rows` 上限返回完整结果（不经过预览截断）。
pub async fn execute_query_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    max_rows: usize,
) -> OxiResult<DbQueryResult> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("导出 SQL 不能为空".to_string()));
    }
    let limit = max_rows.clamp(1, MAX_EXPORT_ROWS);
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            execute_sqlite_export(
                conn_info.host.trim().to_string(),
                trimmed.to_string(),
                limit,
            )
            .await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            execute_mysql_export(conn_info, password, database, trimmed, limit).await
        }
        ConnectionKind::Postgres => {
            execute_pg_export(conn_info, password, database, trimmed, limit).await
        }
        ConnectionKind::Sqlserver => {
            execute_mssql_export(conn_info, password, database, trimmed, limit).await
        }
        ConnectionKind::Clickhouse => {
            execute_clickhouse_export(conn_info, password, database, trimmed, limit).await
        }
        ConnectionKind::Oracle => execute_oracle_export(conn_info, password, trimmed, limit).await,
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持 Excel 导出"
        ))),
    }
}

fn finish_result(
    columns: Vec<String>,
    rows: Vec<Vec<JsonValue>>,
    truncated: bool,
    start: Instant,
    limit: usize,
) -> DbQueryResult {
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if truncated {
        format!("导出读取达到上限 {limit} 行，结果已截断")
    } else {
        format!("查询成功，返回 {} 行", rows.len())
    };
    DbQueryResult {
        columns,
        rows,
        affected_rows: 0,
        elapsed_ms,
        truncated,
        message,
    }
}

async fn execute_sqlite_export(
    path: String,
    sql: String,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let sql_owned = sql.to_string();
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let mut stmt = conn
            .prepare(&sql_owned)
            .map_err(|e| OxiError::Execution(format!("SQL 语法或准备失败: {e}")))?;
        let col_count = stmt.column_count();
        if col_count == 0 {
            return Err(OxiError::Validation(
                "导出 SQL 必须是返回结果集的只读查询".into(),
            ));
        }
        let columns: Vec<String> = stmt.column_names().map(str::to_owned).collect();
        let mut cur = stmt
            .query([])
            .map_err(|e| OxiError::Execution(format!("SQL 查询执行失败: {e}")))?;
        let mut rows: Vec<Vec<JsonValue>> = Vec::new();
        let mut truncated = false;
        while let Some(row) = cur
            .next()
            .map_err(|e| OxiError::Execution(format!("读取结果行失败: {e}")))?
        {
            if rows.len() >= limit {
                truncated = true;
                break;
            }
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let v = row
                    .get_ref(i)
                    .map_err(|e| OxiError::Execution(format!("读取列值失败: {e}")))?;
                vals.push(match v {
                    rusqlite::types::ValueRef::Null => JsonValue::Null,
                    rusqlite::types::ValueRef::Integer(n) => JsonValue::Number(n.into()),
                    rusqlite::types::ValueRef::Real(f) => serde_json::Number::from_f64(f)
                        .map(JsonValue::Number)
                        .unwrap_or(JsonValue::Null),
                    rusqlite::types::ValueRef::Text(bytes) => {
                        JsonValue::String(String::from_utf8_lossy(bytes).into_owned())
                    }
                    rusqlite::types::ValueRef::Blob(bytes) => {
                        JsonValue::String(format!("<BLOB {} bytes>", bytes.len()))
                    }
                });
            }
            rows.push(vals);
        }
        Ok(finish_result(columns, rows, truncated, start, limit))
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 导出任务异常: {e}")))?
}

async fn execute_mysql_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    use mysql_async::consts::{ColumnFlags, ColumnType};
    use mysql_async::prelude::Queryable;

    let start = Instant::now();
    let mut conn = crate::pool::acquire_mysql_conn(conn_info, password, database).await?;
    let mut result = conn
        .query_iter(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("MySQL 导出查询失败: {e}")))?;
    let col_meta: Vec<(String, ColumnType, ColumnFlags)> = result
        .columns_ref()
        .iter()
        .map(|c| (c.name_str().into_owned(), c.column_type(), c.flags()))
        .collect();
    let columns: Vec<String> = col_meta.iter().map(|(n, _, _)| n.clone()).collect();
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let mut rows: Vec<Vec<JsonValue>> = Vec::new();
    let mut truncated = false;
    while let Some(row) = result
        .next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MySQL 结果集失败: {e}")))?
    {
        if rows.len() >= limit {
            truncated = true;
            break;
        }
        let mut vals = Vec::with_capacity(col_meta.len());
        for (i, (_, col_type, col_flags)) in col_meta.iter().enumerate() {
            let v: mysql_async::Value = row.get(i).unwrap_or(mysql_async::Value::NULL);
            vals.push(crate::mysql::mysql_val_to_json(v, *col_type, *col_flags));
        }
        rows.push(vals);
    }
    let _ = result.drop_result().await;
    drop(conn);
    Ok(finish_result(columns, rows, truncated, start, limit))
}

async fn execute_pg_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let client = crate::postgres::open_client(conn_info, password, database).await?;
    let stmt = client
        .prepare(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("PostgreSQL 导出查询准备失败: {e}")))?;
    let columns: Vec<String> = stmt
        .columns()
        .iter()
        .map(|c| c.name().to_string())
        .collect();
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let raw_rows = client
        .query(&stmt, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("PostgreSQL 导出查询失败: {e}")))?;
    let truncated = raw_rows.len() > limit;
    let col_types: Vec<tokio_postgres::types::Type> =
        stmt.columns().iter().map(|c| c.type_().clone()).collect();
    let rows: Vec<Vec<JsonValue>> = raw_rows
        .into_iter()
        .take(limit)
        .map(|row| {
            col_types
                .iter()
                .enumerate()
                .map(|(i, ty)| crate::postgres::pg_cell_to_json(&row, i, ty))
                .collect()
        })
        .collect();
    Ok(finish_result(columns, rows, truncated, start, limit))
}

async fn execute_mssql_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    use futures_util::TryStreamExt;

    let start = Instant::now();
    let mut client = crate::sqlserver::open_client(conn_info, password, database).await?;
    let mut stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 导出查询失败: {e}")))?;
    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<JsonValue>> = Vec::new();
    let mut truncated = false;
    while let Some(item) = stream
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 结果集失败: {e}")))?
    {
        match item {
            tiberius::QueryItem::Metadata(meta) => {
                if columns.is_empty() {
                    columns = meta
                        .columns()
                        .iter()
                        .enumerate()
                        .map(|(i, c)| {
                            let n = c.name();
                            if n.is_empty() {
                                format!("col_{}", i + 1)
                            } else {
                                n.to_string()
                            }
                        })
                        .collect();
                }
            }
            tiberius::QueryItem::Row(row) => {
                if rows.len() >= limit {
                    truncated = true;
                    break;
                }
                rows.push(crate::sqlserver::row_to_json_vec(row));
            }
        }
    }
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    Ok(finish_result(columns, rows, truncated, start, limit))
}

async fn execute_clickhouse_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let (client, base_url) = crate::clickhouse::build_client_and_url(conn_info)?;
    let headers = crate::clickhouse::build_auth_headers(conn_info, password, database);
    let request_sql = format!("{sql} FORMAT JSONCompact");
    let url = format!("{base_url}/");
    let resp = client
        .post(&url)
        .headers(headers)
        .body(request_sql)
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("ClickHouse 导出请求失败: {e}")))?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 ClickHouse 响应体失败: {e}")))?;
    if !status.is_success() {
        return Err(OxiError::Execution(format!(
            "ClickHouse 导出失败 (HTTP {}): {}",
            status.as_u16(),
            body.trim()
        )));
    }
    let parsed: JsonValue = serde_json::from_str(&body)
        .map_err(|e| OxiError::Execution(format!("解析 ClickHouse JSONCompact 响应失败: {e}")))?;
    let columns: Vec<String> = parsed
        .get("meta")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let raw_data = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let truncated = raw_data.len() > limit;
    let rows: Vec<Vec<JsonValue>> = raw_data
        .into_iter()
        .take(limit)
        .map(|row| match row {
            JsonValue::Array(cells) => cells,
            other => vec![other],
        })
        .collect();
    Ok(finish_result(columns, rows, truncated, start, limit))
}

async fn execute_oracle_export(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
    limit: usize,
) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let conn = crate::oracle_driver::open_conn(conn_info, password).await?;
    let res = conn
        .query(sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("Oracle 导出查询失败: {e}")))?;
    let _ = conn.close().await;
    let columns: Vec<String> = res.columns.iter().map(|c| c.name.clone()).collect();
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let truncated = res.rows.len() > limit;
    let rows: Vec<Vec<JsonValue>> = res
        .rows
        .into_iter()
        .take(limit)
        .map(|row| {
            (0..columns.len())
                .map(|i| {
                    row.get(i)
                        .map(crate::oracle_driver::oracle_value_to_json)
                        .unwrap_or(JsonValue::Null)
                })
                .collect()
        })
        .collect();
    Ok(finish_result(columns, rows, truncated, start, limit))
}
