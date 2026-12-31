//! ClickHouse 轻量原生驱动（基于 HTTP JSONCompact 接口，零额外二进制体积增量）。
//!
//! 特性：
//! - 复用工作区 `reqwest` 客户端，支持 `http://` / `https://` 与 `DbSslMode`；
//! - 自动为只读查询追加 `FORMAT JSONCompact` 解析列元数据、行数据与大表执行统计（`rows_read` / `bytes_read`）；
//! - 支持 `query_id` 原生慢查询中断（`KILL QUERY WHERE query_id = '...'`）、`system.databases` / `system.tables`
//!   对象树、`system.columns` + `SHOW CREATE TABLE` 结构与 DDL 浏览，以及 `system.processes` 活跃会话监控。

use std::time::{Duration, Instant};

use oxihelm_types::{
    ConnectionSummary, DbActiveSession, DbBatchTxResult, DbColumnMeta, DbDatabaseNode, DbIndexMeta,
    DbQueryResult, DbSchemaTree, DbSessionListResult, DbSslMode, DbTableNode, DbTableStructure,
    DbTestResult, OxiError, OxiResult,
};
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::Value as JsonValue;

use crate::diagnostics::SLOW_QUERY_THRESHOLD_SECS;

/// 默认建连与查询超时时间。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次查询最大预览行数。
const MAX_PREVIEW_ROWS: usize = 2000;
/// 对象树自动展开表信息的非系统库数量上限。
const MAX_SCHEMA_DBS: usize = 10;

/// 构造 ClickHouse HTTP 基础 URL 与客户端。
fn build_client_and_url(conn_info: &ConnectionSummary) -> OxiResult<(reqwest::Client, String)> {
    let raw_host = conn_info.host.trim();
    if raw_host.is_empty() {
        return Err(OxiError::Validation(
            "ClickHouse 主机地址不能为空".to_string(),
        ));
    }

    let ssl_mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    let port = if conn_info.port == 0 {
        match ssl_mode {
            DbSslMode::Required | DbSslMode::VerifyCa => 8443,
            _ => 8123,
        }
    } else {
        conn_info.port
    };

    let (base_url, is_https) =
        if raw_host.starts_with("http://") || raw_host.starts_with("https://") {
            let trimmed = raw_host.trim_end_matches('/');
            let https = trimmed.starts_with("https://");
            (trimmed.to_string(), https)
        } else {
            let use_https = match ssl_mode {
                DbSslMode::Disabled => false,
                DbSslMode::Required | DbSslMode::VerifyCa => true,
                DbSslMode::Preferred => port == 8443 || port == 443,
            };
            let scheme = if use_https { "https" } else { "http" };
            (format!("{scheme}://{raw_host}:{port}"), use_https)
        };

    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(Duration::from_secs(120))
        .no_proxy();
    if is_https && matches!(ssl_mode, DbSslMode::Required | DbSslMode::Preferred) {
        builder = builder.danger_accept_invalid_certs(true);
    }

    let client = builder
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 ClickHouse HTTP 客户端失败: {e}")))?;

    Ok((client, base_url))
}

fn build_auth_headers(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    if let Ok(v) = HeaderValue::from_str(user) {
        headers.insert("X-ClickHouse-User", v);
    }
    if let Some(pwd) = password {
        if let Ok(v) = HeaderValue::from_str(pwd) {
            headers.insert("X-ClickHouse-Key", v);
        }
    }
    let db = database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(db_name) = db {
        if let Ok(v) = HeaderValue::from_str(db_name) {
            headers.insert("X-ClickHouse-Database", v);
        }
    }
    headers
}

/// 判断 SQL 语句是否返回结果集（适合自动附加 `FORMAT JSONCompact`）。
pub fn is_clickhouse_result_query(sql: &str) -> bool {
    let cleaned = strip_leading_sql_comments(sql).trim();
    let first = cleaned
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .to_uppercase();
    matches!(
        first.as_str(),
        "SELECT" | "WITH" | "SHOW" | "DESCRIBE" | "DESC" | "EXISTS" | "EXPLAIN" | "CHECK"
    )
}

/// 判断 SQL 是否已显式指定 `FORMAT <fmt>` 子句。
fn has_explicit_format_clause(sql: &str) -> bool {
    let upper = sql.to_uppercase();
    // 检查末尾区域是否存在独立的 FORMAT 关键字
    upper
        .split_whitespace()
        .rev()
        .take(3)
        .any(|tok| tok == "FORMAT")
}

fn strip_leading_sql_comments(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start();
        if let Some(rest) = sql.strip_prefix("--") {
            match rest.find('\n') {
                Some(nl) => sql = &rest[nl + 1..],
                None => return "",
            }
        } else if let Some(rest) = sql.strip_prefix("/*") {
            match rest.find("*/") {
                Some(end) => sql = &rest[end + 2..],
                None => return "",
            }
        } else {
            return sql;
        }
    }
}

fn escape_ch_string(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('\'', "\\'")
}

fn quote_ch_ident(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

/// 解析 ClickHouse `JSONCompact` 响应体为统一 `DbQueryResult`。
pub fn parse_json_compact_response(
    body: &str,
    elapsed_ms: u64,
    summary_header: Option<&str>,
) -> OxiResult<DbQueryResult> {
    let parsed: JsonValue = serde_json::from_str(body)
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

    let raw_data = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let truncated = raw_data.len() > MAX_PREVIEW_ROWS;
    let rows: Vec<Vec<JsonValue>> = raw_data
        .into_iter()
        .take(MAX_PREVIEW_ROWS)
        .map(|row| match row {
            JsonValue::Array(cells) => cells,
            other => vec![other],
        })
        .collect();

    let rows_read = parsed
        .get("statistics")
        .and_then(|s| s.get("rows_read"))
        .and_then(|v| v.as_u64())
        .or_else(|| {
            summary_header
                .and_then(|h| serde_json::from_str::<JsonValue>(h).ok())
                .and_then(|v| {
                    v.get("read_rows").and_then(|r| {
                        r.as_str()
                            .and_then(|s| s.parse::<u64>().ok())
                            .or_else(|| r.as_u64())
                    })
                })
        });
    let bytes_read = parsed
        .get("statistics")
        .and_then(|s| s.get("bytes_read"))
        .and_then(|v| v.as_u64());

    let stats_suffix = match (rows_read, bytes_read) {
        (Some(r), Some(b)) if r > 0 => format!("（扫描 {r} 行 / {}）", format_bytes_compact(b)),
        (Some(r), None) if r > 0 => format!("（扫描 {r} 行）"),
        _ => String::new(),
    };

    let message = if truncated {
        format!("返回超过 {MAX_PREVIEW_ROWS} 行，已截断预览前 {MAX_PREVIEW_ROWS} 行{stats_suffix}")
    } else {
        format!("查询成功，返回 {} 行{stats_suffix}", rows.len())
    };

    Ok(DbQueryResult {
        columns,
        rows,
        affected_rows: 0,
        elapsed_ms,
        truncated,
        message,
    })
}

fn format_bytes_compact(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.2} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

/// 测试 ClickHouse 连通性并返回服务端版本号。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let res = execute_query(conn_info, password, None, "SELECT version()").await?;
    let version = res
        .rows
        .first()
        .and_then(|r| r.first())
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: version.clone(),
        elapsed_ms,
        message: format!("连接成功，ClickHouse 版本 {version}"),
    })
}

/// 查询 ClickHouse 数据库列表及表/视图对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let db_res = execute_query(
        conn_info,
        password,
        None,
        "SELECT name FROM system.databases ORDER BY name",
    )
    .await?;

    let mut dbs: Vec<String> = db_res
        .rows
        .into_iter()
        .filter_map(|r| {
            r.into_iter()
                .next()
                .and_then(|v| v.as_str().map(str::to_string))
        })
        .collect();

    if dbs.is_empty() {
        dbs.push("default".to_string());
    }

    let mut databases = Vec::with_capacity(dbs.len());
    let mut expanded_count = 0usize;

    for db_name in dbs {
        let is_system = matches!(
            db_name.to_lowercase().as_str(),
            "system" | "information_schema"
        );
        let tables = if !is_system && expanded_count < MAX_SCHEMA_DBS {
            expanded_count += 1;
            list_database_tables(conn_info, password, &db_name)
                .await
                .unwrap_or_default()
        } else {
            vec![]
        };
        databases.push(DbDatabaseNode {
            name: db_name,
            tables,
            objects: vec![],
        });
    }

    Ok(DbSchemaTree { databases })
}

/// 按库懒加载指定 ClickHouse 数据库的表列表（暂无额外对象元数据）。
pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let tables = list_database_tables(conn_info, password, database).await?;
    Ok(DbDatabaseNode {
        name: database.trim().into(),
        tables,
        objects: vec![],
    })
}

/// 按库懒加载指定 ClickHouse 数据库的表与视图列表。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let db_clean = database.trim();
    if db_clean.is_empty() {
        return Err(OxiError::Validation("数据库名称不能为空".to_string()));
    }
    let sql = format!(
        "SELECT name, engine, total_rows, comment FROM system.tables \
         WHERE database = '{}' ORDER BY name",
        escape_ch_string(db_clean)
    );
    let res = execute_query(conn_info, password, Some(db_clean), &sql).await?;
    let mut tables = Vec::with_capacity(res.rows.len());

    for row in res.rows {
        let name = row
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        let engine = row.get(1).and_then(|v| v.as_str()).unwrap_or("");
        let table_type = if engine.to_uppercase().contains("VIEW") {
            "VIEW".to_string()
        } else {
            "TABLE".to_string()
        };
        let row_estimate = row.get(2).and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        });
        let comment = row
            .get(3)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if engine.is_empty() {
                    None
                } else {
                    Some(format!("Engine: {engine}"))
                }
            });
        tables.push(DbTableNode {
            name,
            table_type,
            row_estimate,
            comment,
        });
    }

    Ok(tables)
}

/// 读取 ClickHouse 指定表的字段结构、主键/跳数索引与建表 DDL。
pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let db_name = database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("default");

    let cols_sql = format!(
        "SELECT name, type, default_kind, default_expression, comment, is_in_primary_key, is_in_sorting_key \
         FROM system.columns WHERE database = '{}' AND table = '{}' ORDER BY position",
        escape_ch_string(db_name),
        escape_ch_string(table)
    );
    let cols_res = execute_query(conn_info, password, Some(db_name), &cols_sql).await?;

    let mut columns = Vec::with_capacity(cols_res.rows.len());
    let mut pk_cols = Vec::new();
    let mut sort_cols = Vec::new();

    for row in cols_res.rows {
        let name = row
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let data_type = row
            .get(1)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let default_kind = row
            .get(2)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let default_expr = row
            .get(3)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let comment = row
            .get(4)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let is_pk = row
            .get(5)
            .and_then(|v| v.as_u64().or_else(|| v.as_bool().map(u64::from)))
            .unwrap_or(0)
            != 0;
        let is_sort = row
            .get(6)
            .and_then(|v| v.as_u64().or_else(|| v.as_bool().map(u64::from)))
            .unwrap_or(0)
            != 0;

        if is_pk {
            pk_cols.push(name.clone());
        }
        if is_sort {
            sort_cols.push(name.clone());
        }

        let nullable = data_type.starts_with("Nullable(");
        let extra = if !default_kind.is_empty() {
            Some(default_kind.to_string())
        } else if is_sort {
            Some("SORTING KEY".to_string())
        } else {
            None
        };

        columns.push(DbColumnMeta {
            name,
            data_type,
            nullable,
            is_primary_key: is_pk,
            default_value: default_expr,
            extra,
            comment,
        });
    }

    let mut indexes = Vec::new();
    if !pk_cols.is_empty() {
        indexes.push(DbIndexMeta {
            name: "PRIMARY KEY".to_string(),
            columns: pk_cols,
            is_unique: false,
            is_primary: true,
            index_type: Some("MergeTree".to_string()),
        });
    }
    if !sort_cols.is_empty() {
        indexes.push(DbIndexMeta {
            name: "ORDER BY (Sorting Key)".to_string(),
            columns: sort_cols,
            is_unique: false,
            is_primary: false,
            index_type: Some("SORTING".to_string()),
        });
    }

    // 读取数据跳数索引（部分旧版 ClickHouse 可能不含该表，静默降级）
    let idx_sql = format!(
        "SELECT name, expr, type FROM system.data_skipping_indices \
         WHERE database = '{}' AND table = '{}'",
        escape_ch_string(db_name),
        escape_ch_string(table)
    );
    if let Ok(idx_res) = execute_query(conn_info, password, Some(db_name), &idx_sql).await {
        for row in idx_res.rows {
            let name = row
                .first()
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let expr = row
                .get(1)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let idx_type = row.get(2).and_then(|v| v.as_str()).map(str::to_string);
            if !name.is_empty() {
                indexes.push(DbIndexMeta {
                    name,
                    columns: vec![expr],
                    is_unique: false,
                    is_primary: false,
                    index_type: idx_type,
                });
            }
        }
    }

    let ddl_sql = format!(
        "SHOW CREATE TABLE {}.{}",
        quote_ch_ident(db_name),
        quote_ch_ident(table)
    );
    let ddl = execute_query(conn_info, password, Some(db_name), &ddl_sql)
        .await
        .ok()
        .and_then(|res| {
            res.rows
                .first()
                .and_then(|r| r.first())
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });

    Ok(DbTableStructure {
        database: db_name.to_string(),
        table: table.to_string(),
        columns,
        indexes,
        foreign_keys: vec![],
        ddl,
    })
}

/// 执行 ClickHouse SQL 查询或变更语句。
pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    execute_query_cancellable(conn_info, password, database, sql, None).await
}

/// 执行支持取消令牌的 ClickHouse SQL 语句（自动区分只读 JSONCompact 查询与写操作）。
pub async fn execute_query_cancellable(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
    query_id: Option<&str>,
) -> OxiResult<DbQueryResult> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("SQL 语句不能为空".to_string()));
    }

    let start = Instant::now();
    let (client, base_url) = build_client_and_url(conn_info)?;
    let headers = build_auth_headers(conn_info, password, database);

    let is_result_query = is_clickhouse_result_query(trimmed);
    let request_sql = if is_result_query && !has_explicit_format_clause(trimmed) {
        format!("{trimmed} FORMAT JSONCompact")
    } else {
        trimmed.to_string()
    };

    let ch_query_id = query_id
        .map(|q| {
            format!(
                "oxihelm_{}",
                q.replace(
                    |c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-',
                    "_"
                )
            )
        })
        .unwrap_or_else(|| format!("oxihelm_{}", uuid::Uuid::new_v4().simple()));

    let _cancel_guard = if query_id.is_some() {
        let cancel_client = client.clone();
        let cancel_url = format!("{base_url}/");
        let cancel_headers = headers.clone();
        let qid_clone = ch_query_id.clone();
        crate::query_cancel::QueryCancelGuard::register(
            query_id,
            Box::new(move || {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        let kill_sql = format!(
                            "KILL QUERY WHERE query_id = '{}' SYNC",
                            escape_ch_string(&qid_clone)
                        );
                        let _ = cancel_client
                            .post(&cancel_url)
                            .headers(cancel_headers)
                            .body(kill_sql)
                            .send()
                            .await;
                    });
                }
            }),
        )
    } else {
        crate::query_cancel::QueryCancelGuard::none()
    };

    let url = format!("{base_url}/?query_id={ch_query_id}&send_progress_in_http_headers=0");
    let resp = client
        .post(&url)
        .headers(headers)
        .body(request_sql)
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("ClickHouse HTTP 请求失败: {e}")))?;

    let status = resp.status();
    let summary_header = resp
        .headers()
        .get("x-clickhouse-summary")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp
        .text()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 ClickHouse 响应体失败: {e}")))?;

    if !status.is_success() {
        let err_preview = body.trim();
        return Err(OxiError::Execution(format!(
            "ClickHouse 执行失败 (HTTP {}): {}",
            status.as_u16(),
            if err_preview.is_empty() {
                status.canonical_reason().unwrap_or("Unknown error")
            } else {
                err_preview
            }
        )));
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    if is_result_query && body.trim_start().starts_with('{') {
        return parse_json_compact_response(&body, elapsed_ms, summary_header.as_deref());
    }

    // 写操作或纯文本响应
    let written_rows = summary_header
        .as_deref()
        .and_then(|h| serde_json::from_str::<JsonValue>(h).ok())
        .and_then(|v| {
            v.get("written_rows").and_then(|r| {
                r.as_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .or_else(|| r.as_u64())
            })
        })
        .unwrap_or(0);

    if !body.trim().is_empty() && is_result_query {
        let lines: Vec<Vec<JsonValue>> = body
            .lines()
            .take(MAX_PREVIEW_ROWS)
            .map(|l| vec![JsonValue::String(l.to_string())])
            .collect();
        return Ok(DbQueryResult {
            columns: vec!["output".to_string()],
            rows: lines,
            affected_rows: 0,
            elapsed_ms,
            truncated: false,
            message: "执行成功".to_string(),
        });
    }

    Ok(DbQueryResult {
        columns: vec![],
        rows: vec![],
        affected_rows: written_rows,
        elapsed_ms,
        truncated: false,
        message: if written_rows > 0 {
            format!("执行成功，写入 {written_rows} 行")
        } else {
            "执行成功".to_string()
        },
    })
}

/// 顺序批量执行多条 ClickHouse 写语句（ClickHouse HTTP 协议无传统跨语句回滚事务，遇错即停）。
pub async fn execute_batch_tx(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    let start = Instant::now();
    let mut executed = 0usize;
    let mut total_affected = 0u64;

    for (idx, stmt) in statements.iter().enumerate() {
        let trimmed = stmt.trim();
        if trimmed.is_empty() {
            continue;
        }
        let res = execute_query(conn_info, password, database, trimmed)
            .await
            .map_err(|e| {
                OxiError::Execution(format!(
                    "ClickHouse 第 {} 条语句执行失败（已完成 {executed} 条）: {e}",
                    idx + 1
                ))
            })?;
        executed += 1;
        total_affected = total_affected.saturating_add(res.affected_rows);
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbBatchTxResult {
        executed_count: executed,
        total_affected_rows: total_affected,
        elapsed_ms,
        message: format!(
            "ClickHouse 批量执行完成：{executed} 条语句，累计写入 {total_affected} 行"
        ),
    })
}

/// 查询 ClickHouse `system.processes` 活跃查询列表。
pub async fn list_active_sessions(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
) -> OxiResult<DbSessionListResult> {
    let start = Instant::now();
    let sql = "SELECT query_id, user, address, current_database, elapsed, query \
               FROM system.processes ORDER BY elapsed DESC LIMIT 200";
    let res = execute_query(conn_info, password, database, sql).await?;
    let mut sessions = Vec::with_capacity(res.rows.len());

    for row in res.rows {
        let get_str = |idx: usize| -> String {
            match row.get(idx) {
                Some(JsonValue::String(s)) => s.clone(),
                Some(JsonValue::Null) | None => String::new(),
                Some(other) => other.to_string(),
            }
        };
        let session_id = get_str(0);
        let user = get_str(1);
        let host = get_str(2);
        let db_raw = get_str(3);
        let db = if db_raw.is_empty() {
            None
        } else {
            Some(db_raw)
        };
        let duration_secs = row
            .get(4)
            .and_then(|v| {
                v.as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
            })
            .map(|f| f.max(0.0).round() as u64)
            .unwrap_or(0);
        let query = get_str(5);
        let is_current = query.contains("FROM system.processes");
        let is_slow = !is_current && duration_secs >= SLOW_QUERY_THRESHOLD_SECS;

        sessions.push(DbActiveSession {
            session_id,
            user,
            host,
            database: db,
            command: "Query".to_string(),
            state: "active".to_string(),
            duration_secs,
            query: if query.is_empty() { None } else { Some(query) },
            is_current,
            is_slow,
        });
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let count = sessions.len();
    Ok(DbSessionListResult {
        engine: "clickhouse".to_string(),
        sessions,
        elapsed_ms,
        message: format!("已获取 {count} 个 ClickHouse 活跃查询"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn test_clickhouse_query_detection_and_json_compact_parse() {
        assert!(is_clickhouse_result_query("SELECT count() FROM events"));
        assert!(is_clickhouse_result_query(
            "/* note */ WITH cte AS (SELECT 1) SELECT * FROM cte"
        ));
        assert!(!is_clickhouse_result_query(
            "INSERT INTO events VALUES (1, 'a')"
        ));
        assert!(!is_clickhouse_result_query(
            "CREATE TABLE t (id UInt64) ENGINE = Memory"
        ));

        let body = r#"{
          "meta": [{"name": "id", "type": "UInt64"}, {"name": "title", "type": "String"}],
          "data": [[1, "click"], [2, "house"]],
          "rows": 2,
          "statistics": {"elapsed": 0.004, "rows_read": 150000, "bytes_read": 2097152}
        }"#;
        let res = parse_json_compact_response(body, 6, None).unwrap();
        assert_eq!(res.columns, vec!["id", "title"]);
        assert_eq!(res.rows.len(), 2);
        assert!(res.message.contains("150000 行"));
        assert!(res.message.contains("2.00 MB"));
    }

    #[tokio::test]
    async fn test_clickhouse_list_active_sessions_exposes_query_id() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await.unwrap_or(0);
            let payload = r#"{
              "meta": [
                {"name": "query_id", "type": "String"},
                {"name": "user", "type": "String"},
                {"name": "address", "type": "String"},
                {"name": "current_database", "type": "String"},
                {"name": "elapsed", "type": "Float64"},
                {"name": "query", "type": "String"}
              ],
              "data": [["oxihelm_9f8e7d6c", "default", "127.0.0.1:54321", "analytics", 12.4, "SELECT sleep(30)"]],
              "rows": 1
            }"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });

        let conn = ConnectionSummary {
            id: "ch-sessions-test".to_string(),
            name: "local_ch".to_string(),
            kind: ConnectionKind::Clickhouse,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: Some("default".to_string()),
            database: Some("analytics".to_string()),
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(DbSslMode::Disabled),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };

        let res = list_active_sessions(&conn, None, None).await.unwrap();
        assert_eq!(res.engine, "clickhouse");
        assert_eq!(res.sessions.len(), 1);
        assert_eq!(res.sessions[0].session_id, "oxihelm_9f8e7d6c");
        assert_eq!(res.sessions[0].query.as_deref(), Some("SELECT sleep(30)"));
        assert!(res.sessions[0].is_slow);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn test_clickhouse_mock_http_e2e() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let payload = if req_text.contains("SELECT version()") {
                    r#"{"meta":[{"name":"version()","type":"String"}],"data":[["24.8.3.1"]],"rows":1}"#
                } else if req_text.contains("system.databases") {
                    r#"{"meta":[{"name":"name","type":"String"}],"data":[["analytics"],["system"]],"rows":2}"#
                } else {
                    r#"{"meta":[{"name":"name","type":"String"},{"name":"engine","type":"String"},{"name":"total_rows","type":"UInt64"},{"name":"comment","type":"String"}],"data":[["events","MergeTree",12345,"埋点明细"]],"rows":1}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let conn = ConnectionSummary {
            id: "ch-test".to_string(),
            name: "local_ch".to_string(),
            kind: ConnectionKind::Clickhouse,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: Some("default".to_string()),
            database: Some("analytics".to_string()),
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(DbSslMode::Disabled),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };

        let ping = test_connection(&conn, None).await.unwrap();
        assert!(ping.ok);
        assert_eq!(ping.server_version, "24.8.3.1");

        let tree = fetch_schema_tree(&conn, None).await.unwrap();
        assert_eq!(tree.databases.len(), 2);
        assert_eq!(tree.databases[0].name, "analytics");
        assert_eq!(tree.databases[0].tables.len(), 1);
        assert_eq!(tree.databases[0].tables[0].name, "events");
        assert_eq!(tree.databases[0].tables[0].row_estimate, Some(12345));

        server.abort();
    }
}
