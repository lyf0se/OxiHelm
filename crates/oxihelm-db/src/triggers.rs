//! 表触发器元数据读取（供表设计器「触发器」页签展示）。
//!
//! 覆盖 PostgreSQL / MySQL·MariaDB / SQLite / SQL Server / Oracle；ClickHouse 无触发器返回空列表。
//! 所有 SQL 拼接前均先做标识符白名单校验或字面量转义，杜绝注入。

use oxihelm_types::{ConnectionKind, ConnectionSummary, DbTriggerMeta, OxiError, OxiResult};

/// 校验点分标识符路径（库/schema + 表名）：仅拒绝空值、NUL/控制字符与首尾点号，
/// 允许连字符、中文等合法标识符字符（后续 SQL 均通过引用/字面量转义或绑定参数下发）。
fn validate_ident_path(raw: &str, label: &str) -> OxiResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation(format!("{label}不能为空")));
    }
    if trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(OxiError::Validation(format!(
            "非法的{label}标识符：{trimmed}"
        )));
    }
    Ok(trimmed.to_owned())
}

fn sql_string_literal(raw: &str) -> String {
    format!("'{}'", raw.trim().replace('\'', "''"))
}

fn split_schema_table<'a>(table: &'a str, default_schema: &'a str) -> (&'a str, &'a str) {
    match table.trim().split_once('.') {
        Some((schema, name)) if !schema.trim().is_empty() && !name.trim().is_empty() => {
            (schema.trim(), name.trim())
        }
        _ => (default_schema, table.trim()),
    }
}

/// 从触发器 DDL 文本中解析触发时机与事件（用于 PostgreSQL / SQLite）。
pub fn parse_trigger_timing_event(definition: &str) -> (String, String) {
    let upper = definition.to_ascii_uppercase();
    let timing = if upper.contains("INSTEAD OF") {
        "INSTEAD OF"
    } else if upper.contains("BEFORE") {
        "BEFORE"
    } else if upper.contains("AFTER") {
        "AFTER"
    } else {
        ""
    };
    let head_end = upper.find(" ON ").unwrap_or(upper.len());
    let head = &upper[..head_end.min(upper.len())];
    let mut events: Vec<(usize, &str)> = Vec::new();
    for keyword in ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] {
        if let Some(pos) = head.find(keyword) {
            events.push((pos, keyword));
        }
    }
    events.sort_by_key(|(pos, _)| *pos);
    let event = events
        .into_iter()
        .map(|(_, kw)| kw)
        .collect::<Vec<_>>()
        .join(" OR ");
    (timing.to_owned(), event)
}

async fn list_postgres(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<Vec<DbTriggerMeta>> {
    let raw_table = validate_ident_path(table, "表名")?;
    let (schema, relname) = split_schema_table(&raw_table, "public");
    let client = crate::postgres::open_client(conn_info, password, database).await?;
    let rows = client
        .query(
            "SELECT t.tgname, pg_get_triggerdef(t.oid)
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
             ORDER BY t.tgname",
            &[&schema, &relname],
        )
        .await
        .map_err(|e| OxiError::Execution(format!("读取 PostgreSQL 触发器失败: {e}")))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let name: String = row.try_get(0).unwrap_or_default();
        let definition: String = row.try_get(1).unwrap_or_default();
        let (timing, event) = parse_trigger_timing_event(&definition);
        out.push(DbTriggerMeta {
            name,
            timing,
            event,
            table: raw_table.clone(),
            definition,
        });
    }
    Ok(out)
}

async fn list_mysql(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<Vec<DbTriggerMeta>> {
    let raw_table = validate_ident_path(table, "表名")?;
    let explicit_schema = database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let (table_schema, table_name) = match raw_table.split_once('.') {
        Some((s, t)) => (Some(s.to_owned()), t.to_owned()),
        None => (explicit_schema.map(str::to_owned), raw_table.clone()),
    };
    let schema_expr = match &table_schema {
        Some(schema) => sql_string_literal(schema),
        None => "DATABASE()".to_owned(),
    };
    let sql = format!(
        "SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT \
         FROM information_schema.TRIGGERS \
         WHERE EVENT_OBJECT_SCHEMA = {schema_expr} AND EVENT_OBJECT_TABLE = {} \
         ORDER BY TRIGGER_NAME",
        sql_string_literal(&table_name)
    );
    let res = crate::execute_sql(conn_info, password, database, &sql).await?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in res.rows {
        let cell = |idx: usize| -> String {
            row.get(idx)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_owned()
        };
        let name = cell(0);
        if name.is_empty() {
            continue;
        }
        let timing = cell(1);
        let event = cell(2);
        let statement = cell(3);
        let qname = crate::dialect::quote_ident(conn_info.kind, &name);
        let qtable = crate::dialect::quote_ident(conn_info.kind, &table_name);
        let qualified_table = match table_schema.as_deref() {
            Some(schema) => format!(
                "{}.{}",
                crate::dialect::quote_ident(conn_info.kind, schema),
                qtable
            ),
            None => qtable,
        };
        let definition = format!(
            "CREATE TRIGGER {qname} {timing} {event} ON {qualified_table} FOR EACH ROW {statement};"
        );
        let table_display = match table_schema.as_deref() {
            Some(schema) => format!("{schema}.{table_name}"),
            None => table_name.clone(),
        };
        out.push(DbTriggerMeta {
            name,
            timing,
            event,
            table: table_display,
            definition,
        });
    }
    Ok(out)
}

async fn list_sqlite(conn_info: &ConnectionSummary, table: &str) -> OxiResult<Vec<DbTriggerMeta>> {
    let path = conn_info.host.trim().to_owned();
    let raw_table = table.trim().to_owned();
    if raw_table.is_empty() {
        return Err(OxiError::Validation("表名不能为空".into()));
    }
    let table_name = raw_table
        .split_once('.')
        .map(|(_, t)| t.to_owned())
        .unwrap_or_else(|| raw_table.clone());
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(&path)
            .map_err(|e| OxiError::Execution(format!("打开 SQLite 文件失败 ({path}): {e}")))?;
        let mut stmt = conn
            .prepare(
                "SELECT name, COALESCE(sql, '') FROM sqlite_master \
                 WHERE type = 'trigger' AND tbl_name = ?1 ORDER BY name",
            )
            .map_err(|e| OxiError::Execution(format!("读取 SQLite 触发器失败: {e}")))?;
        let rows = stmt
            .query_map([&table_name], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| OxiError::Execution(format!("读取 SQLite 触发器失败: {e}")))?;
        let mut out = Vec::new();
        for item in rows {
            let (name, definition) =
                item.map_err(|e| OxiError::Execution(format!("解析 SQLite 触发器失败: {e}")))?;
            let (timing, event) = parse_trigger_timing_event(&definition);
            out.push(DbTriggerMeta {
                name,
                timing,
                event,
                table: table_name.clone(),
                definition,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| OxiError::Execution(format!("SQLite 触发器查询任务异常: {e}")))?
}

async fn list_sqlserver(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<Vec<DbTriggerMeta>> {
    let raw_table = validate_ident_path(table, "表名")?;
    let (schema, table_name) = split_schema_table(&raw_table, "dbo");
    let mut client = crate::sqlserver::open_client(conn_info, password, database).await?;
    let object_name = format!(
        "{}.{}",
        crate::dialect::quote_ident(ConnectionKind::Sqlserver, schema),
        crate::dialect::quote_ident(ConnectionKind::Sqlserver, table_name)
    )
    .replace('\'', "''");
    let sql = format!(
        "SELECT tr.name, te.type_desc, tr.is_instead_of_trigger, OBJECT_DEFINITION(tr.object_id) \
         FROM sys.triggers tr \
         JOIN sys.trigger_events te ON te.object_id = tr.object_id \
         WHERE tr.parent_id = OBJECT_ID(N'{object_name}') \
         ORDER BY tr.name, te.type_desc"
    );
    let rows = client
        .simple_query(&sql)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 触发器失败: {e}")))?
        .into_first_result()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 触发器失败: {e}")))?;
    let mut out: Vec<DbTriggerMeta> = Vec::new();
    for row in rows {
        let name = row.get::<&str, _>(0).unwrap_or("").trim().to_owned();
        if name.is_empty() {
            continue;
        }
        let event = row.get::<&str, _>(1).unwrap_or("").trim().to_owned();
        let instead_of = row.get::<bool, _>(2).unwrap_or(false);
        let definition = row
            .get::<&str, _>(3)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_owned();
        let timing = if instead_of { "INSTEAD OF" } else { "AFTER" }.to_owned();
        if let Some(existing) = out.iter_mut().find(|t| t.name == name) {
            if !event.is_empty() && !existing.event.split(" OR ").any(|e| e == event) {
                existing.event.push_str(" OR ");
                existing.event.push_str(&event);
            }
            if existing.definition.is_empty() && !definition.is_empty() {
                existing.definition = definition;
            }
        } else {
            out.push(DbTriggerMeta {
                name,
                timing,
                event,
                table: raw_table.clone(),
                definition,
            });
        }
    }
    Ok(out)
}

/// 解析 Oracle `ALL_TRIGGERS.TRIGGER_TYPE`（如 `BEFORE EACH ROW` / `AFTER STATEMENT` / `INSTEAD OF EACH ROW`）
/// 为 `(timing, per_row)`，避免把整段 `TRIGGER_TYPE` 直接拼进 `CREATE TRIGGER` 造成非法 DDL。
pub fn oracle_trigger_timing(trigger_type: &str) -> (String, bool) {
    let upper = trigger_type.to_ascii_uppercase();
    let per_row = upper.contains("EACH ROW");
    let timing = if upper.contains("INSTEAD OF") {
        "INSTEAD OF"
    } else if upper.contains("BEFORE") {
        "BEFORE"
    } else if upper.contains("AFTER") {
        "AFTER"
    } else {
        upper
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_end_matches(',')
    };
    (timing.to_string(), per_row)
}

async fn list_oracle(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<Vec<DbTriggerMeta>> {
    let raw_table = validate_ident_path(table, "表名")?;
    let (owner_opt, table_name) = match raw_table.split_once('.') {
        Some((owner, name)) => (
            Some(crate::oracle_meta::sanitize_owner(owner)?),
            crate::oracle_meta::sanitize_table(name)?,
        ),
        None => (
            database
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(crate::oracle_meta::sanitize_owner)
                .transpose()?,
            crate::oracle_meta::sanitize_table(&raw_table)?,
        ),
    };
    let owner_expr = match &owner_opt {
        Some(owner) => sql_string_literal(owner),
        None => "USER".to_owned(),
    };
    let sql = format!(
        "SELECT TRIGGER_NAME, TRIGGER_TYPE, TRIGGERING_EVENT, TRIGGER_BODY \
         FROM ALL_TRIGGERS WHERE OWNER = {owner_expr} AND TABLE_NAME = {} \
         ORDER BY TRIGGER_NAME",
        sql_string_literal(&table_name)
    );
    let res = crate::execute_sql(conn_info, password, None, &sql).await?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in res.rows {
        let cell = |idx: usize| -> String {
            row.get(idx)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_owned()
        };
        let name = cell(0);
        if name.is_empty() {
            continue;
        }
        let trigger_type = cell(1);
        let event = cell(2);
        let body = cell(3);
        let (timing, per_row) = oracle_trigger_timing(&trigger_type);
        let qualified_table = match owner_opt.as_deref() {
            Some(owner) => format!("\"{owner}\".\"{table_name}\""),
            None => format!("\"{table_name}\""),
        };
        let row_clause = if per_row { " FOR EACH ROW" } else { "" };
        let definition = format!(
            "CREATE OR REPLACE TRIGGER \"{name}\" {timing} {event} ON {qualified_table}{row_clause}\n{body}"
        );
        let table_display = match owner_opt.as_deref() {
            Some(owner) => format!("{owner}.{table_name}"),
            None => table_name.clone(),
        };
        out.push(DbTriggerMeta {
            name,
            timing,
            event,
            table: table_display,
            definition,
        });
    }
    Ok(out)
}

/// 读取指定表的触发器列表。
pub async fn list_table_triggers(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<Vec<DbTriggerMeta>> {
    match conn_info.kind {
        ConnectionKind::Postgres => list_postgres(conn_info, password, database, table).await,
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            list_mysql(conn_info, password, database, table).await
        }
        ConnectionKind::Sqlite => list_sqlite(conn_info, table).await,
        ConnectionKind::Sqlserver => list_sqlserver(conn_info, password, database, table).await,
        ConnectionKind::Oracle => list_oracle(conn_info, password, database, table).await,
        ConnectionKind::Clickhouse => Ok(Vec::new()),
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持触发器元数据读取"
        ))),
    }
}

#[cfg(test)]
#[path = "tests/triggers_tests.rs"]
mod tests;
