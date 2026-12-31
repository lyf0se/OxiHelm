//! Microsoft SQL Server 异步原生驱动（基于纯 Rust `tiberius` TDS 协议 + `native-tls`）。
//!
//! 特性：
//! - 支持 `DbSslMode`（`Disabled` / `Preferred` / `Required` / `VerifyCa`）与 SSH 隧道透明转发；
//! - 支持 `sys.databases` / `INFORMATION_SCHEMA.TABLES` 库表树、`INFORMATION_SCHEMA.COLUMNS` + `sys.indexes` + `sys.foreign_keys` 三区表结构；
//! - 完整解码 TDS `Bit`/`Int`/`Float`/`Numeric`/`Decimal`/`Guid`/`Binary`/`DateTime`/`DateTime2`/`DateTimeOffset` 等列类型；
//! - 支持 `BEGIN TRANSACTION ... COMMIT / ROLLBACK` 原子批量事务执行与 `sys.dm_exec_sessions` 活跃会话监控。

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use oxihelm_types::{
    ConnectionSummary, DbActiveSession, DbBatchTxResult, DbColumnMeta, DbDatabaseNode,
    DbForeignKeyMeta, DbIndexMeta, DbQueryResult, DbSchemaTree, DbSessionListResult, DbSslMode,
    DbTableNode, DbTableStructure, DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;
use tiberius::{AuthMethod, Client, ColumnData, Config, EncryptionLevel, Row};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use crate::diagnostics::SLOW_QUERY_THRESHOLD_SECS;
use crate::sqlserver_result::{
    plan_mssql_batch, MssqlBatchPlan, MssqlResultCollector, MAX_PREVIEW_ROWS,
};
pub(crate) type MssqlClient = Client<Compat<TcpStream>>;
/// 默认建连超时时间。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 对象树自动展开表信息的非系统库数量上限。
const MAX_SCHEMA_DBS: usize = 8;
/// JavaScript 安全整数上限。
const MAX_JS_SAFE_INT: i64 = 9_007_199_254_740_991;

/// 构造 `tiberius::Config`（支持自定义数据库覆盖与 TLS 模式）。
pub fn build_tds_config(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<Config> {
    let host = conn_info.host.trim();
    if host.is_empty() {
        return Err(OxiError::Validation(
            "SQL Server 主机地址不能为空".to_string(),
        ));
    }

    let mut config = Config::new();
    config.host(host);
    config.port(if conn_info.port == 0 {
        1433
    } else {
        conn_info.port
    });

    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("sa");
    config.authentication(AuthMethod::sql_server(user, password.unwrap_or("")));

    let effective_db = db_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(db) = effective_db {
        config.database(db);
    }

    let ssl_mode = conn_info.ssl_mode.unwrap_or(DbSslMode::Preferred);
    match ssl_mode {
        DbSslMode::Disabled => {
            config.encryption(EncryptionLevel::NotSupported);
        }
        DbSslMode::Preferred => {
            config.encryption(EncryptionLevel::On);
            config.trust_cert();
        }
        DbSslMode::Required => {
            config.encryption(EncryptionLevel::Required);
            config.trust_cert();
        }
        DbSslMode::VerifyCa => {
            config.encryption(EncryptionLevel::Required);
        }
    }

    Ok(config)
}

/// 建立单个异步 TDS 连接（支持 TLS 优先降级）。
pub(crate) async fn open_client(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_override: Option<&str>,
) -> OxiResult<MssqlClient> {
    let config = build_tds_config(conn_info, password, db_override)?;
    let addr = config.get_addr();
    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addr))
        .await
        .map_err(|_| OxiError::Execution(format!("连接 SQL Server ({addr}) 超时（10 秒）")))?
        .map_err(|e| OxiError::Execution(format!("连接 SQL Server ({addr}) 失败: {e}")))?;
    let _ = tcp.set_nodelay(true);

    tokio::time::timeout(CONNECT_TIMEOUT, Client::connect(config, tcp.compat_write()))
        .await
        .map_err(|_| OxiError::Execution("SQL Server TDS 握手超时（10 秒）".to_string()))?
        .map_err(|e| OxiError::Execution(format!("SQL Server 认证或握手失败: {e}")))
}

/// 将 SQL Server `schema.table` 拆分为 `(schema, table)`，默认 schema 为 `dbo`。
pub fn split_mssql_schema_table(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim();
    if let Some((schema, tbl)) = trimmed.split_once('.') {
        let s = schema
            .trim()
            .trim_matches(|c| c == '[' || c == ']' || c == '"');
        let t = tbl
            .trim()
            .trim_matches(|c| c == '[' || c == ']' || c == '"');
        if !s.is_empty() && !t.is_empty() {
            return (s, t);
        }
    }
    (
        "dbo",
        trimmed.trim_matches(|c| c == '[' || c == ']' || c == '"'),
    )
}

fn quote_mssql_ident(ident: &str) -> String {
    format!("[{}]", ident.replace(']', "]]"))
}

fn escape_mssql_str(raw: &str) -> String {
    raw.replace('\'', "''")
}

/// 将 `tiberius` 单列值无损转换为前端可安全渲染的 `serde_json::Value`。
pub(crate) fn tds_column_to_json(data: &ColumnData<'_>) -> JsonValue {
    match data {
        ColumnData::U8(Some(v)) => JsonValue::from(*v),
        ColumnData::I16(Some(v)) => JsonValue::from(*v),
        ColumnData::I32(Some(v)) => JsonValue::from(*v),
        ColumnData::I64(Some(v)) => {
            if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(v) {
                JsonValue::from(*v)
            } else {
                JsonValue::String(v.to_string())
            }
        }
        ColumnData::F32(Some(v)) => serde_json::Number::from_f64(f64::from(*v))
            .map(JsonValue::Number)
            .unwrap_or_else(|| JsonValue::String(v.to_string())),
        ColumnData::F64(Some(v)) => serde_json::Number::from_f64(*v)
            .map(JsonValue::Number)
            .unwrap_or_else(|| JsonValue::String(v.to_string())),
        ColumnData::Bit(Some(v)) => JsonValue::Bool(*v),
        ColumnData::String(Some(s)) => JsonValue::String(s.to_string()),
        ColumnData::Guid(Some(u)) => JsonValue::String(u.to_string()),
        ColumnData::Binary(Some(bytes)) => {
            let preview_len = bytes.len().min(32);
            let hex: String = bytes[..preview_len]
                .iter()
                .map(|b| format!("{b:02X}"))
                .collect();
            if bytes.len() > preview_len {
                JsonValue::String(format!("0x{hex}... ({} B)", bytes.len()))
            } else {
                JsonValue::String(format!("0x{hex}"))
            }
        }
        ColumnData::Numeric(Some(num)) => JsonValue::String(num.to_string()),
        ColumnData::Xml(Some(xml)) => JsonValue::String(xml.to_string()),
        ColumnData::DateTime(Some(dt)) => {
            let naive = chrono::NaiveDate::from_ymd_opt(1900, 1, 1)
                .unwrap()
                .and_hms_opt(0, 0, 0)
                .unwrap()
                + chrono::Duration::days(i64::from(dt.days()))
                + chrono::Duration::milliseconds((i64::from(dt.seconds_fragments()) * 1000) / 300);
            JsonValue::String(naive.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
        }
        ColumnData::SmallDateTime(Some(dt)) => {
            let naive = chrono::NaiveDate::from_ymd_opt(1900, 1, 1)
                .unwrap()
                .and_hms_opt(0, 0, 0)
                .unwrap()
                + chrono::Duration::days(i64::from(dt.days()))
                + chrono::Duration::minutes(i64::from(dt.seconds_fragments()));
            JsonValue::String(naive.format("%Y-%m-%d %H:%M:%S").to_string())
        }
        ColumnData::Date(Some(d)) => {
            let naive = chrono::NaiveDate::from_ymd_opt(1, 1, 1).unwrap()
                + chrono::Duration::days(i64::from(d.days()));
            JsonValue::String(naive.format("%Y-%m-%d").to_string())
        }
        ColumnData::Time(Some(t)) => {
            let nanos = t.increments() * 10u64.pow(9u32.saturating_sub(u32::from(t.scale())));
            let secs = (nanos / 1_000_000_000) as u32;
            let rem_ns = (nanos % 1_000_000_000) as u32;
            let h = secs / 3600;
            let m = (secs % 3600) / 60;
            let s = secs % 60;
            if rem_ns > 0 {
                JsonValue::String(format!("{h:02}:{m:02}:{s:02}.{:03}", rem_ns / 1_000_000))
            } else {
                JsonValue::String(format!("{h:02}:{m:02}:{s:02}"))
            }
        }
        ColumnData::DateTime2(Some(dt2)) => {
            let d = dt2.date();
            let t = dt2.time();
            let date = chrono::NaiveDate::from_ymd_opt(1, 1, 1).unwrap()
                + chrono::Duration::days(i64::from(d.days()));
            let nanos = t.increments() * 10u64.pow(9u32.saturating_sub(u32::from(t.scale())));
            let secs = (nanos / 1_000_000_000) as u32;
            let rem_ns = (nanos % 1_000_000_000) as u32;
            let time = chrono::NaiveTime::from_num_seconds_from_midnight_opt(secs, rem_ns)
                .unwrap_or_else(|| chrono::NaiveTime::from_hms_opt(0, 0, 0).unwrap());
            JsonValue::String(
                date.and_time(time)
                    .format("%Y-%m-%d %H:%M:%S%.3f")
                    .to_string(),
            )
        }
        ColumnData::DateTimeOffset(Some(dto)) => {
            let dt2 = dto.datetime2();
            let d = dt2.date();
            let t = dt2.time();
            let date = chrono::NaiveDate::from_ymd_opt(1, 1, 1).unwrap()
                + chrono::Duration::days(i64::from(d.days()));
            let nanos = t.increments() * 10u64.pow(9u32.saturating_sub(u32::from(t.scale())));
            let secs = (nanos / 1_000_000_000) as u32;
            let rem_ns = (nanos % 1_000_000_000) as u32;
            let time = chrono::NaiveTime::from_num_seconds_from_midnight_opt(secs, rem_ns)
                .unwrap_or_else(|| chrono::NaiveTime::from_hms_opt(0, 0, 0).unwrap());
            let offset_min = dto.offset();
            let sign = if offset_min >= 0 { '+' } else { '-' };
            let abs_m = offset_min.abs();
            JsonValue::String(format!(
                "{}{sign}{:02}:{:02}",
                date.and_time(time).format("%Y-%m-%d %H:%M:%S"),
                abs_m / 60,
                abs_m % 60
            ))
        }
        _ => JsonValue::Null,
    }
}

pub(crate) fn row_to_json_vec(row: Row) -> Vec<JsonValue> {
    row.into_iter()
        .map(|col| tds_column_to_json(&col))
        .collect()
}

/// 测试 SQL Server 连通性并返回版本信息。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let mut client = open_client(conn_info, password, None).await?;
    let row = client
        .simple_query("SELECT CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(64)) AS ver")
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 版本失败: {e}")))?
        .into_row()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 版本失败: {e}")))?;

    let version = row
        .and_then(|r| r.get::<&str, _>(0).map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: format!("SQL Server {version}"),
        elapsed_ms,
        message: format!("连接成功，SQL Server 版本 {version}"),
    })
}

/// 读取 SQL Server 数据库列表与表/视图对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let mut client = open_client(conn_info, password, None).await?;
    let rows = client
        .simple_query("SELECT name FROM sys.databases WHERE state = 0 ORDER BY name")
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 数据库列表失败: {e}")))?
        .into_first_result()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 数据库列表失败: {e}")))?;
    drop(client);

    let db_names: Vec<String> = rows
        .into_iter()
        .filter_map(|r| r.get::<&str, _>(0).map(str::to_string))
        .collect();

    let mut databases = Vec::with_capacity(db_names.len());
    let mut expanded_count = 0usize;

    for db_name in db_names {
        let is_system = matches!(
            db_name.to_lowercase().as_str(),
            "master" | "tempdb" | "model" | "msdb"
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

/// 按库懒加载指定 SQL Server 数据库的表列表（暂无额外对象元数据）。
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

/// 按库懒加载指定 SQL Server 数据库的表与视图列表。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let mut client = open_client(conn_info, password, Some(database)).await?;
    let sql = "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE \
               FROM INFORMATION_SCHEMA.TABLES \
               ORDER BY TABLE_SCHEMA, TABLE_NAME";
    let rows = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 表列表失败: {e}")))?
        .into_first_result()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 表列表失败: {e}")))?;

    let mut tables = Vec::with_capacity(rows.len());
    for row in rows {
        let schema = row.get::<&str, _>(0).unwrap_or("dbo");
        let name = row.get::<&str, _>(1).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let raw_type = row.get::<&str, _>(2).unwrap_or("BASE TABLE");
        let display_name = if schema.eq_ignore_ascii_case("dbo") {
            name.to_string()
        } else {
            format!("{schema}.{name}")
        };
        let table_type = if raw_type.to_uppercase().contains("VIEW") {
            "VIEW".to_string()
        } else {
            "TABLE".to_string()
        };
        tables.push(DbTableNode {
            name: display_name,
            table_type,
            row_estimate: None,
            comment: None,
        });
    }

    Ok(tables)
}

/// 读取 SQL Server 表字段、索引、外键约束并合成建表 DDL。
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
        .unwrap_or("master");
    let (schema_name, table_name) = split_mssql_schema_table(table);
    let mut client = open_client(conn_info, password, Some(db_name)).await?;

    // 1. 字段列表
    let cols_sql = format!(
        "SELECT \
            c.COLUMN_NAME, \
            c.DATA_TYPE, \
            c.CHARACTER_MAXIMUM_LENGTH, \
            c.NUMERIC_PRECISION, \
            c.NUMERIC_SCALE, \
            c.IS_NULLABLE, \
            c.COLUMN_DEFAULT, \
            COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') AS is_identity \
         FROM INFORMATION_SCHEMA.COLUMNS c \
         WHERE c.TABLE_SCHEMA = '{}' AND c.TABLE_NAME = '{}' \
         ORDER BY c.ORDINAL_POSITION",
        escape_mssql_str(schema_name),
        escape_mssql_str(table_name)
    );
    let col_rows = client
        .simple_query(&cols_sql)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 字段结构失败: {e}")))?
        .into_first_result()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 字段结构失败: {e}")))?;

    // 2. 索引列表
    let idx_sql = format!(
        "SELECT i.name, i.is_unique, i.is_primary_key, i.type_desc, col.name AS col_name, ic.key_ordinal \
         FROM sys.indexes i \
         INNER JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id \
         INNER JOIN sys.columns col ON ic.object_id = col.object_id AND ic.column_id = col.column_id \
         INNER JOIN sys.tables t ON i.object_id = t.object_id \
         INNER JOIN sys.schemas s ON t.schema_id = s.schema_id \
         WHERE s.name = '{}' AND t.name = '{}' AND i.name IS NOT NULL AND ic.is_included_column = 0 \
         ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal",
        escape_mssql_str(schema_name),
        escape_mssql_str(table_name)
    );
    let mut index_map: BTreeMap<String, DbIndexMeta> = BTreeMap::new();
    let mut pk_cols: Vec<String> = Vec::new();
    if let Ok(stream) = client.simple_query(&idx_sql).await {
        if let Ok(rows) = stream.into_first_result().await {
            for r in rows {
                let idx_name = r.get::<&str, _>(0).unwrap_or("").to_string();
                if idx_name.is_empty() {
                    continue;
                }
                let is_unique = r.get::<bool, _>(1).unwrap_or(false);
                let is_primary = r.get::<bool, _>(2).unwrap_or(false);
                let type_desc = r.get::<&str, _>(3).map(str::to_string);
                let col_name = r.get::<&str, _>(4).unwrap_or("").to_string();
                if is_primary && !col_name.is_empty() && !pk_cols.contains(&col_name) {
                    pk_cols.push(col_name.clone());
                }
                let entry = index_map
                    .entry(idx_name.clone())
                    .or_insert_with(|| DbIndexMeta {
                        name: idx_name,
                        columns: vec![],
                        is_unique,
                        is_primary,
                        index_type: type_desc,
                    });
                if !col_name.is_empty() {
                    entry.columns.push(col_name);
                }
            }
        }
    }

    // 3. 外键列表
    let fk_sql = format!(
        "SELECT fk.name, pc.name AS col_name, rt.name AS ref_table, rc.name AS ref_col, \
                fk.update_referential_action_desc, fk.delete_referential_action_desc \
         FROM sys.foreign_keys fk \
         INNER JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
         INNER JOIN sys.tables pt ON fkc.parent_object_id = pt.object_id \
         INNER JOIN sys.schemas ps ON pt.schema_id = ps.schema_id \
         INNER JOIN sys.columns pc ON fkc.parent_object_id = pc.object_id AND fkc.parent_column_id = pc.column_id \
         INNER JOIN sys.tables rt ON fkc.referenced_object_id = rt.object_id \
         INNER JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id \
         WHERE ps.name = '{}' AND pt.name = '{}' \
         ORDER BY fk.name, fkc.constraint_column_id",
        escape_mssql_str(schema_name),
        escape_mssql_str(table_name)
    );
    let mut fk_map: BTreeMap<String, DbForeignKeyMeta> = BTreeMap::new();
    if let Ok(stream) = client.simple_query(&fk_sql).await {
        if let Ok(rows) = stream.into_first_result().await {
            for r in rows {
                let fk_name = r.get::<&str, _>(0).unwrap_or("").to_string();
                if fk_name.is_empty() {
                    continue;
                }
                let col_name = r.get::<&str, _>(1).unwrap_or("").to_string();
                let ref_table = r.get::<&str, _>(2).unwrap_or("").to_string();
                let ref_col = r.get::<&str, _>(3).unwrap_or("").to_string();
                let on_update = r.get::<&str, _>(4).map(|s| s.replace('_', " "));
                let on_delete = r.get::<&str, _>(5).map(|s| s.replace('_', " "));
                let entry = fk_map
                    .entry(fk_name.clone())
                    .or_insert_with(|| DbForeignKeyMeta {
                        name: fk_name,
                        columns: vec![],
                        referenced_table: ref_table,
                        referenced_columns: vec![],
                        on_update,
                        on_delete,
                    });
                if !col_name.is_empty() {
                    entry.columns.push(col_name);
                }
                if !ref_col.is_empty() {
                    entry.referenced_columns.push(ref_col);
                }
            }
        }
    }

    let mut columns = Vec::with_capacity(col_rows.len());
    for r in col_rows {
        let name = r.get::<&str, _>(0).unwrap_or("").to_string();
        let base_type = r.get::<&str, _>(1).unwrap_or("nvarchar");
        let char_len = r.get::<i32, _>(2);
        let num_prec = r.get::<u8, _>(3);
        let num_scale = r.get::<i32, _>(4);
        let nullable = r
            .get::<&str, _>(5)
            .is_some_and(|s| s.eq_ignore_ascii_case("YES"));
        let default_value = r.get::<&str, _>(6).map(str::to_string);
        let is_identity = r.get::<i32, _>(7).unwrap_or(0) == 1;

        let data_type = format_mssql_column_type(base_type, char_len, num_prec, num_scale);
        let is_primary_key = pk_cols.iter().any(|c| c.eq_ignore_ascii_case(&name));

        columns.push(DbColumnMeta {
            name,
            data_type,
            nullable,
            is_primary_key,
            default_value,
            extra: if is_identity {
                Some("IDENTITY".to_string())
            } else {
                None
            },
            comment: None,
        });
    }

    let indexes: Vec<DbIndexMeta> = index_map.into_values().collect();
    let foreign_keys: Vec<DbForeignKeyMeta> = fk_map.into_values().collect();
    let ddl = synthesize_mssql_ddl(schema_name, table_name, &columns, &pk_cols);

    Ok(DbTableStructure {
        database: db_name.to_string(),
        table: table.to_string(),
        columns,
        indexes,
        foreign_keys,
        ddl: Some(ddl),
    })
}

fn format_mssql_column_type(
    base: &str,
    char_len: Option<i32>,
    num_prec: Option<u8>,
    num_scale: Option<i32>,
) -> String {
    let lower = base.to_lowercase();
    if matches!(
        lower.as_str(),
        "varchar" | "nvarchar" | "char" | "nchar" | "varbinary" | "binary"
    ) {
        if let Some(len) = char_len {
            if len == -1 {
                return format!("{base}(MAX)");
            }
            return format!("{base}({len})");
        }
    }
    if matches!(lower.as_str(), "decimal" | "numeric") {
        if let Some(p) = num_prec {
            return format!("{base}({p},{})", num_scale.unwrap_or(0));
        }
    }
    base.to_string()
}

/// 根据字段与主键元数据合成标准 SQL Server `CREATE TABLE` DDL 预览文本。
pub fn synthesize_mssql_ddl(
    schema: &str,
    table: &str,
    columns: &[DbColumnMeta],
    pk_cols: &[String],
) -> String {
    let mut lines = Vec::new();
    for c in columns {
        let mut line = format!("  {} {}", quote_mssql_ident(&c.name), c.data_type);
        if c.extra.as_deref() == Some("IDENTITY") {
            line.push_str(" IDENTITY(1,1)");
        }
        line.push_str(if c.nullable { " NULL" } else { " NOT NULL" });
        if let Some(def) = &c.default_value {
            line.push_str(&format!(" DEFAULT {def}"));
        }
        lines.push(line);
    }
    if !pk_cols.is_empty() {
        let cols_joined = pk_cols
            .iter()
            .map(|c| quote_mssql_ident(c))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("  PRIMARY KEY ({cols_joined})"));
    }
    format!(
        "CREATE TABLE {}.{} (\n{}\n);",
        quote_mssql_ident(schema),
        quote_mssql_ident(table),
        lines.join(",\n")
    )
}

/// 执行 SQL Server SQL 语句并返回统一结构化结果。
pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    execute_query_cancellable(conn_info, password, database, sql, None).await
}

/// 执行可取消的 SQL Server SQL 语句。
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
    let mut client = open_client(conn_info, password, database).await?;

    // 记录 SPID 以便取消令牌通过 `KILL <spid>` 中断慢查询
    let spid: Option<i16> = if query_id.is_some() {
        match client.simple_query("SELECT CAST(@@SPID AS SMALLINT)").await {
            Ok(stream) => stream
                .into_row()
                .await
                .ok()
                .flatten()
                .and_then(|r| r.get::<i16, _>(0)),
            Err(_) => None,
        }
    } else {
        None
    };

    let _cancel_guard = if let (Some(_), Some(target_spid)) = (query_id, spid) {
        let info_clone = conn_info.clone();
        let pass_clone = password.map(str::to_string);
        crate::query_cancel::QueryCancelGuard::register(
            query_id,
            Box::new(move || {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        if let Ok(mut killer) =
                            open_client(&info_clone, pass_clone.as_deref(), None).await
                        {
                            let _ = killer.execute(format!("KILL {target_spid}"), &[]).await;
                        }
                    });
                }
            }),
        )
    } else {
        crate::query_cancel::QueryCancelGuard::none()
    };

    let mut collector = MssqlResultCollector::default();
    let mut affected_rows: u64 = 0;
    match plan_mssql_batch(trimmed) {
        MssqlBatchPlan::ExecuteWhole => {
            let res = client
                .execute(trimmed, &[])
                .await
                .map_err(|e| OxiError::Execution(format!("SQL Server 执行失败: {e}")))?;
            affected_rows = res.total();
        }
        MssqlBatchPlan::QueryWhole => {
            crate::sqlserver_stream::stream_mssql_query(&mut client, trimmed, &mut collector)
                .await?;
        }
        MssqlBatchPlan::SplitMixed(segments) => {
            for seg in segments {
                if seg.returns_rows {
                    crate::sqlserver_stream::stream_mssql_query(
                        &mut client,
                        &seg.sql,
                        &mut collector,
                    )
                    .await?;
                } else {
                    let res = client
                        .execute(seg.sql.as_str(), &[])
                        .await
                        .map_err(|e| OxiError::Execution(format!("SQL Server 执行失败: {e}")))?;
                    affected_rows = affected_rows.saturating_add(res.total());
                }
            }
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let (columns, rows, truncated) = collector.finish();
    if columns.is_empty() {
        return Ok(DbQueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows,
            elapsed_ms,
            truncated: false,
            message: format!("执行成功，影响 {affected_rows} 行"),
        });
    }

    let message = if truncated {
        format!("返回超过 {MAX_PREVIEW_ROWS} 行，已截断预览前 {MAX_PREVIEW_ROWS} 行")
    } else {
        format!("查询成功，返回 {} 行", rows.len())
    };
    Ok(DbQueryResult {
        columns,
        rows,
        affected_rows,
        elapsed_ms,
        truncated,
        message,
    })
}
/// 在单个 SQL Server 事务内原子执行多条写 SQL（失败自动 ROLLBACK）。
pub async fn execute_batch_tx(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    let start = Instant::now();
    let mut client = open_client(conn_info, password, database).await?;

    client
        .execute("BEGIN TRANSACTION", &[])
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 开启事务失败: {e}")))?;

    let mut executed = 0usize;
    let mut total_affected = 0u64;

    for (idx, stmt) in statements.iter().enumerate() {
        let trimmed = stmt.trim();
        if trimmed.is_empty() {
            continue;
        }
        match client.execute(trimmed, &[]).await {
            Ok(res) => {
                executed += 1;
                total_affected = total_affected.saturating_add(res.total());
            }
            Err(e) => {
                let _ = client
                    .execute("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", &[])
                    .await;
                return Err(OxiError::Execution(format!(
                    "SQL Server 批量事务在第 {} 条语句失败并已回滚: {e}",
                    idx + 1
                )));
            }
        }
    }

    client
        .execute("COMMIT TRANSACTION", &[])
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server 提交事务失败: {e}")))?;

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbBatchTxResult {
        executed_count: executed,
        total_affected_rows: total_affected,
        elapsed_ms,
        message: format!("事务提交成功：共执行 {executed} 条语句，累计影响 {total_affected} 行"),
    })
}

/// 读取 SQL Server 活跃会话列表（`sys.dm_exec_sessions` + `sys.dm_exec_requests`）。
pub async fn list_active_sessions(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
) -> OxiResult<DbSessionListResult> {
    let start = Instant::now();
    let sql = "SELECT TOP 200 \
        CAST(s.session_id AS NVARCHAR(20)) AS session_id, \
        ISNULL(s.login_name, '') AS username, \
        ISNULL(s.host_name, '') AS client_host, \
        DB_NAME(s.database_id) AS db_name, \
        ISNULL(r.command, s.status) AS command, \
        ISNULL(r.wait_type, s.status) AS state_desc, \
        CAST(ISNULL(r.total_elapsed_time / 1000, 0) AS BIGINT) AS duration_secs, \
        t.text AS query, \
        CAST(CASE WHEN s.session_id = @@SPID THEN 1 ELSE 0 END AS BIT) AS is_current \
        FROM sys.dm_exec_sessions s \
        LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id \
        OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t \
        WHERE s.is_user_process = 1 \
        ORDER BY CASE WHEN r.session_id IS NOT NULL THEN 0 ELSE 1 END, duration_secs DESC";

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
        let command = get_str(4);
        let state = get_str(5);
        let duration_secs = row
            .get(6)
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
            })
            .unwrap_or(0);
        let q_raw = get_str(7);
        let is_current = row.get(8).and_then(|v| v.as_bool()).unwrap_or(false);
        let is_active = !command.eq_ignore_ascii_case("sleeping");
        let is_slow = is_active && !is_current && duration_secs >= SLOW_QUERY_THRESHOLD_SECS;

        sessions.push(DbActiveSession {
            session_id,
            user,
            host,
            database: db,
            command,
            state,
            duration_secs,
            query: if q_raw.trim().is_empty() {
                None
            } else {
                Some(q_raw)
            },
            is_current,
            is_slow,
        });
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let count = sessions.len();
    Ok(DbSessionListResult {
        engine: "sqlserver".to_string(),
        sessions,
        elapsed_ms,
        message: format!("已获取 {count} 个 SQL Server 用户会话"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    #[test]
    fn test_split_schema_table_and_ddl_synthesis() {
        assert_eq!(split_mssql_schema_table("users"), ("dbo", "users"));
        assert_eq!(
            split_mssql_schema_table("[sales].[orders]"),
            ("sales", "orders")
        );

        let cols = vec![
            DbColumnMeta {
                name: "id".to_string(),
                data_type: "bigint".to_string(),
                nullable: false,
                is_primary_key: true,
                default_value: None,
                extra: Some("IDENTITY".to_string()),
                comment: None,
            },
            DbColumnMeta {
                name: "title".to_string(),
                data_type: "nvarchar(200)".to_string(),
                nullable: false,
                is_primary_key: false,
                default_value: Some("('')".to_string()),
                extra: None,
                comment: None,
            },
        ];
        let ddl = synthesize_mssql_ddl("dbo", "articles", &cols, &["id".to_string()]);
        assert!(ddl.contains("CREATE TABLE [dbo].[articles]"));
        assert!(ddl.contains("[id] bigint IDENTITY(1,1) NOT NULL"));
        assert!(ddl.contains("PRIMARY KEY ([id])"));
    }

    #[test]
    fn test_build_tds_config_validation() {
        let conn = ConnectionSummary {
            id: "ms-1".to_string(),
            name: "local_mssql".to_string(),
            kind: ConnectionKind::Sqlserver,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: 1433,
            username: Some("sa".to_string()),
            database: Some("app_db".to_string()),
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: true,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(DbSslMode::Preferred),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let cfg = build_tds_config(&conn, Some("Secret!123"), None).unwrap();
        assert_eq!(cfg.get_addr(), "127.0.0.1:1433");

        let mut empty_host = conn.clone();
        empty_host.host = "   ".to_string();
        assert!(build_tds_config(&empty_host, None, None).is_err());
    }
}
