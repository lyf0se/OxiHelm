//! Oracle 原生查询驱动（基于纯 Rust TNS 协议 `oracle-rs`，无需 Oracle Instant Client / OCI / ODPI-C）。
//!
//! 注意：`oracle-rs 0.1.x` 属早期纯 Rust TNS 实现，支持常规查询、DML、对象树与表结构元数据读取。

use std::time::Instant;

use oracle_rs::{Config, Connection, Value};
use oxihelm_types::{
    ConnectionSummary, DbDatabaseNode, DbObjectNode, DbQueryResult, DbSchemaTree, DbTableNode,
    DbTableStructure, DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

use crate::oracle_meta;

const MAX_PREVIEW_ROWS: usize = 2000;

pub(crate) async fn open_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<Connection> {
    let host = conn_info.host.trim();
    if host.is_empty() {
        return Err(OxiError::Validation("Oracle 主机地址不能为空".into()));
    }
    let port = if conn_info.port == 0 {
        1521
    } else {
        conn_info.port
    };
    let service = conn_info
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ORCL");
    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let pass = password.unwrap_or("");
    let mut cfg = Config::new(host, port, service, user, pass);
    // oracle-rs 仅支持系统证书库 TLS（不读取自定义 PEM / 客户端证书），UI 能力清单已同步禁用对应字段。
    if matches!(
        conn_info.ssl_mode,
        Some(oxihelm_types::DbSslMode::Required | oxihelm_types::DbSslMode::VerifyCa)
    ) {
        cfg = cfg
            .with_tls()
            .map_err(|e| OxiError::Execution(format!("初始化 Oracle TLS 配置失败: {e}")))?;
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        Connection::connect_with_config(cfg),
    )
    .await
    .map_err(|_| OxiError::Execution(format!("连接 Oracle {host}:{port} 超时（15 秒）")))?
    .map_err(|e| OxiError::Execution(format!("连接 Oracle 失败: {e}")))
}

pub(crate) fn oracle_value_to_json(v: &Value) -> JsonValue {
    match v {
        Value::Null => JsonValue::Null,
        Value::String(s) => JsonValue::String(s.clone()),
        Value::Integer(i) => JsonValue::Number((*i).into()),
        Value::Float(f) => serde_json::Number::from_f64(*f)
            .map_or_else(|| JsonValue::String(format!("{f}")), JsonValue::Number),
        Value::Boolean(b) => JsonValue::Bool(*b),
        Value::Json(j) => j.clone(),
        Value::Bytes(b) => JsonValue::String(bytes_to_hex(b)),
        other => JsonValue::String(format!("{other}")),
    }
}

/// 流式导出通道专用：原始字节列保留字节本身（展示层仍是十六进制文本），避免 HEX 文本被当普通字符串二次写入而失真。
pub(crate) fn oracle_value_to_export_cell(v: &Value) -> crate::query_export::ExportCell {
    match v {
        Value::Bytes(b) => crate::query_export::ExportCell::Bytes(b.clone()),
        other => crate::query_export::ExportCell::Json(oracle_value_to_json(other)),
    }
}

pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let conn = open_conn(conn_info, password).await?;
    let res = conn
        .query("SELECT 1 AS OK FROM DUAL", &[])
        .await
        .map_err(|e| OxiError::Execution(format!("Oracle 探测查询失败: {e}")))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let ok = !res.rows.is_empty();
    let _ = conn.close().await;
    Ok(DbTestResult {
        ok,
        server_version: "Oracle (TNS 纯 Rust)".to_string(),
        elapsed_ms,
        message: format!("连接成功，Oracle 原生 TNS 查询探测通过（耗时 {elapsed_ms} ms）"),
    })
}

pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    let clean_sql = normalize_oracle_sql(sql)?;
    // 用户 SQL 执行走独立新连接：不跨标签复用会话，避免 ALTER SESSION 等状态泄漏
    let conn = open_conn(conn_info, password).await?;
    run_query_on_conn(&conn, clean_sql).await
}

/// 执行支持取消令牌的 Oracle 查询：超时取消时尽力通过独立管理连接执行
/// `ALTER SYSTEM KILL SESSION '<sid>,<serial>' IMMEDIATE`（需要当前用户具备相应权限；
/// 无法从 `V$SESSION` 读取会话标识时退化为不注册取消钩子，由上层提示停止等待）。
pub async fn exec_abort(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
    query_id: Option<&str>,
) -> OxiResult<DbQueryResult> {
    let clean_sql = normalize_oracle_sql(sql)?;
    let conn = open_conn(conn_info, password).await?;
    let _cancel_guard = if query_id.is_some() {
        let target = match conn
            .query(
                "SELECT SID || ',' || SERIAL# FROM V$SESSION WHERE SID = SYS_CONTEXT('USERENV','SID')",
                &[],
            )
            .await
        {
            Ok(res) => res
                .rows
                .first()
                .and_then(|row| row.get(0))
                .and_then(|value| value.as_str())
                .and_then(sanitize_oracle_kill_target),
            Err(_) => None,
        };
        if let Some(target) = target {
            let info_clone = conn_info.clone();
            let pass_clone = password.map(str::to_owned);
            crate::query_cancel::QueryCancelGuard::register(
                query_id,
                Box::new(move || {
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        rt.spawn(async move {
                            if let Ok(admin) = open_conn(&info_clone, pass_clone.as_deref()).await {
                                let kill_sql = build_kill_session_sql(&target);
                                let _ = admin.execute(&kill_sql, &[]).await;
                            }
                        });
                    }
                }),
            )
        } else {
            crate::query_cancel::QueryCancelGuard::none()
        }
    } else {
        crate::query_cancel::QueryCancelGuard::none()
    };
    run_query_on_conn(&conn, clean_sql).await
}

fn normalize_oracle_sql(sql: &str) -> OxiResult<&str> {
    let clean_sql = sql.trim().trim_end_matches(';').trim();
    if clean_sql.is_empty() {
        return Err(OxiError::Validation("SQL 语句不能为空".into()));
    }
    Ok(clean_sql)
}

async fn run_query_on_conn(conn: &Connection, clean_sql: &str) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let first_kw = clean_sql
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    let is_read = matches!(first_kw.as_str(), "SELECT" | "WITH");
    if is_read {
        let res = conn
            .query(clean_sql, &[])
            .await
            .map_err(|e| OxiError::Execution(format!("Oracle 查询失败: {e}")))?;
        let columns: Vec<String> = res.columns.iter().map(|c| c.name.clone()).collect();
        let truncated = res.rows.len() > MAX_PREVIEW_ROWS;
        let rows: Vec<Vec<JsonValue>> = res
            .rows
            .into_iter()
            .take(MAX_PREVIEW_ROWS)
            .map(|row| {
                (0..columns.len())
                    .map(|i| {
                        row.get(i)
                            .map(oracle_value_to_json)
                            .unwrap_or(JsonValue::Null)
                    })
                    .collect()
            })
            .collect();
        let n = rows.len();
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbQueryResult {
            columns,
            rows,
            affected_rows: 0,
            elapsed_ms,
            truncated,
            message: format!("查询成功，返回 {n} 行（{elapsed_ms} ms）"),
        })
    } else {
        let res = conn
            .execute(clean_sql, &[])
            .await
            .map_err(|e| OxiError::Execution(format!("Oracle 执行失败: {e}")))?;
        let affected = res.rows_affected;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbQueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: affected,
            elapsed_ms,
            truncated: false,
            message: format!("执行成功，影响 {affected} 行"),
        })
    }
}

/// 校验并规范化 Oracle `SID,SERIAL#` 会话标识（仅允许数字与单个逗号，防注入）。
fn sanitize_oracle_kill_target(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (sid, serial) = trimmed.split_once(',')?;
    if sid.is_empty()
        || serial.is_empty()
        || !sid.chars().all(|c| c.is_ascii_digit())
        || !serial.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    Some(format!("{sid},{serial}"))
}

fn build_kill_session_sql(target: &str) -> String {
    format!("ALTER SYSTEM KILL SESSION '{target}' IMMEDIATE")
}

pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let (sql, params) = oracle_meta::build_list_tables_query(database)?;
    let conn = crate::managed_pools::oracle_metadata_connection(conn_info, password).await?;
    let res = conn
        .query(sql, &params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表列表失败: {e}")))?;
    let nodes = oracle_meta::parse_table_nodes(&res.rows);
    Ok(nodes)
}

pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let (sql, params) = oracle_meta::build_list_objects_query(database)?;
    let tables = list_database_tables(conn_info, password, database).await?;
    let mut objects = Vec::new();
    if let Ok(conn) = crate::managed_pools::oracle_metadata_connection(conn_info, password).await {
        if let Ok(res) = conn.query(sql, &params).await {
            for row in &res.rows {
                if let (Some(name), Some(kind)) = (
                    row.get(0).and_then(|v| v.as_str()),
                    row.get(1).and_then(|v| v.as_str()),
                ) {
                    objects.push(DbObjectNode {
                        name: name.to_string(),
                        object_type: kind.to_string(),
                        definition: None,
                        comment: None,
                        parent_table: None,
                    });
                }
            }
        }
    }
    Ok(DbDatabaseNode {
        name: database.trim().to_string(),
        tables,
        objects,
    })
}

pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let conn = crate::managed_pools::oracle_metadata_connection(conn_info, password).await?;
    let sql = "SELECT OWNER FROM ALL_TABLES WHERE OWNER NOT IN ('SYS','SYSTEM','OUTLN','DBSNMP','APPQOSSYS','DBSFWUSER','GSMADMIN_INTERNAL','LBACSYS','ORACLE_OCM','REMOTE_SCHEDULER_AGENT','SYS$UMF','SYSBACKUP','SYSDG','SYSKM','SYSRAC','XS$NULL') GROUP BY OWNER ORDER BY OWNER";
    let res = conn
        .query(sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle Schema 列表失败: {e}")))?;
    let owners: Vec<String> = res
        .rows
        .iter()
        .filter_map(|r| r.get(0).and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    drop(conn);
    let mut databases = Vec::with_capacity(owners.len());
    for owner in owners.into_iter().take(20) {
        let tables = list_database_tables(conn_info, password, &owner)
            .await
            .unwrap_or_default();
        databases.push(DbDatabaseNode {
            name: owner,
            tables,
            objects: Vec::new(),
        });
    }
    Ok(DbSchemaTree { databases })
}

pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    // 两个分支统一做标识符白名单校验并以绑定变量下发，杜绝 SQL 注入。
    let plan = oracle_meta::resolve_table_structure(database, table)?;
    let conn = crate::managed_pools::oracle_metadata_connection(conn_info, password).await?;
    let res = conn
        .query(plan.columns_sql, &plan.columns_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表结构失败: {e}")))?;
    let pk_res = conn
        .query(plan.pk_sql, &plan.pk_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 主键信息失败: {e}")))?;
    let pk_columns = oracle_meta::parse_pk_names(&pk_res.rows);
    let columns = oracle_meta::parse_columns(&res.rows, &pk_columns);
    Ok(DbTableStructure {
        database: plan.schema.unwrap_or_else(|| "USER".into()),
        table: table.trim().to_string(),
        columns,
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        ddl: None,
    })
}

fn bytes_to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_oracle_value_conversion_and_owner_sanitization() {
        assert_eq!(oracle_value_to_json(&Value::Null), JsonValue::Null);
        assert_eq!(
            oracle_value_to_json(&Value::Integer(42)),
            serde_json::json!(42)
        );
        assert_eq!(
            oracle_value_to_json(&Value::Boolean(true)),
            serde_json::json!(true)
        );
        assert_eq!(
            oracle_value_to_json(&Value::String("hi".into())),
            JsonValue::String("hi".into())
        );
        assert_eq!(oracle_meta::sanitize_owner("scott").unwrap(), "SCOTT");
        assert!(oracle_meta::sanitize_owner("scott'; DROP TABLE users--").is_err());
        assert!(oracle_meta::sanitize_owner("").is_err());
    }
    #[test]
    fn oracle_kill_session_target_is_sanitized_and_sql_built() {
        assert_eq!(
            sanitize_oracle_kill_target(" 123,456 "),
            Some("123,456".into())
        );
        assert_eq!(sanitize_oracle_kill_target("123"), None);
        assert_eq!(
            sanitize_oracle_kill_target("123,456'; DROP TABLE t--"),
            None
        );
        assert_eq!(sanitize_oracle_kill_target("12a,45"), None);
        assert_eq!(sanitize_oracle_kill_target(""), None);
        assert_eq!(
            build_kill_session_sql("123,456"),
            "ALTER SYSTEM KILL SESSION '123,456' IMMEDIATE"
        );
    }
}
