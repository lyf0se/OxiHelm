//! Oracle 原生查询驱动（基于纯 Rust TNS 协议 `oracle-rs`，无需 Oracle Instant Client / OCI / ODPI-C）。
//!
//! 注意：`oracle-rs 0.1.x` 属早期纯 Rust TNS 实现，支持常规查询、DML、对象树与表结构元数据读取。

use std::time::Instant;

use oracle_rs::{Config, Connection, Value};
use oxihelm_types::{
    ConnectionSummary, DbBatchTxResult, DbDatabaseNode, DbExplainResult, DbQueryResult,
    DbResultSetItem, DbSchemaTree, DbSessionListResult, DbTableNode, DbTableStructure,
    DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

use crate::oracle_diagnostics;
use crate::oracle_meta;
use crate::oracle_objects;
use crate::oracle_structure;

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
    if let Some(tls) = crate::oracle_tls::build_oracle_tls_config(conn_info)? {
        cfg = cfg.tls_config(tls);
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
    // 跳过前导注释与空白后判定首关键字，避免 `-- comment\nSELECT ...` 被误走 conn.execute 丢失结果集
    let first_kw = oracle_diagnostics::first_sql_keyword(clean_sql);
    let is_read = matches!(first_kw.as_str(), "SELECT" | "WITH" | "(");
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
    let tables = list_database_tables(conn_info, password, database).await?;
    let (sql, params) = oracle_meta::build_list_objects_query(database)?;
    let (src_sql, src_params) = oracle_objects::build_list_source_query(database)?;
    let (trg_sql, trg_params) = oracle_objects::build_list_trigger_tables_query(database)?;
    let (seq_sql, seq_params) = oracle_objects::build_list_sequences_query(database)?;
    let conn = crate::managed_pools::oracle_metadata_connection(conn_info, password).await?;
    let obj_res = conn
        .query(sql, &params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 对象列表失败: {e}")))?;
    let src_res = conn
        .query(src_sql, &src_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 对象源码失败: {e}")))?;
    let trg_res = conn
        .query(trg_sql, &trg_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 触发器所属表失败: {e}")))?;
    let seq_res = conn
        .query(seq_sql, &seq_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 序列元数据失败: {e}")))?;
    let source_defs = oracle_objects::parse_source_definitions(&src_res.rows);
    let trigger_parents = oracle_objects::parse_trigger_parent_tables(&trg_res.rows);
    let sequence_defs = oracle_objects::parse_sequence_definitions(&seq_res.rows);
    let objects = oracle_objects::parse_object_nodes(
        &obj_res.rows,
        &source_defs,
        &trigger_parents,
        &sequence_defs,
    );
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
    // 所有入参先经标识符白名单校验再以绑定变量下发，杜绝 SQL 注入。
    let plan = oracle_structure::resolve_queries(database, table)?;
    let conn = crate::managed_pools::oracle_metadata_connection(conn_info, password).await?;
    let res = conn
        .query(plan.columns_sql, &plan.columns_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表结构失败: {e}")))?;
    let pk_res = conn
        .query(plan.pk_sql, &plan.pk_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 主键信息失败: {e}")))?;
    let idx_res = conn
        .query(plan.indexes_sql, &plan.indexes_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 索引信息失败: {e}")))?;
    let pk_idx_res = conn
        .query(plan.pk_index_sql, &plan.pk_index_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 主键索引失败: {e}")))?;
    let fk_res = conn
        .query(plan.fk_sql, &plan.fk_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 外键信息失败: {e}")))?;
    let pk_columns = oracle_meta::parse_pk_names(&pk_res.rows);
    let column_defs = oracle_structure::parse_column_defs(&res.rows, &pk_columns);
    let columns = oracle_structure::column_defs_to_meta(&column_defs);
    let pk_index_names = oracle_structure::parse_pk_index_names(&pk_idx_res.rows);
    let indexes = oracle_structure::parse_indexes(&idx_res.rows, &pk_index_names);
    let foreign_key_defs = oracle_structure::parse_foreign_key_defs(&fk_res.rows);
    let foreign_keys = oracle_structure::foreign_key_metas(&foreign_key_defs);
    let ddl = oracle_structure::build_create_table_ddl(
        plan.schema.as_deref(),
        &plan.table,
        &column_defs,
        &indexes,
        &foreign_key_defs,
    );
    Ok(DbTableStructure {
        database: plan.schema.unwrap_or_else(|| "USER".into()),
        table: table.trim().to_string(),
        columns,
        indexes,
        foreign_keys,
        ddl: Some(ddl),
    })
}

/// 执行只读 SQL 的 Oracle 执行计划（`EXPLAIN PLAN` + `PLAN_TABLE` 结构化读取，不实际执行查询）。
pub async fn explain_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    _database: Option<&str>,
    target_sql: &str,
) -> OxiResult<DbExplainResult> {
    let start = Instant::now();
    let conn = open_conn(conn_info, password).await?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let statement_id = oracle_diagnostics::explain_statement_id(std::process::id(), nanos);
    let explain_sql = format!("EXPLAIN PLAN SET STATEMENT_ID = '{statement_id}' FOR {target_sql}");
    conn.execute(&explain_sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("Oracle EXPLAIN PLAN 执行失败: {e}")))?;
    let plan_res = conn
        .query(
            oracle_diagnostics::EXPLAIN_PLAN_SQL,
            &[Value::String(statement_id.clone())],
        )
        .await
        .map_err(|e| {
            OxiError::Execution(format!(
                "读取 Oracle PLAN_TABLE 失败（请确认 PLAN_TABLE 可用）: {e}"
            ))
        })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let executed = format!(
        "{explain_sql}; SELECT ... FROM PLAN_TABLE WHERE STATEMENT_ID = '{}'",
        statement_id
    );
    oracle_diagnostics::parse_explain_plan(&plan_res.rows, &executed, elapsed_ms)
}

/// 读取 Oracle 活跃用户会话（`V$SESSION` LEFT JOIN `V$SQL`）。
pub async fn list_active_sessions(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSessionListResult> {
    let start = Instant::now();
    let conn = open_conn(conn_info, password).await?;
    let res = conn
        .query(oracle_diagnostics::LIST_SESSIONS_SQL, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 活跃会话失败: {e}")))?;
    let sessions = oracle_diagnostics::parse_sessions(&res.rows);
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let count = sessions.len();
    Ok(DbSessionListResult {
        engine: "oracle".to_string(),
        sessions,
        elapsed_ms,
        message: format!("已获取 {count} 个 Oracle 用户会话"),
    })
}

/// 在单条 Oracle 连接上顺序执行多条 DML 语句并原子提交；任一条失败立即 `ROLLBACK`。
///
/// 同时服务数据导入、跨库传输写入与 `db_execute_batch_tx` 三类批量事务入口。
pub async fn execute_batch_tx(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    let _ = database;
    let start = Instant::now();
    let conn = open_conn(conn_info, password).await?;
    let mut executed = 0usize;
    let mut total_affected = 0u64;
    for (idx, stmt) in statements.iter().enumerate() {
        let trimmed = stmt.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clean = match normalize_oracle_sql(trimmed) {
            Ok(clean) => clean,
            Err(e) => {
                let _ = conn.execute("ROLLBACK", &[]).await;
                let _ = conn.close().await;
                return Err(e);
            }
        };
        match conn.execute(clean, &[]).await {
            Ok(res) => {
                executed += 1;
                total_affected = total_affected.saturating_add(res.rows_affected);
            }
            Err(e) => {
                let _ = conn.execute("ROLLBACK", &[]).await;
                let _ = conn.close().await;
                return Err(OxiError::Execution(format!(
                    "Oracle 批量事务在第 {} 条语句失败并已回滚: {e}",
                    idx + 1
                )));
            }
        }
    }
    if let Err(e) = conn.execute("COMMIT", &[]).await {
        let _ = conn.execute("ROLLBACK", &[]).await;
        let _ = conn.close().await;
        return Err(OxiError::Execution(format!("Oracle 提交事务失败: {e}")));
    }
    let _ = conn.close().await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbBatchTxResult {
        executed_count: executed,
        total_affected_rows: total_affected,
        elapsed_ms,
        message: format!("事务提交成功：共执行 {executed} 条语句，累计影响 {total_affected} 行"),
    })
}

/// Oracle 原生多结果集：同一连接内按分号词法切分后顺序执行（不支持分开提交的 PL/SQL 块）。
pub(crate) async fn execute_multi(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    let conn = open_conn(conn_info, password).await?;
    let statements = crate::sql_split::split_sql_statements(sql);
    let mut sets = Vec::new();
    for stmt in statements {
        let clean = normalize_oracle_sql(&stmt)?;
        sets.push(run_set_on_conn(&conn, clean).await?);
    }
    if sets.is_empty() {
        sets.push(empty_result_set());
    }
    Ok(sets)
}

/// 在已开启的手动事务连接内执行一条或多条 SQL，返回全部结果集。
pub(crate) async fn exec_in_tx_conn(
    conn: &Connection,
    sql: &str,
) -> OxiResult<Vec<DbResultSetItem>> {
    let statements = crate::sql_split::split_sql_statements(sql);
    if statements.is_empty() {
        return Err(OxiError::Validation("SQL 不能为空".to_string()));
    }
    let mut sets = Vec::new();
    for stmt in statements {
        let clean = normalize_oracle_sql(&stmt)?;
        sets.push(run_set_on_conn(conn, clean).await?);
    }
    Ok(sets)
}

fn empty_result_set() -> DbResultSetItem {
    DbResultSetItem {
        columns: Vec::new(),
        rows: Vec::new(),
        affected_rows: 0,
    }
}

async fn run_set_on_conn(conn: &Connection, clean_sql: &str) -> OxiResult<DbResultSetItem> {
    let res = run_query_on_conn(conn, clean_sql).await?;
    Ok(DbResultSetItem {
        columns: res.columns,
        rows: res.rows,
        affected_rows: res.affected_rows,
    })
}

fn bytes_to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
#[path = "tests/oracle_driver_tests.rs"]
mod tests;
