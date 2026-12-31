//! Oracle 原生查询驱动（基于纯 Rust TNS 协议 `oracle-rs`，无需 Oracle Instant Client / OCI / ODPI-C）。
//!
//! 注意：`oracle-rs 0.1.x` 属早期纯 Rust TNS 实现，支持常规查询、DML、对象树与表结构元数据读取。

use std::time::Instant;

use oracle_rs::{Config, Connection, Value};
use oxihelm_types::{
    ConnectionSummary, DbColumnMeta, DbDatabaseNode, DbObjectNode, DbQueryResult, DbSchemaTree,
    DbTableNode, DbTableStructure, DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

const MAX_PREVIEW_ROWS: usize = 2000;

async fn open_conn(conn_info: &ConnectionSummary, password: Option<&str>) -> OxiResult<Connection> {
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

fn oracle_value_to_json(v: &Value) -> JsonValue {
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
    let start = Instant::now();
    let clean_sql = sql.trim().trim_end_matches(';').trim();
    if clean_sql.is_empty() {
        return Err(OxiError::Validation("SQL 语句不能为空".into()));
    }
    let conn = open_conn(conn_info, password).await?;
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
        let _ = conn.close().await;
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
        let _ = conn.close().await;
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

fn to_table_nodes(rows: &[oracle_rs::Row], label_idx: usize) -> Vec<DbTableNode> {
    let mut out: Vec<DbTableNode> = Vec::new();
    for row in rows {
        let name = row
            .get(label_idx)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        out.push(DbTableNode {
            name,
            table_type: "TABLE".to_string(),
            row_estimate: None,
            comment: None,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let owner = sanitize_owner(database)?;
    let conn = open_conn(conn_info, password).await?;
    let sql = format!(
        "SELECT TABLE_NAME FROM ALL_TABLES WHERE OWNER = '{owner}' \
         UNION ALL SELECT VIEW_NAME AS TABLE_NAME FROM ALL_VIEWS WHERE OWNER = '{owner}' \
         ORDER BY TABLE_NAME"
    );
    let res = conn
        .query(&sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表列表失败: {e}")))?;
    let mut nodes = to_table_nodes(&res.rows, 0);
    let _ = conn.close().await;
    for n in &mut nodes {
        n.table_type = if n.name.is_empty() {
            "TABLE".into()
        } else {
            n.table_type.clone()
        };
    }
    Ok(nodes)
}

pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let tables = list_database_tables(conn_info, password, database).await?;
    let mut objects = Vec::new();
    let owner = sanitize_owner(database)?;
    if let Ok(conn) = open_conn(conn_info, password).await {
        let sql = format!(
            "SELECT OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS WHERE OWNER = '{owner}' \
             AND OBJECT_TYPE IN ('FUNCTION', 'PROCEDURE', 'TRIGGER', 'SEQUENCE') ORDER BY OBJECT_TYPE, OBJECT_NAME"
        );
        if let Ok(res) = conn.query(&sql, &[]).await {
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
        let _ = conn.close().await;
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
    let conn = open_conn(conn_info, password).await?;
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
    let _ = conn.close().await;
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
    let (schema_part, table_part) = match table.split_once('.') {
        Some((s, t)) if !s.trim().is_empty() => (sanitize_owner(s)?, t.trim().to_ascii_uppercase()),
        _ => (
            database.unwrap_or("").trim().to_ascii_uppercase(),
            sanitize_owner(table)?,
        ),
    };
    let sql = if schema_part.is_empty() {
        format!(
            "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT FROM USER_TAB_COLUMNS WHERE TABLE_NAME = '{table_part}' ORDER BY COLUMN_ID"
        )
    } else {
        format!(
            "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT FROM ALL_TAB_COLUMNS WHERE OWNER = '{schema_part}' AND TABLE_NAME = '{table_part}' ORDER BY COLUMN_ID"
        )
    };
    let conn = open_conn(conn_info, password).await?;
    let res = conn
        .query(&sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表结构失败: {e}")))?;
    let columns: Vec<DbColumnMeta> = res
        .rows
        .iter()
        .filter_map(|row| {
            let name = row.get(0)?.as_str()?.to_string();
            let data_type = row
                .get(1)
                .and_then(|v| v.as_str())
                .unwrap_or("VARCHAR2")
                .to_string();
            let nullable = row
                .get(2)
                .and_then(|v| v.as_str())
                .map(|s| s == "Y")
                .unwrap_or(true);
            let default_value = row
                .get(3)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            Some(DbColumnMeta {
                name,
                data_type,
                nullable,
                is_primary_key: false,
                default_value,
                extra: None,
                comment: None,
            })
        })
        .collect();
    let _ = conn.close().await;
    Ok(DbTableStructure {
        database: if schema_part.is_empty() {
            "USER".into()
        } else {
            schema_part
        },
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

fn sanitize_owner(raw: &str) -> OxiResult<String> {
    let up = raw.trim().to_ascii_uppercase();
    if up.is_empty()
        || !up
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '#'))
    {
        return Err(OxiError::Validation("非法的 Oracle Schema 标识符".into()));
    }
    Ok(up)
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
        assert_eq!(sanitize_owner("scott").unwrap(), "SCOTT");
        assert!(sanitize_owner("scott'; DROP TABLE users--").is_err());
        assert!(sanitize_owner("").is_err());
    }
}
