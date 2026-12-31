//! 流式全量查询导出通道（供 Excel 导出复用，不复用 2000 行预览截断）。
//!
//! 真正的流式设计：各驱动按行流式读取（PG `query_raw`、MySQL `query_iter`、
//! SQL Server `simple_query`、ClickHouse HTTP 分块、Oracle 服务端 `ROWNUM` 限流），
//! 每 512 行回调一次 [`ExportSink::on_rows`]，调用方直接写入常量内存 `.xlsx`，
//! 不在内存中累积全量结果集；达到 `max_rows` 后通过 `ExportSummary::truncated` 告知截断。

use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError, OxiResult};
use serde_json::Value as JsonValue;

/// Excel 单次导出允许的最大行数（与 `excel_io::MAX_EXCEL_EXPORT_ROWS` 对齐）。
pub const MAX_EXPORT_ROWS: usize = 1_048_000;
/// 每次回调写入 sink 的行数批次上限。
const BATCH_SIZE: usize = 512;

/// 导出结果摘要。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportSummary {
    pub row_count: u64,
    /// 达到 `max_rows` 上限时是否仍有未导出的后续行。
    pub truncated: bool,
}

/// 流式导出接收器（列头只回调一次，随后按批次回调行数据）。
pub trait ExportSink {
    fn on_columns(&mut self, columns: &[String]) -> OxiResult<()>;
    fn on_rows(&mut self, rows: &[Vec<JsonValue>]) -> OxiResult<()>;
}

/// 执行只读查询并将结果分批流式写入 sink，不在内存累积全量结果。
pub async fn stream_query_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    max_rows: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("导出 SQL 不能为空".to_string()));
    }
    let limit = max_rows.clamp(1, MAX_EXPORT_ROWS);
    match conn_info.kind {
        ConnectionKind::Sqlite => stream_sqlite_export(conn_info.host.trim(), trimmed, limit, sink),
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            stream_mysql_export(conn_info, password, database, trimmed, limit, sink).await
        }
        ConnectionKind::Postgres => {
            stream_pg_export(conn_info, password, database, trimmed, limit, sink).await
        }
        ConnectionKind::Sqlserver => {
            stream_mssql_export(conn_info, password, database, trimmed, limit, sink).await
        }
        ConnectionKind::Clickhouse => {
            stream_clickhouse_export(conn_info, password, database, trimmed, limit, sink).await
        }
        ConnectionKind::Oracle => {
            stream_oracle_export(conn_info, password, trimmed, limit, sink).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持 Excel 导出"
        ))),
    }
}

fn stream_sqlite_export<S: ExportSink>(
    path: &str,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let conn = rusqlite::Connection::open(path)
        .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| OxiError::Execution(format!("SQL 语法或准备失败: {e}")))?;
    let col_count = stmt.column_count();
    if col_count == 0 {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let columns: Vec<String> = stmt.column_names().map(str::to_owned).collect();
    sink.on_columns(&columns)?;
    let mut cur = stmt
        .query([])
        .map_err(|e| OxiError::Execution(format!("SQL 查询执行失败: {e}")))?;
    let mut total = 0u64;
    let mut truncated = false;
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
    while let Some(row) = cur
        .next()
        .map_err(|e| OxiError::Execution(format!("读取结果行失败: {e}")))?
    {
        if total >= limit as u64 {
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
        total += 1;
        batch.push(vals);
        if batch.len() >= BATCH_SIZE {
            sink.on_rows(&batch)?;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

async fn stream_mysql_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    use mysql_async::consts::{ColumnFlags, ColumnType};
    use mysql_async::prelude::Queryable;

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
    sink.on_columns(&columns)?;
    let mut total = 0u64;
    let mut truncated = false;
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
    while let Some(row) = result
        .next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MySQL 结果集失败: {e}")))?
    {
        if total >= limit as u64 {
            truncated = true;
            break;
        }
        let mut vals = Vec::with_capacity(col_meta.len());
        for (i, (_, col_type, col_flags)) in col_meta.iter().enumerate() {
            let v: mysql_async::Value = row.get(i).unwrap_or(mysql_async::Value::NULL);
            vals.push(crate::mysql::mysql_val_to_json(v, *col_type, *col_flags));
        }
        total += 1;
        batch.push(vals);
        if batch.len() >= BATCH_SIZE {
            sink.on_rows(&batch)?;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    if truncated {
        // 达到上限后不得调用 drop_result()（它会排空服务端剩余全部结果包）；
        // 直接丢弃结果句柄并断开连接，避免百万行剩余数据被继续读取。
        drop(result);
        let _ = conn.disconnect().await;
    } else {
        let _ = result.drop_result().await;
        drop(conn);
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

async fn stream_pg_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    use futures_util::TryStreamExt;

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
    sink.on_columns(&columns)?;
    let col_types: Vec<tokio_postgres::types::Type> =
        stmt.columns().iter().map(|c| c.type_().clone()).collect();
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 0] = [];
    let stream = client
        .query_raw(&stmt, params)
        .await
        .map_err(|e| OxiError::Execution(format!("PostgreSQL 导出查询失败: {e}")))?;
    futures_util::pin_mut!(stream);
    let mut total = 0u64;
    let mut truncated = false;
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
    while let Some(row) = stream
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 PostgreSQL 结果行失败: {e}")))?
    {
        if total >= limit as u64 {
            truncated = true;
            break;
        }
        let vals: Vec<JsonValue> = col_types
            .iter()
            .enumerate()
            .map(|(i, ty)| crate::postgres::pg_cell_to_json(&row, i, ty))
            .collect();
        total += 1;
        batch.push(vals);
        if batch.len() >= BATCH_SIZE {
            sink.on_rows(&batch)?;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

async fn stream_mssql_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    use futures_util::TryStreamExt;

    let mut client = crate::sqlserver::open_client(conn_info, password, database).await?;
    let mut stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 导出查询失败: {e}")))?;
    let mut columns: Vec<String> = Vec::new();
    let mut columns_emitted = false;
    let mut total = 0u64;
    let mut truncated = false;
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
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
                if !columns_emitted {
                    if columns.is_empty() {
                        return Err(OxiError::Validation(
                            "导出 SQL 必须是返回结果集的只读查询".into(),
                        ));
                    }
                    sink.on_columns(&columns)?;
                    columns_emitted = true;
                }
                if total >= limit as u64 {
                    truncated = true;
                    break;
                }
                total += 1;
                batch.push(crate::sqlserver::row_to_json_vec(row));
                if batch.len() >= BATCH_SIZE {
                    sink.on_rows(&batch)?;
                    batch.clear();
                }
            }
        }
    }
    if columns.is_empty() {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    if !columns_emitted {
        sink.on_columns(&columns)?;
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

pub(crate) use crate::ch_export_stream::{ChStreamEvent, ClickHouseLineStream};

#[allow(clippy::too_many_arguments)]
fn apply_ch_event<S: ExportSink>(
    event: ChStreamEvent,
    sink: &mut S,
    columns_seen: &mut bool,
    limit: usize,
    total: &mut u64,
    batch: &mut Vec<Vec<JsonValue>>,
    truncated: &mut bool,
) -> OxiResult<bool> {
    match event {
        ChStreamEvent::Columns(cols) => {
            if cols.is_empty() {
                return Err(OxiError::Validation(
                    "导出 SQL 必须是返回结果集的只读查询".into(),
                ));
            }
            sink.on_columns(&cols)?;
            *columns_seen = true;
        }
        ChStreamEvent::Row(cells) => {
            if *total >= limit as u64 {
                *truncated = true;
                return Ok(false);
            }
            *total += 1;
            batch.push(cells);
            if batch.len() >= BATCH_SIZE {
                sink.on_rows(batch)?;
                batch.clear();
            }
        }
    }
    Ok(true)
}

async fn stream_clickhouse_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let (client, base_url) = crate::clickhouse::build_client_and_url(conn_info)?;
    let headers = crate::clickhouse::build_auth_headers(conn_info, password, database);
    let request_sql = format!("{sql} FORMAT JSONCompactEachRowWithNames");
    let url = format!("{base_url}/");
    let mut response = client
        .post(&url)
        .headers(headers)
        .body(request_sql)
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("ClickHouse 导出请求失败: {e}")))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(OxiError::Execution(format!(
            "ClickHouse 导出失败 (HTTP {}): {}",
            status.as_u16(),
            body.trim()
        )));
    }
    let mut parser = ClickHouseLineStream::new();
    let mut columns_seen = false;
    let mut total = 0u64;
    let mut truncated = false;
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 ClickHouse 响应分块失败: {e}")))?
    {
        for event in parser.feed(&chunk)? {
            if !apply_ch_event(
                event,
                sink,
                &mut columns_seen,
                limit,
                &mut total,
                &mut batch,
                &mut truncated,
            )? {
                break;
            }
        }
        if truncated {
            break;
        }
    }
    if !truncated {
        for event in parser.finish()? {
            if !apply_ch_event(
                event,
                sink,
                &mut columns_seen,
                limit,
                &mut total,
                &mut batch,
                &mut truncated,
            )? {
                break;
            }
        }
    }
    if !columns_seen {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

/// Oracle 导出分页大小：每页最多读取该行数，避免一次性把百万行读入内存。
const ORACLE_EXPORT_PAGE_SIZE: usize = 1000;
/// Oracle 分页包装追加的行号列别名（输出时剔除）。
const ORACLE_RN_ALIAS: &str = "OXHELM_EXPORT_RN_9F3A";

/// 构造 Oracle ROWNUM 分页查询（保留内层 SQL 顺序，仅取 `offset+1 ..= offset+fetch` 行）。
pub(crate) fn build_oracle_export_page_sql(sql: &str, offset: usize, fetch: usize) -> String {
    let upper = offset + fetch;
    format!(
        "SELECT * FROM (SELECT OXHELM_INNER.*, ROWNUM AS {ORACLE_RN_ALIAS} FROM ({sql}) OXHELM_INNER WHERE ROWNUM <= {upper}) WHERE {ORACLE_RN_ALIAS} > {offset}"
    )
}

async fn stream_oracle_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let conn = crate::oracle_driver::open_conn(conn_info, password).await?;
    let target = limit as u64 + 1; // 多读 1 行用于判断是否截断
    let mut offset = 0usize;
    let mut total = 0u64;
    let mut truncated = false;
    let mut columns_emitted = false;
    let mut out_indices: Vec<usize> = Vec::new();
    let mut batch: Vec<Vec<JsonValue>> = Vec::with_capacity(BATCH_SIZE);
    let mut query_res: OxiResult<()> = Ok(());
    while total < target {
        let remaining = (target - total) as usize;
        let fetch = remaining.min(ORACLE_EXPORT_PAGE_SIZE);
        let page_sql = build_oracle_export_page_sql(sql, offset, fetch);
        let res = match conn.query(&page_sql, &[]).await {
            Ok(res) => res,
            Err(e) => {
                query_res = Err(OxiError::Execution(format!("Oracle 导出查询失败: {e}")));
                break;
            }
        };
        if res.columns.is_empty() {
            query_res = Err(OxiError::Validation(
                "导出 SQL 必须是返回结果集的只读查询".into(),
            ));
            break;
        }
        if !columns_emitted {
            let rn_idx = res
                .columns
                .iter()
                .position(|c| c.name.eq_ignore_ascii_case(ORACLE_RN_ALIAS));
            let mut out_columns = Vec::new();
            for (idx, col) in res.columns.iter().enumerate() {
                if Some(idx) == rn_idx {
                    continue;
                }
                out_indices.push(idx);
                out_columns.push(col.name.clone());
            }
            if out_columns.is_empty() {
                query_res = Err(OxiError::Validation(
                    "导出 SQL 必须是返回结果集的只读查询".into(),
                ));
                break;
            }
            if let Err(e) = sink.on_columns(&out_columns) {
                query_res = Err(e);
                break;
            }
            columns_emitted = true;
        }
        let page_len = res.rows.len();
        if page_len == 0 {
            break;
        }
        let mut sink_err: Option<OxiError> = None;
        for row in &res.rows {
            if total >= limit as u64 {
                truncated = true;
                break;
            }
            let vals: Vec<JsonValue> = out_indices
                .iter()
                .map(|&idx| {
                    row.get(idx)
                        .map(crate::oracle_driver::oracle_value_to_json)
                        .unwrap_or(JsonValue::Null)
                })
                .collect();
            total += 1;
            batch.push(vals);
            if batch.len() >= BATCH_SIZE {
                if let Err(e) = sink.on_rows(&batch) {
                    sink_err = Some(e);
                    break;
                }
                batch.clear();
            }
        }
        if let Some(e) = sink_err {
            query_res = Err(e);
            break;
        }
        if truncated || page_len < fetch {
            break;
        }
        offset += page_len;
    }
    let _ = conn.close().await;
    query_res?;
    if !columns_emitted {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}
