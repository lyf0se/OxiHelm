//! PostgreSQL 异步原生驱动（基于 `tokio-postgres` + `postgres-native-tls`，Windows 走 SChannel 零 OpenSSL/CMake）。
//!
//! 特性：
//! - 优先 TLS（`SslMode::Prefer`），本地明文开发实例自动无缝回落；
//! - Extended Query 协议完整保留列元数据（`BOOL`/`INT2`/`INT4`/`INT8` 安全范围/`FLOAT`/`JSON`/`JSONB`/`UUID`/时间/`BYTEA`）；
//! - 内置纯 Rust 二进制 PostgreSQL `NUMERIC` 解码器，完整保留金额精度与尾部 0；
//! - 多语句脚本自动降级到 Simple Query 协议返回统一结果。

use std::error::Error;
use std::time::Instant;

use crate::engine_depth::pg_types::decode_pg_numeric;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbBatchTxResult, DbColumnMeta, DbDatabaseNode, DbForeignKeyMeta,
    DbIndexMeta, DbObjectNode, DbQueryResult, DbSchemaTree, DbTableNode, DbTableStructure,
    DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;
use tokio_postgres::types::{FromSql, Kind, Type};
use tokio_postgres::{Client, Row, SimpleQueryMessage};
use uuid::Uuid;

/// 单次查询最大预览行数。
const MAX_PREVIEW_ROWS: usize = 2000;
/// JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1），超出范围的 64 位整数保留字符串避免前端丢精度。
const MAX_JS_SAFE_INT: i64 = 9_007_199_254_740_991;

/// 通用原始二进制/文本列接收器，避免遇到自定义枚举或扩展类型时反序列化报错。
struct PgRawBytes(Vec<u8>);

impl<'a> FromSql<'a> for PgRawBytes {
    fn from_sql(_ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn Error + Sync + Send>> {
        Ok(Self(raw.to_vec()))
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }
}

pub(crate) use crate::pg_tls::open_client;

/// 测试 PostgreSQL 连通性并返回服务端版本信息。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let client = crate::managed_pools::postgres_client(conn_info, password, None).await?;
    let row = client
        .query_one("SELECT version()", &[])
        .await
        .map_err(|e| OxiError::Execution(format!("读取 PostgreSQL 版本失败: {e}")))?;
    let server_version: String = row.try_get(0).unwrap_or_else(|_| "unknown".to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: server_version.clone(),
        elapsed_ms,
        message: format!("连接成功，PostgreSQL：{server_version}"),
    })
}

/// 读取当前已连接 PostgreSQL 数据库下的用户表与视图列表。
async fn query_current_db_tables(client: &Client) -> OxiResult<Vec<DbTableNode>> {
    let table_rows = client
        .query(
            "SELECT n.nspname, c.relname, c.relkind::text,
                    GREATEST(c.reltuples::bigint, 0) AS est_rows,
                    obj_description(c.oid) AS comment
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'v', 'm', 'p')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND n.nspname NOT LIKE 'pg_toast%'
             ORDER BY n.nspname ASC, c.relkind ASC, c.relname ASC",
            &[],
        )
        .await
        .map_err(|e| OxiError::Execution(format!("读取 PostgreSQL 表列表失败: {e}")))?;

    Ok(table_rows
        .into_iter()
        .map(|row| {
            let schema: String = row.try_get(0).unwrap_or_default();
            let relname: String = row.try_get(1).unwrap_or_default();
            let relkind: String = row.try_get(2).unwrap_or_default();
            let est_rows: Option<i64> = row.try_get(3).ok();
            let comment: Option<String> = row.try_get(4).ok().flatten();
            let display_name = if schema == "public" {
                relname
            } else {
                format!("{schema}.{relname}")
            };
            let table_type = match relkind.as_str() {
                "v" | "m" => "VIEW".to_string(),
                _ => "TABLE".to_string(),
            };
            DbTableNode {
                name: display_name,
                table_type,
                row_estimate: est_rows.map(|n| n.max(0) as u64),
                comment: comment.filter(|c| !c.is_empty()),
            }
        })
        .collect())
}

/// 读取当前已连接 PostgreSQL 库下的函数/过程/聚合/窗口函数、触发器与序列元数据。
/// 任一组查询失败均降级为空列表，不阻断表列表。
async fn query_current_db_objects(client: &Client) -> Vec<DbObjectNode> {
    let mut objects = Vec::new();

    // 例程：pg_proc + pg_namespace，pg_get_functiondef 读取完整定义
    if let Ok(rows) = client
        .query(
            "SELECT p.proname,
                    n.nspname,
                    p.prokind::text,
                    pg_catalog.pg_get_functiondef(p.oid) AS definition,
                    pg_catalog.obj_description(p.oid, 'pg_proc') AS comment
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND n.nspname NOT LIKE 'pg_toast%'
             ORDER BY n.nspname ASC, p.prokind ASC, p.proname ASC",
            &[],
        )
        .await
    {
        for row in rows {
            let relname: String = row.try_get(0).unwrap_or_default();
            if relname.is_empty() {
                continue;
            }
            let schema: String = row.try_get(1).unwrap_or_default();
            let kind: String = row.try_get(2).unwrap_or_default();
            let object_type = match kind.as_str() {
                "f" => "FUNCTION",
                "p" => "PROCEDURE",
                "a" => "AGGREGATE",
                "w" => "WINDOW",
                _ => continue,
            };
            let display_name = if schema == "public" {
                relname
            } else {
                format!("{schema}.{relname}")
            };
            objects.push(DbObjectNode {
                name: display_name,
                object_type: object_type.into(),
                definition: row
                    .try_get::<_, Option<String>>(3)
                    .ok()
                    .flatten()
                    .filter(|s| !s.trim().is_empty()),
                comment: row
                    .try_get::<_, Option<String>>(4)
                    .ok()
                    .flatten()
                    .filter(|s| !s.is_empty()),
                parent_table: None,
            });
        }
    }

    // 触发器：pg_trigger + pg_class + pg_namespace
    if let Ok(rows) = client
        .query(
            "SELECT t.tgname,
                    n.nspname,
                    pg_catalog.pg_get_triggerdef(t.oid) AS definition,
                    n.nspname || '.' || c.relname AS parent_table
             FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE NOT t.tgisinternal
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND n.nspname NOT LIKE 'pg_toast%'
             ORDER BY n.nspname ASC, t.tgname ASC",
            &[],
        )
        .await
    {
        for row in rows {
            let relname: String = row.try_get(0).unwrap_or_default();
            if relname.is_empty() {
                continue;
            }
            let schema: String = row.try_get(1).unwrap_or_default();
            let display_name = if schema == "public" {
                relname
            } else {
                format!("{schema}.{relname}")
            };
            objects.push(DbObjectNode {
                name: display_name,
                object_type: "TRIGGER".into(),
                definition: row
                    .try_get::<_, Option<String>>(2)
                    .ok()
                    .flatten()
                    .filter(|s| !s.trim().is_empty()),
                comment: None,
                parent_table: row.try_get::<_, String>(3).ok(),
            });
        }
    }

    // 序列：pg_class relkind = 'S'
    if let Ok(rows) = client
        .query(
            "SELECT c.relname,
                    n.nspname,
                    pg_catalog.obj_description(c.oid, 'pg_class') AS comment
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind = 'S'
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND n.nspname NOT LIKE 'pg_toast%'
             ORDER BY n.nspname ASC, c.relname ASC",
            &[],
        )
        .await
    {
        for row in rows {
            let relname: String = row.try_get(0).unwrap_or_default();
            if relname.is_empty() {
                continue;
            }
            let schema: String = row.try_get(1).unwrap_or_default();
            let display_name = if schema == "public" {
                relname
            } else {
                format!("{schema}.{relname}")
            };
            objects.push(DbObjectNode {
                name: display_name,
                object_type: "SEQUENCE".into(),
                definition: None,
                comment: row
                    .try_get::<_, Option<String>>(2)
                    .ok()
                    .flatten()
                    .filter(|s| !s.is_empty()),
                parent_table: None,
            });
        }
    }

    objects
}

/// 读取 PostgreSQL 数据库列表及当前目标库下的用户表与视图对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let client = crate::managed_pools::postgres_client(conn_info, password, None).await?;
    let current_db: String = client
        .query_one("SELECT current_database()", &[])
        .await
        .ok()
        .and_then(|r| r.try_get(0).ok())
        .unwrap_or_else(|| {
            conn_info
                .database
                .clone()
                .unwrap_or_else(|| "postgres".to_string())
        });

    let db_rows = client
        .query(
            "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname ASC",
            &[],
        )
        .await
        .map_err(|e| OxiError::Execution(format!("获取 PostgreSQL 数据库列表失败: {e}")))?;

    let current_tables = query_current_db_tables(&client).await.unwrap_or_default();
    let current_objects = query_current_db_objects(&client).await;

    let mut databases = Vec::with_capacity(db_rows.len());
    for row in db_rows {
        let name: String = row.try_get(0).unwrap_or_default();
        let (tables, objects) = if name == current_db {
            (current_tables.clone(), current_objects.clone())
        } else {
            (Vec::new(), Vec::new())
        };
        databases.push(DbDatabaseNode {
            name,
            tables,
            objects,
        });
    }

    Ok(DbSchemaTree { databases })
}

/// 按库懒加载指定 PostgreSQL 数据库的表与视图列表。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let target = database.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("数据库名不能为空".to_string()));
    }
    let client = crate::managed_pools::postgres_client(conn_info, password, Some(target)).await?;
    query_current_db_tables(&client).await
}

/// 按库懒加载指定 PostgreSQL 数据库的表/视图与例程/触发器/序列元数据。
pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let target = database.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("数据库名不能为空".to_string()));
    }
    let client = crate::managed_pools::postgres_client(conn_info, password, Some(target)).await?;
    let tables = query_current_db_tables(&client).await.unwrap_or_default();
    let objects = query_current_db_objects(&client).await;
    Ok(DbDatabaseNode {
        name: target.into(),
        tables,
        objects,
    })
}

/// 读取 PostgreSQL 指定表的字段结构与生成 DDL / 视图定义。
pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let raw_table = table.trim();
    if raw_table.is_empty() {
        return Err(OxiError::Validation("表名不能为空".to_string()));
    }
    let (schema_name, relname) = match raw_table.split_once('.') {
        Some((s, r)) if !s.trim().is_empty() && !r.trim().is_empty() => (s.trim(), r.trim()),
        _ => ("public", raw_table),
    };

    let client = crate::managed_pools::postgres_client(conn_info, password, database).await?;
    let current_db: String = client
        .query_one("SELECT current_database()", &[])
        .await
        .ok()
        .and_then(|r| r.try_get(0).ok())
        .unwrap_or_else(|| {
            database
                .or(conn_info.database.as_deref())
                .unwrap_or("postgres")
                .to_string()
        });

    let rows = client
        .query(
            "SELECT
                a.attname,
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                NOT a.attnotnull AS is_nullable,
                EXISTS (
                    SELECT 1 FROM pg_catalog.pg_index i
                    WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                ) AS is_pk,
                pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value,
                pg_catalog.col_description(c.oid, a.attnum) AS col_comment
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
             WHERE n.nspname = $1
               AND c.relname = $2
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum ASC",
            &[&schema_name, &relname],
        )
        .await
        .map_err(|e| OxiError::Execution(format!("读取 PostgreSQL 表结构失败: {e}")))?;

    let columns: Vec<DbColumnMeta> = rows
        .into_iter()
        .map(|row| DbColumnMeta {
            name: row.try_get(0).unwrap_or_default(),
            data_type: row.try_get(1).unwrap_or_default(),
            nullable: row.try_get(2).unwrap_or(true),
            is_primary_key: row.try_get(3).unwrap_or(false),
            default_value: row.try_get::<_, Option<String>>(4).ok().flatten(),
            extra: None,
            comment: row
                .try_get::<_, Option<String>>(5)
                .ok()
                .flatten()
                .filter(|s| !s.is_empty()),
        })
        .collect();

    let kind_row = client
        .query_opt(
            "SELECT c.relkind::text, pg_catalog.pg_get_viewdef(c.oid, true)
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema_name, &relname],
        )
        .await
        .ok()
        .flatten();

    let q_full = format!(
        "{}.{}",
        crate::dialect::quote_ident(ConnectionKind::Postgres, schema_name),
        crate::dialect::quote_ident(ConnectionKind::Postgres, relname)
    );
    let ddl = match kind_row {
        Some(row) => {
            let relkind: String = row.try_get(0).unwrap_or_default();
            let view_def: Option<String> = row.try_get(1).ok().flatten();
            if relkind == "v" {
                view_def.map(|def| format!("CREATE OR REPLACE VIEW {q_full} AS\n{def}"))
            } else if relkind == "m" {
                view_def.map(|def| format!("CREATE MATERIALIZED VIEW {q_full} AS\n{def}"))
            } else if !columns.is_empty() {
                let mut defs: Vec<String> = columns
                    .iter()
                    .map(|col| {
                        let mut line = format!("  {} {}", crate::dialect::quote_ident(ConnectionKind::Postgres, &col.name), col.data_type);
                        if !col.nullable {
                            line.push_str(" NOT NULL");
                        }
                        if let Some(def) = &col.default_value {
                            line.push_str(&format!(" DEFAULT {def}"));
                        }
                        line
                    })
                    .collect();
                let pk_cols: Vec<String> = columns
                    .iter()
                    .filter(|c| c.is_primary_key)
                    .map(|c| crate::dialect::quote_ident(ConnectionKind::Postgres, &c.name))
                    .collect();
                if !pk_cols.is_empty() {
                    defs.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
                }
                Some(format!("CREATE TABLE {q_full} (\n{}\n);", defs.join(",\n")))
            } else {
                None
            }
        }
        None => None,
    };

    // 读取索引元数据（pg_index + pg_class + pg_am）
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_rows) = client
        .query(
            "SELECT
                ic.relname AS index_name,
                ix.indisunique,
                ix.indisprimary,
                am.amname AS index_type,
                COALESCE(
                    array_to_string(
                        ARRAY(
                            SELECT a.attname
                            FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                            JOIN pg_catalog.pg_attribute a
                              ON a.attrelid = tc.oid AND a.attnum = k.attnum
                            ORDER BY k.ord
                        ),
                        ','
                    ),
                    ''
                ) AS col_list
             FROM pg_catalog.pg_index ix
             JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
             JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
             JOIN pg_catalog.pg_am am ON am.oid = ic.relam
             WHERE n.nspname = $1 AND tc.relname = $2
             ORDER BY ix.indisprimary DESC, ic.relname ASC",
            &[&schema_name, &relname],
        )
        .await
    {
        for row in idx_rows {
            let name: String = row.try_get(0).unwrap_or_default();
            let is_unique: bool = row.try_get(1).unwrap_or(false);
            let is_primary: bool = row.try_get(2).unwrap_or(false);
            let idx_type: Option<String> = row
                .try_get::<_, String>(3)
                .ok()
                .map(|s| s.to_uppercase())
                .filter(|s| !s.is_empty());
            let col_csv: String = row.try_get(4).unwrap_or_default();
            let cols: Vec<String> = col_csv
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if !name.is_empty() {
                indexes.push(DbIndexMeta {
                    name,
                    columns: cols,
                    is_unique,
                    is_primary,
                    index_type: idx_type,
                });
            }
        }
    }

    // 读取外键约束元数据（pg_constraint contype = 'f'）
    let mut foreign_keys: Vec<DbForeignKeyMeta> = Vec::new();
    let decode_fk_action = |code: &str| -> Option<String> {
        match code {
            "a" => Some("NO ACTION".to_string()),
            "r" => Some("RESTRICT".to_string()),
            "c" => Some("CASCADE".to_string()),
            "n" => Some("SET NULL".to_string()),
            "d" => Some("SET DEFAULT".to_string()),
            _ => None,
        }
    };
    if let Ok(fk_rows) = client
        .query(
            "SELECT
                con.conname,
                rn.nspname || '.' || rc.relname AS ref_table,
                con.confupdtype::text,
                con.confdeltype::text,
                COALESCE(
                    array_to_string(
                        ARRAY(
                            SELECT a.attname
                            FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                            JOIN pg_catalog.pg_attribute a
                              ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                            ORDER BY k.ord
                        ),
                        ','
                    ),
                    ''
                ) AS src_cols,
                COALESCE(
                    array_to_string(
                        ARRAY(
                            SELECT a.attname
                            FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                            JOIN pg_catalog.pg_attribute a
                              ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                            ORDER BY k.ord
                        ),
                        ','
                    ),
                    ''
                ) AS ref_cols
             FROM pg_catalog.pg_constraint con
             JOIN pg_catalog.pg_class tc ON tc.oid = con.conrelid
             JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
             JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
             JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
             WHERE con.contype = 'f' AND tn.nspname = $1 AND tc.relname = $2
             ORDER BY con.conname ASC",
            &[&schema_name, &relname],
        )
        .await
    {
        for row in fk_rows {
            let name: String = row.try_get(0).unwrap_or_default();
            let ref_table: String = row.try_get(1).unwrap_or_default();
            let upd_code: String = row.try_get(2).unwrap_or_default();
            let del_code: String = row.try_get(3).unwrap_or_default();
            let src_csv: String = row.try_get(4).unwrap_or_default();
            let ref_csv: String = row.try_get(5).unwrap_or_default();
            if !name.is_empty() && !ref_table.is_empty() {
                foreign_keys.push(DbForeignKeyMeta {
                    name,
                    columns: src_csv
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect(),
                    referenced_table: ref_table,
                    referenced_columns: ref_csv
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect(),
                    on_update: decode_fk_action(upd_code.trim()),
                    on_delete: decode_fk_action(del_code.trim()),
                });
            }
        }
    }

    Ok(DbTableStructure {
        database: current_db,
        table: raw_table.to_string(),
        columns,
        indexes,
        foreign_keys,
        ddl,
    })
}

/// 执行 PostgreSQL 查询或变更语句（多语句脚本自动降级为 Simple Query 协议）。
pub async fn execute_query(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    execute_query_cancellable(conn_info, password, database, sql, None).await
}

/// 执行可取消的 PostgreSQL 查询语句（通过 `tokio_postgres::CancelToken` 向服务端发送取消报文）。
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
    let client = crate::managed_pools::postgres_client(conn_info, password, database).await?;
    let _cancel_guard = if query_id.is_some() {
        let token = client.cancel_token();
        let conn_info_for_cancel = conn_info.clone();
        crate::query_cancel::QueryCancelGuard::register(
            query_id,
            Box::new(move || {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        // 复用与主连接一致的 TLS 策略（NoTls / 自定义 CA / mTLS 证书）
                        crate::pg_tls::cancel_query(token, &conn_info_for_cancel).await;
                    });
                }
            }),
        )
    } else {
        crate::query_cancel::QueryCancelGuard::none()
    };

    match client.prepare(trimmed).await {
        Ok(stmt) => {
            let columns: Vec<String> = stmt
                .columns()
                .iter()
                .map(|c| c.name().to_string())
                .collect();

            if columns.is_empty() {
                let affected = client.execute(&stmt, &[]).await.map_err(|e| {
                    OxiError::Execution(format!("PostgreSQL 执行失败: {}", format_pg_error(&e)))
                })?;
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

            let raw_rows = client.query(&stmt, &[]).await.map_err(|e| {
                OxiError::Execution(format!("PostgreSQL 查询失败: {}", format_pg_error(&e)))
            })?;
            let truncated = raw_rows.len() > MAX_PREVIEW_ROWS;
            let col_len = columns.len();
            let mut rows = Vec::with_capacity(raw_rows.len().min(MAX_PREVIEW_ROWS));

            for row in raw_rows.into_iter().take(MAX_PREVIEW_ROWS) {
                let mut vals = Vec::with_capacity(col_len);
                for (i, col) in stmt.columns().iter().enumerate() {
                    vals.push(pg_cell_to_json(&row, i, col.type_()));
                }
                rows.push(vals);
            }

            let elapsed_ms = start.elapsed().as_millis() as u64;
            let message = if truncated {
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
                message,
            })
        }
        Err(prep_err) => {
            // 读取真实 SQLSTATE 与服务端 detail/message，避免只输出笼统的 `db error`
            let pg_code = prep_err.code().map(|c| c.code()).unwrap_or("");
            let err_detail = format_pg_error(&prep_err);
            // 多语句脚本（SQLSTATE 42601: cannot insert multiple commands into a prepared statement）
            // 无法走 Extended Prepared Statement，回落至 Simple Query 协议
            if pg_code == "42601"
                || err_detail.contains("multiple commands")
                || trimmed.contains(';')
            {
                execute_simple_query(&client, trimmed, start).await
            } else {
                Err(OxiError::Execution(format!(
                    "PostgreSQL 执行失败: {err_detail}"
                )))
            }
        }
    }
}

fn format_pg_error_message(
    code: &str,
    message: &str,
    detail: Option<&str>,
    position: Option<&tokio_postgres::error::ErrorPosition>,
) -> String {
    // 保留驱动 1-based 原始语句位置；Internal 指向服务端内部生成查询，无法映射回原文故忽略
    let position_suffix = match position {
        Some(tokio_postgres::error::ErrorPosition::Original(pos)) => format!("（位置: {pos}）"),
        _ => String::new(),
    };
    match detail {
        Some(detail) => format!("[{code}] {message}（{detail}）{position_suffix}"),
        None => format!("[{code}] {message}{position_suffix}"),
    }
}

fn format_pg_error(err: &tokio_postgres::Error) -> String {
    match err.as_db_error() {
        Some(db_err) => format_pg_error_message(
            db_err.code().code(),
            db_err.message(),
            db_err.detail(),
            db_err.position(),
        ),
        None => err.to_string(),
    }
}

async fn execute_simple_query(
    client: &Client,
    sql: &str,
    start: Instant,
) -> OxiResult<DbQueryResult> {
    let msgs = client.simple_query(sql).await.map_err(|e| {
        OxiError::Execution(format!(
            "PostgreSQL 多语句执行失败: {}",
            format_pg_error(&e)
        ))
    })?;

    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<JsonValue>> = Vec::new();
    let mut affected_rows: u64 = 0;
    let mut truncated = false;

    for msg in msgs {
        match msg {
            SimpleQueryMessage::RowDescription(desc) => {
                columns = desc.iter().map(|c| c.name().to_string()).collect();
                rows.clear();
                truncated = false;
            }
            SimpleQueryMessage::Row(row) => {
                if columns.is_empty() {
                    columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                }
                if rows.len() >= MAX_PREVIEW_ROWS {
                    truncated = true;
                    continue;
                }
                let vals = (0..row.len())
                    .map(|i| match row.get(i) {
                        Some(s) => JsonValue::String(s.to_string()),
                        None => JsonValue::Null,
                    })
                    .collect();
                rows.push(vals);
            }
            SimpleQueryMessage::CommandComplete(n) => {
                affected_rows += n;
            }
            _ => {}
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if !columns.is_empty() {
        if truncated {
            format!("返回超过 {MAX_PREVIEW_ROWS} 行，已截断预览前 {MAX_PREVIEW_ROWS} 行")
        } else {
            format!("查询成功，返回 {} 行", rows.len())
        }
    } else {
        format!("多语句执行成功，累计影响 {affected_rows} 行")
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

/// 在单个 PostgreSQL 事务内原子执行多条写语句，任一条失败自动整批回滚。
pub async fn execute_batch_tx(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    if statements.is_empty() {
        return Err(OxiError::Validation("批量事务语句列表不能为空".to_string()));
    }
    let start = Instant::now();
    let mut client = open_client(conn_info, password, database).await?;
    let tx = client.transaction().await.map_err(|e| {
        OxiError::Execution(format!("开启 PostgreSQL 事务失败: {}", format_pg_error(&e)))
    })?;

    let mut total_affected = 0u64;
    let mut executed = 0usize;
    for (idx, raw_sql) in statements.iter().enumerate() {
        let trimmed = raw_sql.trim();
        if trimmed.is_empty() {
            continue;
        }
        match tx.execute(trimmed, &[]).await {
            Ok(affected) => {
                total_affected += affected;
                executed += 1;
            }
            Err(e) => {
                let _ = tx.rollback().await;
                return Err(OxiError::Execution(format!(
                    "第 {} 条 SQL 执行失败（已整批回滚）：{}",
                    idx + 1,
                    format_pg_error(&e)
                )));
            }
        }
    }

    tx.commit().await.map_err(|e| {
        OxiError::Execution(format!("提交 PostgreSQL 事务失败: {}", format_pg_error(&e)))
    })?;

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbBatchTxResult {
        executed_count: executed,
        total_affected_rows: total_affected,
        elapsed_ms,
        message: format!("原子事务提交成功：共执行 {executed} 条语句，影响 {total_affected} 行"),
    })
}

fn safe_i64_to_json(i: i64) -> JsonValue {
    if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(&i) {
        JsonValue::from(i)
    } else {
        JsonValue::String(i.to_string())
    }
}

/// 依据 PostgreSQL 列 `Type` 将单格数据转换为无精度损失的 JSON 值。
pub(crate) fn pg_cell_to_json(row: &Row, idx: usize, ty: &Type) -> JsonValue {
    match *ty {
        Type::BOOL => match row.try_get::<_, Option<bool>>(idx) {
            Ok(Some(b)) => JsonValue::Bool(b),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT2 => match row.try_get::<_, Option<i16>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT4 => match row.try_get::<_, Option<i32>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::OID => match row.try_get::<_, Option<u32>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT8 => match row.try_get::<_, Option<i64>>(idx) {
            Ok(Some(n)) => safe_i64_to_json(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::FLOAT4 => match row.try_get::<_, Option<f32>>(idx) {
            Ok(Some(f)) => serde_json::Number::from_f64(f as f64)
                .map(JsonValue::Number)
                .unwrap_or_else(|| JsonValue::String(f.to_string())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::FLOAT8 => match row.try_get::<_, Option<f64>>(idx) {
            Ok(Some(f)) => serde_json::Number::from_f64(f)
                .map(JsonValue::Number)
                .unwrap_or_else(|| JsonValue::String(f.to_string())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::JSON | Type::JSONB => match row.try_get::<_, Option<JsonValue>>(idx) {
            Ok(Some(v)) => v,
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::UUID => match row.try_get::<_, Option<Uuid>>(idx) {
            Ok(Some(u)) => JsonValue::String(u.to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIMESTAMP => match row.try_get::<_, Option<NaiveDateTime>>(idx) {
            Ok(Some(dt)) => JsonValue::String(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIMESTAMPTZ => match row.try_get::<_, Option<DateTime<Utc>>>(idx) {
            Ok(Some(dt)) => JsonValue::String(dt.to_rfc3339()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::DATE => match row.try_get::<_, Option<NaiveDate>>(idx) {
            Ok(Some(d)) => JsonValue::String(d.format("%Y-%m-%d").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIME => match row.try_get::<_, Option<NaiveTime>>(idx) {
            Ok(Some(t)) => JsonValue::String(t.format("%H:%M:%S%.f").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::NUMERIC => match row.try_get::<_, Option<PgRawBytes>>(idx) {
            Ok(Some(raw)) => JsonValue::String(decode_pg_numeric(&raw.0)),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::BYTEA => match row.try_get::<_, Option<Vec<u8>>>(idx) {
            Ok(Some(bytes)) => JsonValue::String(format!("<BINARY {} bytes>", bytes.len())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME => {
            match row.try_get::<_, Option<String>>(idx) {
                Ok(Some(s)) => JsonValue::String(s),
                Ok(None) => JsonValue::Null,
                Err(_) => fallback_raw(row, idx),
            }
        }
        Type::TIMETZ => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_timetz(raw).map(JsonValue::String)
        }),
        Type::INTERVAL => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_interval(raw).map(JsonValue::String)
        }),
        Type::INET => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_inet(raw, false).map(JsonValue::String)
        }),
        Type::CIDR => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_inet(raw, true).map(JsonValue::String)
        }),
        _ => {
            // 数组（含多维 / NULL 元素）按元素类型 OID 统一解码；失败回落到原始字节
            if let Kind::Array(elem) = ty.kind() {
                return decode_raw_cell(row, idx, |raw| {
                    crate::engine_depth::pg_types::decode_array(raw, elem.oid())
                });
            }
            fallback_raw(row, idx)
        }
    }
}

fn raw_bytes_to_json(raw: &[u8]) -> JsonValue {
    match String::from_utf8(raw.to_vec()) {
        Ok(s) => JsonValue::String(s),
        Err(e) => JsonValue::String(format!("<BINARY {} bytes>", e.into_bytes().len())),
    }
}

fn decode_raw_cell(
    row: &Row,
    idx: usize,
    decode: impl FnOnce(&[u8]) -> Option<JsonValue>,
) -> JsonValue {
    match row.try_get::<_, Option<PgRawBytes>>(idx) {
        Ok(Some(raw)) => decode(&raw.0).unwrap_or_else(|| raw_bytes_to_json(&raw.0)),
        Ok(None) => JsonValue::Null,
        Err(_) => JsonValue::Null,
    }
}

fn fallback_raw(row: &Row, idx: usize) -> JsonValue {
    match row.try_get::<_, Option<PgRawBytes>>(idx) {
        Ok(Some(raw)) => raw_bytes_to_json(&raw.0),
        Ok(None) => JsonValue::Null,
        Err(_) => JsonValue::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn build_pg_numeric(ndigits: &[i16], weight: i16, sign: u16, dscale: u16) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + ndigits.len() * 2);
        out.extend_from_slice(&(ndigits.len() as u16).to_be_bytes());
        out.extend_from_slice(&weight.to_be_bytes());
        out.extend_from_slice(&sign.to_be_bytes());
        out.extend_from_slice(&dscale.to_be_bytes());
        for d in ndigits {
            out.extend_from_slice(&d.to_be_bytes());
        }
        out
    }

    #[test]
    fn test_decode_pg_numeric_and_safe_bigint() {
        // 12345.60 -> groups [1, 2345, 6000], weight=1, pos, dscale=2
        assert_eq!(
            decode_pg_numeric(&build_pg_numeric(&[1, 2345, 6000], 1, 0x0000, 2)),
            "12345.60"
        );
        // -0.0050 -> groups [50], weight=-1, neg, dscale=4
        assert_eq!(
            decode_pg_numeric(&build_pg_numeric(&[50], -1, 0x4000, 4)),
            "-0.0050"
        );
        // 0.00 -> groups [], weight=0, pos, dscale=2
        assert_eq!(
            decode_pg_numeric(&build_pg_numeric(&[], 0, 0x0000, 2)),
            "0.00"
        );
        // 42 -> groups [42], weight=0, pos, dscale=0
        assert_eq!(
            decode_pg_numeric(&build_pg_numeric(&[42], 0, 0x0000, 0)),
            "42"
        );
        // NaN
        assert_eq!(
            decode_pg_numeric(&build_pg_numeric(&[], 0, 0xC000, 0)),
            "NaN"
        );
        // 雪花 ID 安全整数边界
        assert_eq!(
            safe_i64_to_json(9_007_199_254_740_991),
            json!(9_007_199_254_740_991_i64)
        );
        assert_eq!(
            safe_i64_to_json(1_864_293_847_261_923_456),
            json!("1864293847261923456")
        );
    }

    async fn read_be_u32<R: AsyncReadExt + Unpin>(r: &mut R) -> u32 {
        let mut buf = [0u8; 4];
        r.read_exact(&mut buf).await.unwrap();
        u32::from_be_bytes(buf)
    }

    async fn write_pg_msg<W: AsyncWriteExt + Unpin>(w: &mut W, tag: u8, payload: &[u8]) {
        w.write_u8(tag).await.unwrap();
        w.write_u32((payload.len() + 4) as u32).await.unwrap();
        w.write_all(payload).await.unwrap();
    }

    fn build_row_desc(cols: &[(&str, i32, i16, i16)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(cols.len() as i16).to_be_bytes());
        for (name, oid, typlen, format) in cols {
            out.extend_from_slice(name.as_bytes());
            out.push(0);
            out.extend_from_slice(&0i32.to_be_bytes()); // table oid
            out.extend_from_slice(&0i16.to_be_bytes()); // attnum
            out.extend_from_slice(&oid.to_be_bytes());
            out.extend_from_slice(&typlen.to_be_bytes());
            out.extend_from_slice(&(-1i32).to_be_bytes()); // typmod
            out.extend_from_slice(&format.to_be_bytes());
        }
        out
    }

    fn build_data_row(fields: &[Option<&[u8]>]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(fields.len() as i16).to_be_bytes());
        for f in fields {
            match f {
                Some(bytes) => {
                    out.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
                    out.extend_from_slice(bytes);
                }
                None => out.extend_from_slice(&(-1i32).to_be_bytes()),
            }
        }
        out
    }

    #[tokio::test]
    async fn test_postgres_wire_protocol_loopback_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for conn_idx in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();

                // 处理可选 SSLRequest（80877103）-> 回复 'N' 回落明文
                let first_len = read_be_u32(&mut sock).await;
                let code = read_be_u32(&mut sock).await;
                if first_len == 8 && code == 80_877_103 {
                    sock.write_u8(b'N').await.unwrap();
                    let startup_len = read_be_u32(&mut sock).await as usize;
                    let mut rest = vec![0u8; startup_len - 4];
                    sock.read_exact(&mut rest).await.unwrap();
                } else {
                    let mut rest = vec![0u8; first_len as usize - 8];
                    sock.read_exact(&mut rest).await.unwrap();
                }

                // AuthenticationOk + ReadyForQuery
                write_pg_msg(&mut sock, b'R', &0i32.to_be_bytes()).await;
                write_pg_msg(&mut sock, b'Z', b"I").await;

                // 读取客户端 Extended Query 消息直到 Sync('S')
                let mut seen_sync = false;
                while !seen_sync {
                    let Ok(tag) = sock.read_u8().await else {
                        break;
                    };
                    let len = read_be_u32(&mut sock).await as usize;
                    let mut body = vec![0u8; len - 4];
                    sock.read_exact(&mut body).await.unwrap();
                    if tag == b'S' {
                        seen_sync = true;
                    }
                }

                if conn_idx == 0 {
                    // 响应 test_connection 的 SELECT version()
                    write_pg_msg(&mut sock, b'1', &[]).await; // ParseComplete
                    write_pg_msg(&mut sock, b't', &0i16.to_be_bytes()).await; // ParameterDescription
                    write_pg_msg(&mut sock, b'T', &build_row_desc(&[("version", 25, -1, 0)])).await;
                    write_pg_msg(&mut sock, b'Z', b"I").await;

                    // 第二轮 Bind/Execute/Sync
                    let mut done = false;
                    while !done {
                        let tag = sock.read_u8().await.unwrap();
                        let len = read_be_u32(&mut sock).await as usize;
                        let mut body = vec![0u8; len - 4];
                        sock.read_exact(&mut body).await.unwrap();
                        if tag == b'S' {
                            done = true;
                        }
                    }
                    write_pg_msg(&mut sock, b'2', &[]).await; // BindComplete
                    write_pg_msg(
                        &mut sock,
                        b'D',
                        &build_data_row(&[Some(b"PostgreSQL 17.2 (OxiHelm Mock)")]),
                    )
                    .await;
                    write_pg_msg(&mut sock, b'C', b"SELECT 1\0").await;
                    write_pg_msg(&mut sock, b'Z', b"I").await;
                } else {
                    // 响应 execute_query 的多类型二进制结果行
                    write_pg_msg(&mut sock, b'1', &[]).await;
                    write_pg_msg(&mut sock, b't', &0i16.to_be_bytes()).await;
                    write_pg_msg(
                        &mut sock,
                        b'T',
                        &build_row_desc(&[
                            ("id", 23, 4, 0),
                            ("big_id", 20, 8, 0),
                            ("ok", 16, 1, 0),
                            ("note", 25, -1, 0),
                            ("timetz", 1266, 12, 0),
                            ("interval", 1186, 16, 0),
                            ("inet", 869, -1, 0),
                            ("cidr", 650, -1, 0),
                            ("tags", 1009, -1, 0),
                            ("nums", 1007, -1, 0),
                            ("tstz", 1184, 8, 0),
                        ]),
                    )
                    .await;
                    write_pg_msg(&mut sock, b'Z', b"I").await;

                    let mut done = false;
                    while !done {
                        let tag = sock.read_u8().await.unwrap();
                        let len = read_be_u32(&mut sock).await as usize;
                        let mut body = vec![0u8; len - 4];
                        sock.read_exact(&mut body).await.unwrap();
                        if tag == b'S' {
                            done = true;
                        }
                    }
                    write_pg_msg(&mut sock, b'2', &[]).await;
                    let big = 1_864_293_847_261_923_456_i64.to_be_bytes();
                    let mut timetz = Vec::new();
                    timetz.extend_from_slice(
                        &((12 * 3600 + 30 * 60 + 45) * 1_000_000i64 + 500_000).to_be_bytes(),
                    );
                    timetz.extend_from_slice(&(-28_800i32).to_be_bytes());
                    let mut interval = Vec::new();
                    interval.extend_from_slice(
                        &((4 * 3600 + 5 * 60 + 6) * 1_000_000i64 + 789_000).to_be_bytes(),
                    );
                    interval.extend_from_slice(&3i32.to_be_bytes());
                    interval.extend_from_slice(&14i32.to_be_bytes());
                    let inet = [2u8, 24, 0, 4, 192, 168, 1, 10];
                    let cidr = [2u8, 24, 0, 4, 10, 0, 0, 0];
                    // text[] = ['a', NULL]
                    let mut tags = Vec::new();
                    tags.extend_from_slice(&1i32.to_be_bytes());
                    tags.extend_from_slice(&1i32.to_be_bytes());
                    tags.extend_from_slice(&25u32.to_be_bytes());
                    tags.extend_from_slice(&2i32.to_be_bytes());
                    tags.extend_from_slice(&1i32.to_be_bytes());
                    tags.extend_from_slice(&1i32.to_be_bytes());
                    tags.push(b'a');
                    tags.extend_from_slice(&(-1i32).to_be_bytes());
                    // int4[] = [1, 2, 3]
                    let mut nums = Vec::new();
                    nums.extend_from_slice(&1i32.to_be_bytes());
                    nums.extend_from_slice(&0i32.to_be_bytes());
                    nums.extend_from_slice(&23u32.to_be_bytes());
                    nums.extend_from_slice(&3i32.to_be_bytes());
                    nums.extend_from_slice(&1i32.to_be_bytes());
                    for n in 1i32..=3 {
                        nums.extend_from_slice(&4i32.to_be_bytes());
                        nums.extend_from_slice(&n.to_be_bytes());
                    }
                    let tstz = 0i64.to_be_bytes();
                    write_pg_msg(
                        &mut sock,
                        b'D',
                        &build_data_row(&[
                            Some(&42i32.to_be_bytes()),
                            Some(&big),
                            Some(&[1u8]),
                            None,
                            Some(&timetz),
                            Some(&interval),
                            Some(&inet),
                            Some(&cidr),
                            Some(&tags),
                            Some(&nums),
                            Some(&tstz),
                        ]),
                    )
                    .await;
                    write_pg_msg(&mut sock, b'C', b"SELECT 1\0").await;
                    write_pg_msg(&mut sock, b'Z', b"I").await;
                }
            }
        });

        let conn = ConnectionSummary {
            id: "pg-mock".to_string(),
            name: "本地Mock PG".to_string(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: addr.port(),
            username: Some("postgres".to_string()),
            database: Some("app".to_string()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };

        let ping = test_connection(&conn, None).await.unwrap();
        assert!(ping.ok);
        assert!(ping.server_version.contains("PostgreSQL 17.2"));

        let res = execute_query(&conn, None, None, "SELECT id, big_id, ok, note FROM demo")
            .await
            .unwrap();
        assert_eq!(
            res.columns,
            vec![
                "id".to_string(),
                "big_id".to_string(),
                "ok".to_string(),
                "note".to_string(),
                "timetz".to_string(),
                "interval".to_string(),
                "inet".to_string(),
                "cidr".to_string(),
                "tags".to_string(),
                "nums".to_string(),
                "tstz".to_string(),
            ]
        );
        assert_eq!(res.rows.len(), 1);
        assert_eq!(res.rows[0][0], json!(42));
        assert_eq!(res.rows[0][1], json!("1864293847261923456"));
        assert_eq!(res.rows[0][2], json!(true));
        assert!(res.rows[0][3].is_null());
        assert_eq!(res.rows[0][4], json!("12:30:45.500+08:00"));
        assert_eq!(res.rows[0][5], json!("1 year 2 mons 3 days 04:05:06.789"));
        assert_eq!(res.rows[0][6], json!("192.168.1.10/24"));
        assert_eq!(res.rows[0][7], json!("10.0.0.0/24"));
        assert_eq!(res.rows[0][8], json!(["a", null]));
        assert_eq!(res.rows[0][9], json!([1, 2, 3]));
        assert_eq!(res.rows[0][10], json!("2000-01-01T00:00:00+00:00"));

        // 驱动 1-based 错误位置保留在消息中（前端 sqlErrorLocation 解析 `位置: N`）
        let original = tokio_postgres::error::ErrorPosition::Original(18);
        assert_eq!(
            format_pg_error_message("42601", "syntax error", None, Some(&original)),
            "[42601] syntax error（位置: 18）"
        );
        assert_eq!(
            format_pg_error_message(
                "23505",
                "duplicate key",
                Some("Key (id)=(1)"),
                Some(&original)
            ),
            "[23505] duplicate key（Key (id)=(1)）（位置: 18）"
        );
        let internal = tokio_postgres::error::ErrorPosition::Internal {
            position: 7,
            query: "SELECT 1".to_string(),
        };
        assert_eq!(
            format_pg_error_message("42601", "syntax error", None, Some(&internal)),
            "[42601] syntax error"
        );
        assert_eq!(
            format_pg_error_message("42P01", "relation does not exist", None, None),
            "[42P01] relation does not exist"
        );

        server.await.unwrap();
    }
}
