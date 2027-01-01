//! SQL 转储的驱动层原始行抓取（SQLite / MySQL / PostgreSQL / SQL Server / ClickHouse / Oracle）。

use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use crate::sql_dump::DumpCell;

/// MySQL 协议中二进制字符集编号（BLOB / BINARY / VARBINARY 等）。
const MYSQL_BINARY_CHARSET: u16 = 63;

fn dump_cell_from_json(value: &JsonValue) -> DumpCell {
    match value {
        JsonValue::Null => DumpCell::Null,
        JsonValue::Bool(b) => DumpCell::Bool(*b),
        JsonValue::Number(n) => {
            if n.is_i64() || n.is_u64() {
                DumpCell::Int(n.to_string())
            } else {
                DumpCell::Float(n.to_string())
            }
        }
        JsonValue::String(s) => DumpCell::Text(s.clone()),
        other => DumpCell::Text(other.to_string()),
    }
}

pub(crate) struct DumpPage {
    pub(crate) columns: Vec<String>,
    pub(crate) rows: Vec<Vec<DumpCell>>,
}

/// 驱动层转储连接（导出期间复用单连接，MySQL/PG 处于只读快照事务中）。
pub(crate) enum DumpConn {
    Sqlite(rusqlite::Connection),
    Mysql(mysql_async::Conn),
    Pg(tokio_postgres::Client),
    Mssql(Box<crate::sqlserver::MssqlClient>),
    ClickHouse {
        client: reqwest::Client,
        base_url: String,
        headers: reqwest::header::HeaderMap,
    },
    Oracle(Box<oracle_rs::Connection>),
}

impl DumpConn {
    pub(crate) async fn open(
        conn_info: &ConnectionSummary,
        password: Option<&str>,
        db_opt: Option<&str>,
    ) -> OxiResult<Self> {
        match conn_info.kind {
            ConnectionKind::Sqlite => {
                let path = conn_info.host.trim().to_string();
                let snapshot_sql = crate::sql_dump::snapshot_begin_sql(ConnectionKind::Sqlite)
                    .ok_or_else(|| OxiError::Execution("缺少 SQLite 导出快照语句".into()))?
                    .to_string();
                let conn = tokio::task::spawn_blocking(move || {
                    let c = rusqlite::Connection::open(&path).map_err(|e| {
                        OxiError::Execution(format!("打开 SQLite 失败 ({path}): {e}"))
                    })?;
                    c.execute_batch(&format!("{snapshot_sql};")).map_err(|e| {
                        OxiError::Execution(format!("开启 SQLite 导出快照失败: {e}"))
                    })?;
                    Ok::<_, OxiError>(c)
                })
                .await
                .map_err(|e| OxiError::Execution(format!("SQLite 导出任务异常: {e}")))??;
                Ok(Self::Sqlite(conn))
            }
            ConnectionKind::Mysql | ConnectionKind::Mariadb => {
                let mut conn = crate::mysql::open_conn(conn_info, password, db_opt).await?;
                // 与 sql_dump::snapshot_begin_sql 单一真相：只读一致性快照事务
                let snapshot_sql = crate::sql_dump::snapshot_begin_sql(conn_info.kind)
                    .ok_or_else(|| OxiError::Execution("缺少 MySQL 导出快照语句".into()))?;
                conn.query_drop(snapshot_sql)
                    .await
                    .map_err(|e| OxiError::Execution(format!("开启 MySQL 导出快照失败: {e}")))?;
                Ok(Self::Mysql(conn))
            }
            ConnectionKind::Postgres => {
                let client = crate::postgres::open_client(conn_info, password, db_opt).await?;
                let snapshot_sql = crate::sql_dump::snapshot_begin_sql(conn_info.kind)
                    .ok_or_else(|| OxiError::Execution("缺少 PostgreSQL 导出快照语句".into()))?;
                client.batch_execute(snapshot_sql).await.map_err(|e| {
                    OxiError::Execution(format!("开启 PostgreSQL 导出快照失败: {e}"))
                })?;
                Ok(Self::Pg(client))
            }
            ConnectionKind::Sqlserver => {
                use futures_util::TryStreamExt;
                let mut client = crate::sqlserver::open_client(conn_info, password, db_opt).await?;
                let snapshot_sql = crate::sql_dump::snapshot_begin_sql(ConnectionKind::Sqlserver)
                    .ok_or_else(|| {
                    OxiError::Execution("缺少 SQL Server 导出快照语句".into())
                })?;
                let mut stream = client.simple_query(snapshot_sql).await.map_err(|e| {
                    OxiError::Execution(format!("开启 SQL Server 导出快照失败: {e}"))
                })?;
                while stream
                    .try_next()
                    .await
                    .map_err(|e| OxiError::Execution(format!("开启 SQL Server 导出快照失败: {e}")))?
                    .is_some()
                {}
                drop(stream);
                Ok(Self::Mssql(Box::new(client)))
            }
            ConnectionKind::Clickhouse => {
                let (client, base_url) =
                    crate::managed_pools::clickhouse_client_and_url(conn_info)?;
                let headers = crate::clickhouse::build_auth_headers(conn_info, password, db_opt);
                Ok(Self::ClickHouse {
                    client,
                    base_url,
                    headers,
                })
            }
            ConnectionKind::Oracle => {
                let conn = crate::oracle_driver::open_conn(conn_info, password).await?;
                let snapshot_sql = crate::sql_dump::snapshot_begin_sql(ConnectionKind::Oracle)
                    .ok_or_else(|| OxiError::Execution("缺少 Oracle 导出快照语句".into()))?;
                conn.execute(snapshot_sql, &[])
                    .await
                    .map_err(|e| OxiError::Execution(format!("开启 Oracle 导出快照失败: {e}")))?;
                Ok(Self::Oracle(Box::new(conn)))
            }
            other => Err(OxiError::NotImplemented(format!(
                "{other:?} 暂不支持 SQL 转储导出"
            ))),
        }
    }

    pub(crate) async fn fetch_page(&mut self, page_sql: &str) -> OxiResult<DumpPage> {
        match self {
            Self::Sqlite(conn) => {
                let sql_owned = page_sql.to_string();
                let conn_ref = &*conn;
                // rusqlite Connection 非 Sync，这里在同一异步任务内短临界执行查询
                let columns: Vec<String> = {
                    let stmt = conn_ref.prepare(&sql_owned).map_err(|e| {
                        OxiError::Execution(format!("SQLite 导出分页准备失败: {e}"))
                    })?;
                    stmt.column_names().map(str::to_owned).collect()
                };
                let mut stmt = conn_ref
                    .prepare(&sql_owned)
                    .map_err(|e| OxiError::Execution(format!("SQLite 导出分页准备失败: {e}")))?;
                let col_count = stmt.column_count();
                let mut cur = stmt
                    .query([])
                    .map_err(|e| OxiError::Execution(format!("SQLite 导出分页查询失败: {e}")))?;
                let mut rows = Vec::new();
                while let Some(row) = cur
                    .next()
                    .map_err(|e| OxiError::Execution(format!("读取 SQLite 导出行失败: {e}")))?
                {
                    let mut vals = Vec::with_capacity(col_count);
                    for i in 0..col_count {
                        let v = row
                            .get_ref(i)
                            .map_err(|e| OxiError::Execution(format!("读取 SQLite 列失败: {e}")))?;
                        vals.push(match v {
                            rusqlite::types::ValueRef::Null => DumpCell::Null,
                            rusqlite::types::ValueRef::Integer(n) => DumpCell::Int(format!("{n}")),
                            rusqlite::types::ValueRef::Real(f) => DumpCell::Float(format!("{f}")),
                            rusqlite::types::ValueRef::Text(bytes) => {
                                DumpCell::Text(String::from_utf8_lossy(bytes).into_owned())
                            }
                            rusqlite::types::ValueRef::Blob(bytes) => {
                                DumpCell::Bytes(bytes.to_vec())
                            }
                        });
                    }
                    rows.push(vals);
                }
                Ok(DumpPage { columns, rows })
            }
            Self::Mysql(conn) => {
                let mut result = conn
                    .query_iter(page_sql)
                    .await
                    .map_err(|e| OxiError::Execution(format!("MySQL 导出分页查询失败: {e}")))?;
                let col_meta: Vec<(String, ColumnType, u16)> = result
                    .columns_ref()
                    .iter()
                    .map(|c| {
                        (
                            c.name_str().into_owned(),
                            c.column_type(),
                            c.character_set(),
                        )
                    })
                    .collect();
                let columns: Vec<String> = col_meta.iter().map(|(n, _, _)| n.clone()).collect();
                let mut rows = Vec::new();
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|e| OxiError::Execution(format!("读取 MySQL 导出行失败: {e}")))?
                {
                    let mut vals = Vec::with_capacity(col_meta.len());
                    for (i, (_, col_type, charset)) in col_meta.iter().enumerate() {
                        let v: mysql_async::Value = row.get(i).unwrap_or(mysql_async::Value::NULL);
                        vals.push(mysql_value_to_dump_cell(v, *col_type, *charset));
                    }
                    rows.push(vals);
                }
                Ok(DumpPage { columns, rows })
            }
            Self::Pg(client) => {
                let stmt = client.prepare(page_sql).await.map_err(|e| {
                    OxiError::Execution(format!("PostgreSQL 导出分页准备失败: {e}"))
                })?;
                let columns: Vec<String> = stmt
                    .columns()
                    .iter()
                    .map(|c| c.name().to_string())
                    .collect();
                let rows_raw = client.query(&stmt, &[]).await.map_err(|e| {
                    OxiError::Execution(format!("PostgreSQL 导出分页查询失败: {e}"))
                })?;
                let col_types: Vec<tokio_postgres::types::Type> =
                    stmt.columns().iter().map(|c| c.type_().clone()).collect();
                let mut rows = Vec::with_capacity(rows_raw.len());
                for row in &rows_raw {
                    let mut vals = Vec::with_capacity(columns.len());
                    for (i, ty) in col_types.iter().enumerate() {
                        if *ty == tokio_postgres::types::Type::BYTEA {
                            match row.try_get::<usize, Option<Vec<u8>>>(i) {
                                Ok(Some(bytes)) => vals.push(DumpCell::Bytes(bytes)),
                                Ok(None) => vals.push(DumpCell::Null),
                                Err(_) => vals.push(DumpCell::Null),
                            }
                        } else {
                            vals.push(dump_cell_from_json(&crate::postgres::pg_cell_to_json(
                                row, i, ty,
                            )));
                        }
                    }
                    rows.push(vals);
                }
                Ok(DumpPage { columns, rows })
            }
            Self::Mssql(client) => {
                use futures_util::TryStreamExt;
                let mut stream = client.simple_query(page_sql).await.map_err(|e| {
                    OxiError::Execution(format!("SQL Server 导出分页查询失败: {e}"))
                })?;
                let mut columns: Vec<String> = Vec::new();
                let mut rows = Vec::new();
                while let Some(item) = stream
                    .try_next()
                    .await
                    .map_err(|e| OxiError::Execution(format!("读取 SQL Server 导出行失败: {e}")))?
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
                        tiberius::QueryItem::RowsAffected(_) => {}
                        tiberius::QueryItem::Row(row) => {
                            let vals: Vec<DumpCell> = row
                                .into_iter()
                                .map(|col| match &col {
                                    tiberius::ColumnData::Binary(Some(bytes)) => {
                                        DumpCell::Bytes(bytes.to_vec())
                                    }
                                    other => dump_cell_from_json(
                                        &crate::sqlserver::tds_column_to_json(other),
                                    ),
                                })
                                .collect();
                            rows.push(vals);
                        }
                    }
                }
                Ok(DumpPage { columns, rows })
            }
            Self::ClickHouse {
                client,
                base_url,
                headers,
            } => {
                let request_sql = format!("{page_sql} FORMAT JSONCompact");
                let url = format!("{base_url}/");
                let resp = client
                    .post(&url)
                    .headers(headers.clone())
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
                let parsed: JsonValue = serde_json::from_str(&body).map_err(|e| {
                    OxiError::Execution(format!("解析 ClickHouse JSONCompact 响应失败: {e}"))
                })?;
                let columns: Vec<String> = parsed
                    .get("meta")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| {
                                m.get("name").and_then(|n| n.as_str()).map(str::to_string)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let rows: Vec<Vec<DumpCell>> = parsed
                    .get("data")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|row| match row {
                                JsonValue::Array(cells) => {
                                    cells.iter().map(dump_cell_from_json).collect()
                                }
                                other => vec![dump_cell_from_json(other)],
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(DumpPage { columns, rows })
            }
            Self::Oracle(conn) => {
                let res = conn
                    .query(page_sql, &[])
                    .await
                    .map_err(|e| OxiError::Execution(format!("Oracle 导出分页查询失败: {e}")))?;
                let columns: Vec<String> = res.columns.iter().map(|c| c.name.clone()).collect();
                let rows: Vec<Vec<DumpCell>> = res
                    .rows
                    .iter()
                    .map(|row| {
                        (0..columns.len())
                            .map(|i| match row.get(i) {
                                Some(oracle_rs::Value::Null) | None => DumpCell::Null,
                                Some(oracle_rs::Value::Bytes(bytes)) => {
                                    DumpCell::Bytes(bytes.clone())
                                }
                                Some(other) => dump_cell_from_json(
                                    &crate::oracle_driver::oracle_value_to_json(other),
                                ),
                            })
                            .collect()
                    })
                    .collect();
                Ok(DumpPage { columns, rows })
            }
        }
    }

    pub(crate) async fn finish(self) {
        let end_sql = crate::sql_dump::snapshot_end_sql;
        match self {
            Self::Mysql(mut conn) => {
                let _ = conn.query_drop(end_sql(ConnectionKind::Mysql)).await;
                let _ = conn.disconnect().await;
            }
            Self::Pg(client) => {
                let _ = client
                    .batch_execute(end_sql(ConnectionKind::Postgres))
                    .await;
            }
            Self::Sqlite(conn) => {
                let _ = conn.execute_batch(&format!("{};", end_sql(ConnectionKind::Sqlite)));
            }
            Self::Mssql(mut client) => {
                use futures_util::TryStreamExt;
                if let Ok(mut stream) = client
                    .simple_query(end_sql(ConnectionKind::Sqlserver))
                    .await
                {
                    while let Ok(Some(_)) = stream.try_next().await {}
                }
            }
            Self::Oracle(conn) => {
                let _ = conn.execute(end_sql(ConnectionKind::Oracle), &[]).await;
                let _ = conn.close().await;
            }
            _ => {}
        }
    }
}

/// 判断 MySQL 列值是否应按原始二进制处理（避免 BIT / GEOMETRY / 二进制串被有损转 UTF-8）。
fn is_mysql_binary_column(col_type: ColumnType, charset: u16) -> bool {
    match col_type {
        // BIT 与 GEOMETRY 恒为二进制负载（其字节通常不是合法 UTF-8）
        ColumnType::MYSQL_TYPE_BIT | ColumnType::MYSQL_TYPE_GEOMETRY => true,
        ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_STRING
        | ColumnType::MYSQL_TYPE_VAR_STRING => charset == MYSQL_BINARY_CHARSET,
        _ => false,
    }
}

fn mysql_value_to_dump_cell(
    value: mysql_async::Value,
    col_type: ColumnType,
    charset: u16,
) -> DumpCell {
    use mysql_async::Value as Mv;
    match value {
        Mv::NULL => DumpCell::Null,
        Mv::Bytes(bytes) => {
            if is_mysql_binary_column(col_type, charset) {
                DumpCell::Bytes(bytes)
            } else {
                DumpCell::Text(String::from_utf8_lossy(&bytes).into_owned())
            }
        }
        Mv::Int(i) => DumpCell::Int(format!("{i}")),
        Mv::UInt(u) => DumpCell::Int(format!("{u}")),
        Mv::Float(f) => DumpCell::Float(format!("{f}")),
        Mv::Double(d) => DumpCell::Float(format!("{d}")),
        Mv::Date(y, m, d, hh, mm, ss, micro) => {
            if hh == 0 && mm == 0 && ss == 0 && micro == 0 {
                DumpCell::Text(format!("{y:04}-{m:02}-{d:02}"))
            } else if micro == 0 {
                DumpCell::Text(format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}"))
            } else {
                DumpCell::Text(format!(
                    "{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}.{micro:06}"
                ))
            }
        }
        Mv::Time(neg, days, hh, mm, ss, micro) => {
            let sign = if neg { "-" } else { "" };
            let hours = u64::from(days) * 24 + u64::from(hh);
            if micro == 0 {
                DumpCell::Text(format!("{sign}{hours:02}:{mm:02}:{ss:02}"))
            } else {
                DumpCell::Text(format!("{sign}{hours:02}:{mm:02}:{ss:02}.{micro:06}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mysql_bit_geometry_and_binary_strings_stay_raw_bytes() {
        let raw = vec![0x00, 0xff, 0xfe, 0x80];
        for col_type in [
            ColumnType::MYSQL_TYPE_BIT,
            ColumnType::MYSQL_TYPE_GEOMETRY,
            ColumnType::MYSQL_TYPE_BLOB,
            ColumnType::MYSQL_TYPE_VAR_STRING,
        ] {
            assert!(is_mysql_binary_column(col_type, 63), "{col_type:?}");
            assert_eq!(
                mysql_value_to_dump_cell(
                    mysql_async::Value::Bytes(raw.clone()),
                    col_type,
                    MYSQL_BINARY_CHARSET
                ),
                DumpCell::Bytes(raw.clone()),
                "BIT/GEOMETRY/二进制串不得经 lossy UTF-8 破坏: {col_type:?}"
            );
        }
        // 普通文本列仍按 UTF-8 文本处理
        assert!(!is_mysql_binary_column(
            ColumnType::MYSQL_TYPE_VAR_STRING,
            33
        ));
        assert_eq!(
            mysql_value_to_dump_cell(
                mysql_async::Value::Bytes(b"hello".to_vec()),
                ColumnType::MYSQL_TYPE_VAR_STRING,
                33
            ),
            DumpCell::Text("hello".into())
        );
    }
}
