//! PostgreSQL 异步原生驱动（基于 `tokio-postgres` + `postgres-native-tls`，Windows 走 SChannel 零 OpenSSL/CMake）。
//!
//! 特性：
//! - 优先 TLS（`SslMode::Prefer`），本地明文开发实例自动无缝回落；
//! - Extended Query 协议完整保留列元数据（`BOOL`/`INT2`/`INT4`/`INT8` 安全范围/`FLOAT`/`JSON`/`JSONB`/`UUID`/时间/`BYTEA`）；
//! - 内置纯 Rust 二进制 PostgreSQL `NUMERIC` 解码器，完整保留金额精度与尾部 0；
//! - 多语句脚本自动降级到 Simple Query 协议返回统一结果。

use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbBatchTxResult, DbColumnMeta, DbDatabaseNode,
    DbForeignKeyMeta, DbIndexMeta, DbObjectNode, DbQueryResult, DbSchemaTree, DbTableNode,
    DbTableStructure, DbTestResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;
use tokio_postgres::{Client, SimpleQueryMessage};

/// 单次查询最大预览行数。
const MAX_PREVIEW_ROWS: usize = 2000;
pub(crate) use crate::pg_tls::open_client;
pub(crate) use crate::postgres_cells::{pg_cell_to_export_cell, pg_cell_to_json};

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
                        let mut line = format!(
                            "  {} {}",
                            crate::dialect::quote_ident(ConnectionKind::Postgres, &col.name),
                            col.data_type
                        );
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

pub(crate) fn format_pg_error(err: &tokio_postgres::Error) -> String {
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

#[cfg(test)]
#[path = "tests/postgres_tests.rs"]
mod tests;
