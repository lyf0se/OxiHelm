//! SQL 转储快照会话内的元数据读取（迭代 C 审查修复 #9）。
//!
//! 表清单与每张表的结构（列 / 主键 / 索引 / DDL）全部复用 [`DumpConn`] 的**同一连接/快照会话**，
//! 避免「快照连接导出数据 + 独立连接读取结构」造成的跨快照不一致。

mod mssql;
mod mysql;
mod oracle;
mod pg;
mod sqlite;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbTableNode, DbTableStructure, OxiError, OxiResult,
};

use crate::sql_dump::DumpCell;
use crate::sql_dump_conn::DumpConn;

pub(super) fn text_cell(row: &[DumpCell], idx: usize) -> Option<String> {
    match row.get(idx) {
        Some(DumpCell::Text(s)) | Some(DumpCell::Int(s)) | Some(DumpCell::Float(s)) => {
            Some(s.clone())
        }
        Some(DumpCell::Bool(b)) => Some(b.to_string()),
        _ => None,
    }
}

pub(super) fn int_cell(row: &[DumpCell], idx: usize) -> Option<i64> {
    match row.get(idx) {
        Some(DumpCell::Int(s)) | Some(DumpCell::Text(s)) => s.trim().parse::<i64>().ok(),
        Some(DumpCell::Float(s)) => s.trim().parse::<f64>().ok().map(|f| f as i64),
        Some(DumpCell::Bool(b)) => Some(i64::from(*b)),
        _ => None,
    }
}

pub(super) fn bool_cell(row: &[DumpCell], idx: usize) -> bool {
    match row.get(idx) {
        Some(DumpCell::Bool(b)) => *b,
        Some(DumpCell::Int(s)) => s.trim() != "0",
        Some(DumpCell::Text(s)) => {
            matches!(
                s.trim().to_ascii_lowercase().as_str(),
                "1" | "t" | "true" | "yes"
            )
        }
        _ => false,
    }
}

/// 单引号字符串字面量转义（元数据查询内联安全的 schema/表名）。
pub(super) fn sql_lit(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "''"))
}

pub(super) fn quote(kind: ConnectionKind, ident: &str) -> String {
    crate::sql_dump::quote_ident(kind, ident)
}

/// 在同一转储会话内读取表清单（仅基表，返回与既有 `list_database_tables` 一致的显示名）。
pub(crate) async fn list_tables(
    conn: &mut DumpConn,
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
) -> OxiResult<Vec<String>> {
    let kind = conn_info.kind;
    match kind {
        ConnectionKind::Sqlite => {
            let page = conn
                .fetch_page(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                )
                .await?;
            Ok(page.rows.iter().filter_map(|r| text_cell(r, 0)).collect())
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let db_name = resolve_mysql_db(conn, conn_info, db_opt).await?;
            let page = conn
                .fetch_page(&format!(
                    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
                    sql_lit(&db_name)
                ))
                .await?;
            Ok(page.rows.iter().filter_map(|r| text_cell(r, 0)).collect())
        }
        ConnectionKind::Postgres => {
            let page = conn
                .fetch_page(
                    "SELECT n.nspname, c.relname FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                     WHERE c.relkind IN ('r', 'p') \
                       AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
                       AND n.nspname NOT LIKE 'pg_toast%' \
                     ORDER BY n.nspname ASC, c.relname ASC",
                )
                .await?;
            Ok(page
                .rows
                .iter()
                .filter_map(|r| {
                    let schema = text_cell(r, 0)?;
                    let name = text_cell(r, 1)?;
                    if schema == "public" || schema == "dbo" {
                        Some(name)
                    } else {
                        Some(format!("{schema}.{name}"))
                    }
                })
                .collect())
        }
        ConnectionKind::Sqlserver => {
            let page = conn
                .fetch_page(
                    "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME",
                )
                .await?;
            Ok(page
                .rows
                .iter()
                .filter_map(|r| {
                    let schema = text_cell(r, 0).unwrap_or_else(|| "dbo".into());
                    let name = text_cell(r, 1)?;
                    let raw_type = text_cell(r, 2).unwrap_or_else(|| "BASE TABLE".into());
                    if raw_type.to_uppercase().contains("VIEW") {
                        return None;
                    }
                    if schema.eq_ignore_ascii_case("dbo") {
                        Some(name)
                    } else {
                        Some(format!("{schema}.{name}"))
                    }
                })
                .collect())
        }
        ConnectionKind::Oracle => oracle::list_oracle_tables(conn, db_opt).await,
        ConnectionKind::Clickhouse => {
            // ClickHouse 无跨语句事务快照；沿用既有元数据通道
            let tables =
                crate::list_database_tables(conn_info, secret, db_opt.unwrap_or("default")).await?;
            Ok(tables
                .into_iter()
                .filter(|t: &DbTableNode| t.table_type.eq_ignore_ascii_case("TABLE"))
                .map(|t| t.name)
                .collect())
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持 SQL 转储导出"
        ))),
    }
}

pub(super) async fn resolve_mysql_db(
    conn: &mut DumpConn,
    conn_info: &ConnectionSummary,
    db_opt: Option<&str>,
) -> OxiResult<String> {
    if let Some(d) = db_opt.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(d.to_string());
    }
    if let Some(d) = conn_info
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(d.to_string());
    }
    let page = conn
        .fetch_page("SELECT DATABASE() AS current_db")
        .await
        .ok();
    page.and_then(|p| p.rows.first().and_then(|r| text_cell(r, 0)))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| OxiError::Validation("未指定目标数据库名".into()))
}

/// 在同一转储会话内读取表结构（列 / 主键 / 索引 / DDL）。
pub(crate) async fn fetch_table_structure(
    conn: &mut DumpConn,
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    match conn_info.kind {
        ConnectionKind::Sqlite => match conn {
            DumpConn::Sqlite(sqlite) => sqlite::sqlite_structure(sqlite, db_opt, table),
            _ => Err(OxiError::Execution("SQLite 转储会话类型不匹配".into())),
        },
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::mysql_structure(conn, conn_info, db_opt, table).await
        }
        ConnectionKind::Postgres => pg::pg_structure(conn, db_opt, table).await,
        ConnectionKind::Sqlserver => mssql::mssql_structure(conn, conn_info, db_opt, table).await,
        ConnectionKind::Oracle => match conn {
            DumpConn::Oracle(oracle) => oracle::oracle_structure(oracle, db_opt, table).await,
            _ => Err(OxiError::Execution("Oracle 转储会话类型不匹配".into())),
        },
        ConnectionKind::Clickhouse => {
            // CH 无快照事务，元数据结构沿用既有 HTTP 通道
            crate::clickhouse::fetch_table_structure(conn_info, secret, db_opt, table).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持 SQL 转储导出"
        ))),
    }
}
