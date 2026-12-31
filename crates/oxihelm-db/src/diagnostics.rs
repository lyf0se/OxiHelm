//! 查询性能诊断引擎：跨引擎 EXPLAIN 执行计划树解析 + 活跃会话监控与安全终止（M2.4）。
//!
//! 支持：
//! - MySQL / MariaDB：`EXPLAIN FORMAT=JSON`（老版本自动降级传统 `EXPLAIN`）、`SHOW FULL PROCESSLIST`、`KILL [QUERY]`；
//! - PostgreSQL：`EXPLAIN (FORMAT JSON, COSTS TRUE)`、`pg_stat_activity`、`pg_cancel_backend` / `pg_terminate_backend`；
//! - ClickHouse：`system.processes`、`KILL QUERY WHERE query_id = '...'`；
//! - SQLite：`EXPLAIN QUERY PLAN` 树形重建与全表扫描/临时 B-Tree 告警。

use std::collections::{BTreeSet, HashMap};
use std::time::Instant;

use mysql_async::prelude::*;
use mysql_async::{Row as MysqlRow, Value as MysqlValue};
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbActiveSession, DbExplainNode, DbExplainResult,
    DbKillSessionResult, DbQueryResult, DbSessionListResult, OxiError, OxiResult,
};
use serde_json::Value as JsonValue;

use crate::pool::acquire_mysql_conn;

/// 触发「高估扫描行数」告警的默认阈值。
pub const HIGH_ROWS_THRESHOLD: u64 = 10_000;
/// 后端标记慢查询会话的默认持续秒数阈值。
pub const SLOW_QUERY_THRESHOLD_SECS: u64 = 5;
/// ClickHouse `max_query_id_size` 默认值，作为 query_id 长度上限。
pub const MAX_CLICKHOUSE_QUERY_ID_LEN: usize = 255;

// ===========================================================================
// 一、EXPLAIN 执行计划公共入口与 SQL 合法性守卫
// ===========================================================================

/// 对单条只读查询执行对应引擎的 `EXPLAIN` 并解析为统一树形诊断结果。
pub async fn explain_sql(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    raw_sql: &str,
) -> OxiResult<DbExplainResult> {
    let target_sql = sanitize_explain_target_sql(raw_sql)?;
    let start = Instant::now();

    match conn_info.kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let json_sql = format!("EXPLAIN FORMAT=JSON {target_sql}");
            match crate::mysql::execute_query(conn_info, secret, database, &json_sql).await {
                Ok(res) => {
                    let elapsed_ms = start.elapsed().as_millis() as u64;
                    let raw_json = extract_first_text_cell(&res).ok_or_else(|| {
                        OxiError::Execution("MySQL EXPLAIN FORMAT=JSON 未返回有效内容".to_string())
                    })?;
                    parse_mysql_explain_json(&raw_json, &json_sql, elapsed_ms)
                }
                Err(json_err) => {
                    // 极少数旧版或受限兼容网关不支持 FORMAT=JSON 时降级传统 EXPLAIN
                    let fallback_sql = format!("EXPLAIN {target_sql}");
                    let res =
                        crate::mysql::execute_query(conn_info, secret, database, &fallback_sql)
                            .await
                            .map_err(|_| json_err)?;
                    let elapsed_ms = start.elapsed().as_millis() as u64;
                    Ok(parse_mysql_explain_table(&res, &fallback_sql, elapsed_ms))
                }
            }
        }
        ConnectionKind::Postgres => {
            let explain_stmt = format!("EXPLAIN (FORMAT JSON, COSTS TRUE) {target_sql}");
            let res =
                crate::postgres::execute_query(conn_info, secret, database, &explain_stmt).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let raw_val = extract_pg_explain_json(&res)?;
            parse_postgres_explain_json(&raw_val, &explain_stmt, elapsed_ms)
        }
        ConnectionKind::Sqlite => {
            let explain_stmt = format!("EXPLAIN QUERY PLAN {target_sql}");
            let res =
                crate::sqlite::execute_query(conn_info.host.clone(), explain_stmt.clone()).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(parse_sqlite_explain_rows(&res, &explain_stmt, elapsed_ms))
        }
        ConnectionKind::Clickhouse => {
            let explain_stmt = format!("EXPLAIN PLAN {target_sql}");
            let res = crate::clickhouse::execute_query(conn_info, secret, database, &explain_stmt)
                .await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let raw_lines: Vec<String> = res
                .rows
                .iter()
                .filter_map(|r| r.first().and_then(|v| v.as_str()).map(str::to_string))
                .collect();
            let nodes: Vec<DbExplainNode> = raw_lines
                .iter()
                .enumerate()
                .map(|(i, line)| DbExplainNode {
                    id: format!("ch-{}", i + 1),
                    title: line.trim().to_string(),
                    operation: line.split_whitespace().next().unwrap_or("PLAN").to_string(),
                    table_name: None,
                    access_type: None,
                    index_name: None,
                    possible_keys: vec![],
                    estimated_rows: None,
                    estimated_cost: None,
                    filtered_pct: None,
                    filter_condition: None,
                    extra: vec![],
                    is_full_table_scan: false,
                    is_high_rows: false,
                    warnings: vec![],
                    children: vec![],
                })
                .collect();
            Ok(finalize_explain_result(
                "clickhouse",
                &explain_stmt,
                elapsed_ms,
                None,
                nodes,
                raw_lines.join("\n"),
            ))
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持 EXPLAIN 执行计划可视化"
        ))),
    }
}

/// 清理并校验待执行 `EXPLAIN` 的 SQL：
/// - 自动去除末尾分号与前置 `EXPLAIN ...` 前缀；
/// - 禁止 `EXPLAIN ANALYZE`（防止在真实库执行长查询或带副作用的 CTE）；
/// - 禁止多语句分号拼接；
/// - 仅允许只读查询语句（`SELECT` / `WITH` / `VALUES` / `TABLE`）。
pub fn sanitize_explain_target_sql(raw_sql: &str) -> OxiResult<String> {
    let mut trimmed = raw_sql.trim();
    while let Some(stripped) = trimmed.strip_suffix(';') {
        trimmed = stripped.trim_end();
    }
    if trimmed.is_empty() {
        return Err(OxiError::Validation(
            "请输入需要分析执行计划的 SQL 查询".to_string(),
        ));
    }

    if contains_top_level_semicolon(trimmed) {
        return Err(OxiError::Validation(
            "执行计划仅支持单条 SELECT / WITH 查询语句，请先选中或将光标置于单条查询上".to_string(),
        ));
    }

    // 若用户自带 EXPLAIN 前缀，自动剥离以便统一用各引擎结构化格式包装
    let body = strip_leading_comments(trimmed);
    let upper = body.to_uppercase();
    let effective = if upper.starts_with("EXPLAIN")
        && body
            .as_bytes()
            .get(7)
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'(')
    {
        strip_explain_prefix(body)?
    } else {
        trimmed
    };

    let effective_clean = strip_leading_comments(effective).trim();
    if effective_clean.is_empty() {
        return Err(OxiError::Validation(
            "EXPLAIN 后缺少待分析的查询语句".to_string(),
        ));
    }

    let first_word = effective_clean
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .to_uppercase();

    if !matches!(first_word.as_str(), "SELECT" | "WITH" | "VALUES" | "TABLE") {
        return Err(OxiError::Validation(format!(
            "为避免误触发写入或变更副作用，执行计划分析仅支持只读查询（SELECT / WITH），当前语句以 `{first_word}` 开头"
        )));
    }

    Ok(effective.trim().to_string())
}

/// 剥离用户误加的 `EXPLAIN ...` 前缀，并拦截 `ANALYZE`。
fn strip_explain_prefix(sql: &str) -> OxiResult<&str> {
    let mut rest = sql["EXPLAIN".len()..].trim_start();
    let rest_upper = rest.to_uppercase();

    // 拦截 EXPLAIN ANALYZE / EXPLAIN (ANALYZE ...)
    if rest_upper.starts_with("ANALYZE") {
        return Err(OxiError::Validation(
            "执行计划可视化采用无副作用估算模式，暂不直接运行 EXPLAIN ANALYZE；请直接传入原始 SELECT 查询".to_string(),
        ));
    }

    if rest.starts_with('(') {
        if let Some(close_idx) = rest.find(')') {
            let opts = &rest[1..close_idx].to_uppercase();
            if opts.contains("ANALYZE") {
                return Err(OxiError::Validation(
                    "执行计划可视化采用无副作用估算模式，请移除 EXPLAIN 选项中的 ANALYZE"
                        .to_string(),
                ));
            }
            rest = rest[close_idx + 1..].trim_start();
        }
    } else {
        // 剥离 QUERY PLAN / FORMAT=JSON / FORMAT = JSON / EXTENDED / PARTITIONS
        loop {
            let u = rest.to_uppercase();
            if u.starts_with("QUERY PLAN") {
                rest = rest["QUERY PLAN".len()..].trim_start();
            } else if u.starts_with("FORMAT=JSON") || u.starts_with("FORMAT=TREE") {
                rest = rest["FORMAT=JSON".len()..].trim_start();
            } else if u.starts_with("FORMAT") {
                if let Some(after_eq) = rest["FORMAT".len()..].trim_start().strip_prefix('=') {
                    let after_val = after_eq
                        .trim_start()
                        .trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
                    rest = after_val.trim_start();
                } else {
                    break;
                }
            } else if u.starts_with("EXTENDED") {
                rest = rest["EXTENDED".len()..].trim_start();
            } else if u.starts_with("PARTITIONS") {
                rest = rest["PARTITIONS".len()..].trim_start();
            } else {
                break;
            }
        }
    }

    Ok(rest)
}

/// 跳过开头的 `--` 行注释与 `/* ... */` 块注释，返回剩余正文切片。
fn strip_leading_comments(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start();
        if let Some(after) = sql.strip_prefix("--") {
            match after.find('\n') {
                Some(nl) => sql = &after[nl + 1..],
                None => return "",
            }
        } else if let Some(after) = sql.strip_prefix("/*") {
            match after.find("*/") {
                Some(end) => sql = &after[end + 2..],
                None => return "",
            }
        } else {
            return sql;
        }
    }
}

/// 检测字符串（去除末尾分号后）是否在引号/注释外部仍包含分号（多语句拼接）。
fn contains_top_level_semicolon(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0usize;
    let mut quote: Option<u8> = None;
    let mut in_line_comment = false;
    let mut in_block_comment = false;

    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied();

        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == Some(b'/') {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if let Some(q) = quote {
            if b == b'\\' && q != b'`' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                if next == Some(q) {
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }

        if b == b'-' && next == Some(b'-') {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && next == Some(b'*') {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if b == b'\'' || b == b'"' || b == b'`' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b';' {
            return true;
        }
        i += 1;
    }

    false
}

fn extract_first_text_cell(res: &DbQueryResult) -> Option<String> {
    let cell = res.rows.first()?.first()?;
    match cell {
        JsonValue::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

fn extract_pg_explain_json(res: &DbQueryResult) -> OxiResult<JsonValue> {
    if res.rows.is_empty() {
        return Err(OxiError::Execution(
            "PostgreSQL EXPLAIN 未返回结果行".to_string(),
        ));
    }
    if res.rows.len() == 1 {
        if let Some(cell) = res.rows[0].first() {
            match cell {
                JsonValue::Array(_) | JsonValue::Object(_) => return Ok(cell.clone()),
                JsonValue::String(s) => {
                    return serde_json::from_str(s).map_err(|e| {
                        OxiError::Execution(format!("解析 PostgreSQL EXPLAIN JSON 失败: {e}"))
                    });
                }
                _ => {}
            }
        }
    }
    let joined: String = res
        .rows
        .iter()
        .filter_map(|row| row.first().and_then(|v| v.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    serde_json::from_str(&joined)
        .map_err(|e| OxiError::Execution(format!("解析 PostgreSQL EXPLAIN JSON 失败: {e}")))
}

// ===========================================================================
// 二、MySQL / MariaDB EXPLAIN 解析器
// ===========================================================================

/// 解析 MySQL / MariaDB `EXPLAIN FORMAT=JSON` 输出为统一节点树。
pub fn parse_mysql_explain_json(
    raw_json: &str,
    executed_sql: &str,
    elapsed_ms: u64,
) -> OxiResult<DbExplainResult> {
    let parsed: JsonValue = serde_json::from_str(raw_json)
        .map_err(|e| OxiError::Execution(format!("解析 MySQL EXPLAIN JSON 失败: {e}")))?;
    let pretty = serde_json::to_string_pretty(&parsed).unwrap_or_else(|_| raw_json.to_string());

    let mut id_seq = 0usize;
    let mut nodes = Vec::new();
    let mut total_cost = None;

    if let Some(qb) = parsed.get("query_block") {
        total_cost = qb
            .get("cost_info")
            .and_then(|c| c.get("query_cost"))
            .and_then(json_to_f64);
        nodes.push(build_mysql_query_block_node(qb, &mut id_seq));
    } else {
        nodes.push(DbExplainNode {
            id: next_id(&mut id_seq),
            title: "MySQL Query Plan".to_string(),
            operation: "PLAN".to_string(),
            table_name: None,
            access_type: None,
            index_name: None,
            possible_keys: vec![],
            estimated_rows: None,
            estimated_cost: None,
            filtered_pct: None,
            filter_condition: None,
            extra: vec![],
            is_full_table_scan: false,
            is_high_rows: false,
            warnings: vec![],
            children: vec![],
        });
    }

    Ok(finalize_explain_result(
        "mysql",
        executed_sql,
        elapsed_ms,
        total_cost,
        nodes,
        pretty,
    ))
}

fn build_mysql_query_block_node(qb: &JsonValue, id_seq: &mut usize) -> DbExplainNode {
    let select_id = qb
        .get("select_id")
        .and_then(json_to_u64)
        .map(|n| format!(" #{n}"))
        .unwrap_or_default();
    let query_cost = qb
        .get("cost_info")
        .and_then(|c| c.get("query_cost"))
        .and_then(json_to_f64);

    let mut children = Vec::new();
    collect_mysql_children(qb, &mut children, id_seq);

    // 若外层 query_block 仅包含一个直接子节点且自身无额外信息，适当保留语义清晰的根节点
    let mut extra = Vec::new();
    if let Some(msg) = qb.get("message").and_then(|v| v.as_str()) {
        extra.push(msg.to_string());
    }

    DbExplainNode {
        id: next_id(id_seq),
        title: format!("Query Block{select_id}"),
        operation: "QUERY_BLOCK".to_string(),
        table_name: None,
        access_type: None,
        index_name: None,
        possible_keys: vec![],
        estimated_rows: None,
        estimated_cost: query_cost,
        filtered_pct: None,
        filter_condition: None,
        extra,
        is_full_table_scan: false,
        is_high_rows: false,
        warnings: vec![],
        children,
    }
}

fn collect_mysql_children(obj: &JsonValue, out: &mut Vec<DbExplainNode>, id_seq: &mut usize) {
    let wrapper_keys = [
        ("ordering_operation", "Ordering (排序)", "ORDER"),
        ("grouping_operation", "Grouping (分组)", "GROUP"),
        ("duplicates_removal", "Distinct (去重)", "DISTINCT"),
        ("windowing", "Window (窗口函数)", "WINDOW"),
        ("buffer_result", "Buffer Result (缓冲)", "BUFFER"),
    ];

    for (key, label, op) in wrapper_keys {
        if let Some(sub) = obj.get(key) {
            let mut extra = Vec::new();
            let mut warnings = Vec::new();
            if sub
                .get("using_filesort")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                extra.push("Using filesort".to_string());
                warnings.push(
                    "触发文件排序（Using filesort），可考虑建立覆盖排序列的联合索引".to_string(),
                );
            }
            if sub
                .get("using_temporary_table")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                extra.push("Using temporary".to_string());
                warnings
                    .push("使用临时表（Using temporary），大结果集可能落盘影响性能".to_string());
            }
            let cost = sub
                .get("cost_info")
                .and_then(|c| c.get("sort_cost").or_else(|| c.get("query_cost")))
                .and_then(json_to_f64);
            let mut sub_children = Vec::new();
            collect_mysql_children(sub, &mut sub_children, id_seq);
            out.push(DbExplainNode {
                id: next_id(id_seq),
                title: label.to_string(),
                operation: op.to_string(),
                table_name: None,
                access_type: None,
                index_name: None,
                possible_keys: vec![],
                estimated_rows: None,
                estimated_cost: cost,
                filtered_pct: None,
                filter_condition: None,
                extra,
                is_full_table_scan: false,
                is_high_rows: false,
                warnings,
                children: sub_children,
            });
        }
    }

    if let Some(table) = obj.get("table") {
        out.push(build_mysql_table_node(table, id_seq));
    }

    if let Some(nl) = obj.get("nested_loop").and_then(|v| v.as_array()) {
        let mut nl_children = Vec::new();
        for item in nl {
            if let Some(t) = item.get("table") {
                nl_children.push(build_mysql_table_node(t, id_seq));
            } else {
                collect_mysql_children(item, &mut nl_children, id_seq);
            }
        }
        if nl_children.len() == 1 {
            out.push(nl_children.remove(0));
        } else if !nl_children.is_empty() {
            out.push(DbExplainNode {
                id: next_id(id_seq),
                title: format!("Nested Loop Join ({} 表关联)", nl_children.len()),
                operation: "NESTED_LOOP".to_string(),
                table_name: None,
                access_type: Some("nested_loop".to_string()),
                index_name: None,
                possible_keys: vec![],
                estimated_rows: None,
                estimated_cost: None,
                filtered_pct: None,
                filter_condition: None,
                extra: vec![],
                is_full_table_scan: false,
                is_high_rows: false,
                warnings: vec![],
                children: nl_children,
            });
        }
    }

    if let Some(union_res) = obj.get("union_result") {
        let mut union_children = Vec::new();
        if let Some(specs) = union_res
            .get("query_specifications")
            .and_then(|v| v.as_array())
        {
            for spec in specs {
                if let Some(inner_qb) = spec.get("query_block") {
                    union_children.push(build_mysql_query_block_node(inner_qb, id_seq));
                }
            }
        }
        let mut extra = Vec::new();
        if union_res
            .get("using_temporary_table")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            extra.push("Using temporary".to_string());
        }
        out.push(DbExplainNode {
            id: next_id(id_seq),
            title: "Union Result".to_string(),
            operation: "UNION".to_string(),
            table_name: union_res
                .get("table_name")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            access_type: union_res
                .get("access_type")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            index_name: None,
            possible_keys: vec![],
            estimated_rows: None,
            estimated_cost: None,
            filtered_pct: None,
            filter_condition: None,
            extra,
            is_full_table_scan: false,
            is_high_rows: false,
            warnings: vec![],
            children: union_children,
        });
    }

    // 附带子查询
    for sub_key in ["attached_subqueries", "optimized_away_subqueries"] {
        if let Some(subs) = obj.get(sub_key).and_then(|v| v.as_array()) {
            for sub in subs {
                if let Some(inner_qb) = sub.get("query_block") {
                    out.push(build_mysql_query_block_node(inner_qb, id_seq));
                }
            }
        }
    }
}

fn build_mysql_table_node(table: &JsonValue, id_seq: &mut usize) -> DbExplainNode {
    let table_name = table
        .get("table_name")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let access_type = table
        .get("access_type")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let index_name = table
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let possible_keys = table
        .get("possible_keys")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let estimated_rows = table
        .get("rows_examined_per_scan")
        .or_else(|| table.get("rows_produced_per_join"))
        .or_else(|| table.get("rows"))
        .and_then(json_to_u64);
    let filtered_pct = table.get("filtered").and_then(json_to_f64);
    let filter_condition = table
        .get("attached_condition")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let estimated_cost = table.get("cost_info").and_then(|c| {
        if let Some(prefix) = c.get("prefix_cost").and_then(json_to_f64) {
            Some(prefix)
        } else {
            let read = c.get("read_cost").and_then(json_to_f64).unwrap_or(0.0);
            let eval = c.get("eval_cost").and_then(json_to_f64).unwrap_or(0.0);
            if read > 0.0 || eval > 0.0 {
                Some(read + eval)
            } else {
                None
            }
        }
    });

    let mut extra = Vec::new();
    let mut warnings = Vec::new();

    let using_index = table
        .get("using_index")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if using_index {
        extra.push("Using index (覆盖索引)".to_string());
    }
    if table
        .get("using_filesort")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        extra.push("Using filesort".to_string());
        warnings.push("触发文件排序（Using filesort）".to_string());
    }
    if table
        .get("using_temporary_table")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        extra.push("Using temporary".to_string());
        warnings.push("使用临时表（Using temporary）".to_string());
    }
    if let Some(join_buf) = table.get("using_join_buffer").and_then(|v| v.as_str()) {
        extra.push(format!("Join Buffer: {join_buf}"));
    }
    if let Some(used_cols) = table.get("used_key_parts").and_then(|v| v.as_array()) {
        let parts: Vec<&str> = used_cols.iter().filter_map(|v| v.as_str()).collect();
        if !parts.is_empty() {
            extra.push(format!("命中索引列: {}", parts.join(", ")));
        }
    }

    let access_upper = access_type.as_deref().unwrap_or("").to_uppercase();
    let is_full_table_scan = access_upper == "ALL";
    if is_full_table_scan {
        warnings.push(format!(
            "全表扫描（access_type = ALL）：表 `{}` 未使用索引过滤",
            table_name.as_deref().unwrap_or("unknown")
        ));
    } else if access_upper == "INDEX" && !using_index {
        warnings.push(format!(
            "全索引扫描（access_type = index）：表 `{}` 扫描了整棵索引树",
            table_name.as_deref().unwrap_or("unknown")
        ));
    }

    let is_high_rows = estimated_rows.is_some_and(|r| r >= HIGH_ROWS_THRESHOLD);
    if let Some(rows) = estimated_rows {
        if is_high_rows {
            warnings.push(format!(
                "估算扫描行数较高（约 {rows} 行），建议检查筛选条件与索引选择性"
            ));
        }
    }

    let mut children = Vec::new();
    if let Some(mat) = table.get("materialized_from_subquery") {
        if let Some(inner_qb) = mat.get("query_block") {
            children.push(build_mysql_query_block_node(inner_qb, id_seq));
        }
    }
    collect_mysql_children(table, &mut children, id_seq);

    let op_label = access_type.clone().unwrap_or_else(|| "TABLE".to_string());
    let title = match (&table_name, &index_name) {
        (Some(t), Some(idx)) => format!("{op_label} · {t} (索引 {idx})"),
        (Some(t), None) if is_full_table_scan => format!("全表扫描 · {t}"),
        (Some(t), None) => format!("{op_label} · {t}"),
        (None, _) => op_label.clone(),
    };

    DbExplainNode {
        id: next_id(id_seq),
        title,
        operation: op_label,
        table_name,
        access_type,
        index_name,
        possible_keys,
        estimated_rows,
        estimated_cost,
        filtered_pct,
        filter_condition,
        extra,
        is_full_table_scan,
        is_high_rows,
        warnings,
        children,
    }
}

/// 传统表格版 MySQL `EXPLAIN` 降级解析器。
pub fn parse_mysql_explain_table(
    res: &DbQueryResult,
    executed_sql: &str,
    elapsed_ms: u64,
) -> DbExplainResult {
    let col_idx = |name: &str| -> Option<usize> {
        res.columns
            .iter()
            .position(|c| c.eq_ignore_ascii_case(name))
    };
    let idx_table = col_idx("table");
    let idx_type = col_idx("type");
    let idx_key = col_idx("key");
    let idx_possible = col_idx("possible_keys");
    let idx_rows = col_idx("rows");
    let idx_filtered = col_idx("filtered");
    let idx_extra = col_idx("Extra");

    let mut id_seq = 0usize;
    let mut nodes = Vec::new();
    let mut raw_lines = Vec::new();
    raw_lines.push(res.columns.join("\t"));

    for row in &res.rows {
        let cell_str = |idx: Option<usize>| -> Option<String> {
            let v = row.get(idx?)?;
            match v {
                JsonValue::Null => None,
                JsonValue::String(s) if s.trim().is_empty() => None,
                JsonValue::String(s) => Some(s.clone()),
                other => Some(other.to_string()),
            }
        };
        raw_lines.push(
            row.iter()
                .map(|v| match v {
                    JsonValue::Null => "NULL".to_string(),
                    JsonValue::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect::<Vec<_>>()
                .join("\t"),
        );

        let table_name = cell_str(idx_table);
        let access_type = cell_str(idx_type);
        let index_name = cell_str(idx_key);
        let possible_keys = cell_str(idx_possible)
            .map(|s| {
                s.split(',')
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let estimated_rows = idx_rows.and_then(|i| row.get(i)).and_then(json_to_u64);
        let filtered_pct = idx_filtered.and_then(|i| row.get(i)).and_then(json_to_f64);
        let extra_raw = cell_str(idx_extra).unwrap_or_default();
        let extra: Vec<String> = extra_raw
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let is_full_table_scan = access_type
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case("ALL"));
        let is_high_rows = estimated_rows.is_some_and(|r| r >= HIGH_ROWS_THRESHOLD);

        let mut warnings = Vec::new();
        if is_full_table_scan {
            warnings.push(format!(
                "全表扫描（type = ALL）：表 `{}` 未使用索引",
                table_name.as_deref().unwrap_or("unknown")
            ));
        }
        if let Some(rows) = estimated_rows {
            if is_high_rows {
                warnings.push(format!("估算扫描行数较高（约 {rows} 行）"));
            }
        }
        if extra_raw.contains("Using filesort") {
            warnings.push("触发文件排序（Using filesort）".to_string());
        }
        if extra_raw.contains("Using temporary") {
            warnings.push("使用临时表（Using temporary）".to_string());
        }

        let op = access_type.clone().unwrap_or_else(|| "PLAN".to_string());
        let title = match (&table_name, &index_name) {
            (Some(t), Some(k)) => format!("{op} · {t} (索引 {k})"),
            (Some(t), None) if is_full_table_scan => format!("全表扫描 · {t}"),
            (Some(t), None) => format!("{op} · {t}"),
            (None, _) => op.clone(),
        };

        nodes.push(DbExplainNode {
            id: next_id(&mut id_seq),
            title,
            operation: op,
            table_name,
            access_type,
            index_name,
            possible_keys,
            estimated_rows,
            estimated_cost: None,
            filtered_pct,
            filter_condition: None,
            extra,
            is_full_table_scan,
            is_high_rows,
            warnings,
            children: vec![],
        });
    }

    finalize_explain_result(
        "mysql",
        executed_sql,
        elapsed_ms,
        None,
        nodes,
        raw_lines.join("\n"),
    )
}

// ===========================================================================
// 三、PostgreSQL EXPLAIN (FORMAT JSON) 解析器
// ===========================================================================

/// 解析 PostgreSQL `EXPLAIN (FORMAT JSON, COSTS TRUE)` 输出为统一节点树。
pub fn parse_postgres_explain_json(
    raw_val: &JsonValue,
    executed_sql: &str,
    elapsed_ms: u64,
) -> OxiResult<DbExplainResult> {
    let pretty = serde_json::to_string_pretty(raw_val).unwrap_or_else(|_| raw_val.to_string());
    let root_obj = raw_val
        .as_array()
        .and_then(|arr| arr.first())
        .unwrap_or(raw_val);
    let plan = root_obj.get("Plan").ok_or_else(|| {
        OxiError::Execution("PostgreSQL EXPLAIN JSON 缺少顶层 Plan 字段".to_string())
    })?;

    let mut id_seq = 0usize;
    let root_node = build_pg_plan_node(plan, &mut id_seq);
    let total_cost = root_node.estimated_cost;

    Ok(finalize_explain_result(
        "postgres",
        executed_sql,
        elapsed_ms,
        total_cost,
        vec![root_node],
        pretty,
    ))
}

fn build_pg_plan_node(plan: &JsonValue, id_seq: &mut usize) -> DbExplainNode {
    let node_type = plan
        .get("Node Type")
        .and_then(|v| v.as_str())
        .unwrap_or("Plan")
        .to_string();
    let table_name = plan
        .get("Relation Name")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let alias = plan
        .get("Alias")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let index_name = plan
        .get("Index Name")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let estimated_rows = plan.get("Plan Rows").and_then(json_to_u64);
    let estimated_cost = plan.get("Total Cost").and_then(json_to_f64);

    let filter_condition = plan
        .get("Filter")
        .or_else(|| plan.get("Index Cond"))
        .or_else(|| plan.get("Hash Cond"))
        .or_else(|| plan.get("Join Filter"))
        .or_else(|| plan.get("Recheck Cond"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let mut extra = Vec::new();
    if let Some(join_type) = plan.get("Join Type").and_then(|v| v.as_str()) {
        extra.push(format!("Join Type: {join_type}"));
    }
    if let Some(idx_cond) = plan.get("Index Cond").and_then(|v| v.as_str()) {
        if filter_condition.as_deref() != Some(idx_cond) {
            extra.push(format!("Index Cond: {idx_cond}"));
        }
    }
    if let Some(sort_keys) = plan.get("Sort Key").and_then(|v| v.as_array()) {
        let keys: Vec<&str> = sort_keys.iter().filter_map(|v| v.as_str()).collect();
        if !keys.is_empty() {
            extra.push(format!("Sort Key: {}", keys.join(", ")));
        }
    }
    if let Some(strategy) = plan.get("Strategy").and_then(|v| v.as_str()) {
        extra.push(format!("Strategy: {strategy}"));
    }
    if let Some(startup) = plan.get("Startup Cost").and_then(json_to_f64) {
        extra.push(format!("Startup Cost: {startup:.2}"));
    }
    if let Some(a) = &alias {
        if table_name.as_deref() != Some(a.as_str()) {
            extra.push(format!("Alias: {a}"));
        }
    }

    let is_full_table_scan = node_type.eq_ignore_ascii_case("Seq Scan");
    let is_high_rows = estimated_rows.is_some_and(|r| r >= HIGH_ROWS_THRESHOLD);

    let mut warnings = Vec::new();
    if is_full_table_scan {
        warnings.push(format!(
            "顺序全表扫描（Seq Scan）：表 `{}` 未命中索引",
            table_name.as_deref().unwrap_or("unknown")
        ));
    }
    if let Some(rows) = estimated_rows {
        if is_high_rows {
            warnings.push(format!(
                "估算输出行数较高（约 {rows} 行），建议检查过滤条件与索引覆盖"
            ));
        }
    }

    let children = plan
        .get("Plans")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|sub| build_pg_plan_node(sub, id_seq))
                .collect()
        })
        .unwrap_or_default();

    let title = match (&table_name, &index_name) {
        (Some(t), Some(idx)) => format!("{node_type} · {t} (索引 {idx})"),
        (Some(t), None) if is_full_table_scan => format!("Seq Scan (全表扫描) · {t}"),
        (Some(t), None) => format!("{node_type} · {t}"),
        (None, Some(idx)) => format!("{node_type} (索引 {idx})"),
        (None, None) => node_type.clone(),
    };

    DbExplainNode {
        id: next_id(id_seq),
        title,
        operation: node_type.clone(),
        table_name,
        access_type: Some(node_type),
        index_name,
        possible_keys: vec![],
        estimated_rows,
        estimated_cost,
        filtered_pct: None,
        filter_condition,
        extra,
        is_full_table_scan,
        is_high_rows,
        warnings,
        children,
    }
}

// ===========================================================================
// 四、SQLite EXPLAIN QUERY PLAN 解析器
// ===========================================================================

/// 解析 SQLite `EXPLAIN QUERY PLAN` 输出（支持 `(id, parent, notused, detail)` 树形挂载）。
pub fn parse_sqlite_explain_rows(
    res: &DbQueryResult,
    executed_sql: &str,
    elapsed_ms: u64,
) -> DbExplainResult {
    let idx_id = res
        .columns
        .iter()
        .position(|c| c.eq_ignore_ascii_case("id") || c.eq_ignore_ascii_case("selectid"))
        .unwrap_or(0);
    let idx_parent = res
        .columns
        .iter()
        .position(|c| c.eq_ignore_ascii_case("parent"))
        .unwrap_or(1);
    let idx_detail = res
        .columns
        .iter()
        .position(|c| c.eq_ignore_ascii_case("detail"))
        .unwrap_or_else(|| res.columns.len().saturating_sub(1));

    struct RawSqliteRow {
        row_id: i64,
        parent_id: i64,
        node: DbExplainNode,
    }

    let mut parsed_rows = Vec::new();
    let mut raw_lines = Vec::new();

    for (i, row) in res.rows.iter().enumerate() {
        let row_id = row
            .get(idx_id)
            .and_then(json_to_i64)
            .unwrap_or((i + 1) as i64);
        let parent_id = row.get(idx_parent).and_then(json_to_i64).unwrap_or(0);
        let detail = row
            .get(idx_detail)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        raw_lines.push(format!("{row_id}|{parent_id}|{detail}"));

        let node = parse_sqlite_detail_node(format!("sqlite-{row_id}-{i}"), &detail);
        parsed_rows.push(RawSqliteRow {
            row_id,
            parent_id,
            node,
        });
    }

    // 构建 parent -> children 树结构
    let mut children_map: HashMap<i64, Vec<usize>> = HashMap::new();
    let existing_ids: BTreeSet<i64> = parsed_rows.iter().map(|r| r.row_id).collect();
    let mut root_indices = Vec::new();

    for (idx, item) in parsed_rows.iter().enumerate() {
        if item.parent_id == 0
            || !existing_ids.contains(&item.parent_id)
            || item.parent_id == item.row_id
        {
            root_indices.push(idx);
        } else {
            children_map.entry(item.parent_id).or_default().push(idx);
        }
    }

    fn assemble(
        idx: usize,
        rows: &[RawSqliteRow],
        children_map: &HashMap<i64, Vec<usize>>,
        visited: &mut BTreeSet<usize>,
    ) -> DbExplainNode {
        let mut node = rows[idx].node.clone();
        if !visited.insert(idx) {
            return node;
        }
        if let Some(child_idxs) = children_map.get(&rows[idx].row_id) {
            for &c_idx in child_idxs {
                node.children
                    .push(assemble(c_idx, rows, children_map, visited));
            }
        }
        node
    }

    let mut visited = BTreeSet::new();
    let nodes: Vec<DbExplainNode> = root_indices
        .into_iter()
        .map(|idx| assemble(idx, &parsed_rows, &children_map, &mut visited))
        .collect();

    finalize_explain_result(
        "sqlite",
        executed_sql,
        elapsed_ms,
        None,
        nodes,
        raw_lines.join("\n"),
    )
}

fn parse_sqlite_detail_node(id: String, detail: &str) -> DbExplainNode {
    let upper = detail.to_uppercase();
    let mut table_name: Option<String> = None;
    let mut index_name: Option<String> = None;
    let mut filter_condition: Option<String> = None;
    let mut extra = Vec::new();
    let mut warnings = Vec::new();

    // 提取 SCAN / SEARCH 后的表名
    let operation = if upper.starts_with("SCAN ") || upper.starts_with("SCAN TABLE ") {
        table_name = extract_sqlite_table_after(detail, "SCAN");
        "SCAN".to_string()
    } else if upper.starts_with("SEARCH ") || upper.starts_with("SEARCH TABLE ") {
        table_name = extract_sqlite_table_after(detail, "SEARCH");
        "SEARCH".to_string()
    } else if upper.contains("USE TEMP B-TREE") {
        extra.push(detail.to_string());
        warnings
            .push("使用临时 B-Tree 排序或分组，可考虑为 ORDER BY / GROUP BY 列建索引".to_string());
        "TEMP B-TREE".to_string()
    } else if upper.starts_with("CO-ROUTINE") || upper.starts_with("MATERIALIZE") {
        "MATERIALIZE".to_string()
    } else if upper.starts_with("COMPOUND") {
        "COMPOUND".to_string()
    } else {
        "PLAN".to_string()
    };

    // 提取 USING [COVERING] INDEX <name> (cond)
    if let Some(pos) = upper.find("USING COVERING INDEX ") {
        let rest = &detail[pos + "USING COVERING INDEX ".len()..];
        index_name = rest.split_whitespace().next().map(str::to_string);
        extra.push("覆盖索引 (COVERING INDEX)".to_string());
    } else if let Some(pos) = upper.find("USING INDEX ") {
        let rest = &detail[pos + "USING INDEX ".len()..];
        index_name = rest.split_whitespace().next().map(str::to_string);
    } else if upper.contains("USING INTEGER PRIMARY KEY") || upper.contains("USING PRIMARY KEY") {
        index_name = Some("PRIMARY KEY".to_string());
    } else if upper.contains("AUTOMATIC COVERING INDEX") || upper.contains("AUTOMATIC INDEX") {
        warnings.push("SQLite 运行期自动构建临时索引，建议为关联/过滤列创建持久化索引".to_string());
        extra.push("自动临时索引 (AUTOMATIC INDEX)".to_string());
    }

    if let (Some(l), Some(r)) = (detail.find('('), detail.rfind(')')) {
        if r > l + 1 {
            filter_condition = Some(detail[l + 1..r].trim().to_string());
        }
    }

    let uses_index = index_name.is_some();
    let is_full_table_scan = operation == "SCAN" && !uses_index;
    if is_full_table_scan {
        warnings.push(format!(
            "SQLite 全表扫描（SCAN）：表 `{}` 未使用索引",
            table_name.as_deref().unwrap_or("unknown")
        ));
    }

    DbExplainNode {
        id,
        title: if detail.is_empty() {
            operation.clone()
        } else {
            detail.to_string()
        },
        operation: operation.clone(),
        table_name,
        access_type: Some(operation),
        index_name,
        possible_keys: vec![],
        estimated_rows: None,
        estimated_cost: None,
        filtered_pct: None,
        filter_condition,
        extra,
        is_full_table_scan,
        is_high_rows: false,
        warnings,
        children: vec![],
    }
}

fn extract_sqlite_table_after(detail: &str, keyword: &str) -> Option<String> {
    let rest = detail.get(keyword.len()..)?.trim_start();
    let rest = if rest.to_uppercase().starts_with("TABLE ") {
        rest["TABLE ".len()..].trim_start()
    } else {
        rest
    };
    let tok = rest.split_whitespace().next()?;
    let cleaned = tok.trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']');
    if cleaned.is_empty() || cleaned.eq_ignore_ascii_case("SUBQUERY") {
        None
    } else {
        Some(cleaned.to_string())
    }
}

// ===========================================================================
// 五、结果汇总辅助
// ===========================================================================

fn finalize_explain_result(
    engine: &str,
    executed_sql: &str,
    elapsed_ms: u64,
    total_cost: Option<f64>,
    nodes: Vec<DbExplainNode>,
    raw_plan: String,
) -> DbExplainResult {
    let mut has_full_table_scan = false;
    let mut has_high_rows = false;
    let mut max_rows: Option<u64> = None;
    let mut warnings = Vec::new();
    let mut tables = BTreeSet::new();

    fn walk(
        node: &DbExplainNode,
        has_fts: &mut bool,
        has_hr: &mut bool,
        max_rows: &mut Option<u64>,
        warnings: &mut Vec<String>,
        tables: &mut BTreeSet<String>,
    ) {
        if node.is_full_table_scan {
            *has_fts = true;
        }
        if node.is_high_rows {
            *has_hr = true;
        }
        if let Some(r) = node.estimated_rows {
            *max_rows = Some(max_rows.map_or(r, |cur| cur.max(r)));
        }
        if let Some(t) = &node.table_name {
            let trimmed = t.trim();
            if !trimmed.is_empty() && !trimmed.starts_with('<') {
                tables.insert(trimmed.to_string());
            }
        }
        for w in &node.warnings {
            if !warnings.contains(w) {
                warnings.push(w.clone());
            }
        }
        for child in &node.children {
            walk(child, has_fts, has_hr, max_rows, warnings, tables);
        }
    }

    for node in &nodes {
        walk(
            node,
            &mut has_full_table_scan,
            &mut has_high_rows,
            &mut max_rows,
            &mut warnings,
            &mut tables,
        );
    }

    DbExplainResult {
        engine: engine.to_string(),
        executed_sql: executed_sql.to_string(),
        elapsed_ms,
        total_cost,
        estimated_rows: max_rows,
        has_full_table_scan,
        has_high_rows,
        warnings,
        involved_tables: tables.into_iter().collect(),
        nodes,
        raw_plan,
    }
}

fn next_id(seq: &mut usize) -> String {
    *seq += 1;
    format!("node-{}", *seq)
}

fn json_to_u64(v: &JsonValue) -> Option<u64> {
    match v {
        JsonValue::Number(n) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f.round() as u64)),
        JsonValue::String(s) => s.trim().parse::<u64>().ok().or_else(|| {
            s.trim()
                .parse::<f64>()
                .ok()
                .filter(|f| *f >= 0.0)
                .map(|f| f.round() as u64)
        }),
        _ => None,
    }
}

fn json_to_i64(v: &JsonValue) -> Option<i64> {
    match v {
        JsonValue::Number(n) => n.as_i64(),
        JsonValue::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn json_to_f64(v: &JsonValue) -> Option<f64> {
    match v {
        JsonValue::Number(n) => n.as_f64(),
        JsonValue::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

// ===========================================================================
// 六、活跃会话监控与安全终止（MySQL / PostgreSQL）
// ===========================================================================

/// 查询数据库当前活跃会话列表（只读操作）。
pub async fn list_active_sessions(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
) -> OxiResult<DbSessionListResult> {
    let start = Instant::now();
    match conn_info.kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let mut conn = acquire_mysql_conn(conn_info, secret, database).await?;
            let current_id = conn.id() as u64;
            let rows: Vec<MysqlRow> = conn
                .query("SHOW FULL PROCESSLIST")
                .await
                .map_err(|e| OxiError::Execution(format!("查询 MySQL 活跃会话失败: {e}")))?;
            drop(conn);

            let mut sessions = Vec::with_capacity(rows.len());
            for row in rows {
                let id_str = mysql_row_col_string(&row, "Id").unwrap_or_default();
                let id_num = id_str.parse::<u64>().unwrap_or(0);
                let user = mysql_row_col_string(&row, "User").unwrap_or_default();
                let host = mysql_row_col_string(&row, "Host").unwrap_or_default();
                let db = mysql_row_col_string(&row, "db").filter(|s| !s.is_empty());
                let command = mysql_row_col_string(&row, "Command").unwrap_or_default();
                let duration_secs = mysql_row_col_string(&row, "Time")
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                let state = mysql_row_col_string(&row, "State").unwrap_or_default();
                let query = mysql_row_col_string(&row, "Info").filter(|s| !s.trim().is_empty());
                let is_current = id_num != 0 && id_num == current_id;
                let is_active = !command.eq_ignore_ascii_case("Sleep")
                    && !command.eq_ignore_ascii_case("Daemon")
                    && !command.eq_ignore_ascii_case("Binlog Dump");
                let is_slow =
                    is_active && !is_current && duration_secs >= SLOW_QUERY_THRESHOLD_SECS;

                sessions.push(DbActiveSession {
                    session_id: id_str,
                    user,
                    host,
                    database: db,
                    command,
                    state,
                    duration_secs,
                    query,
                    is_current,
                    is_slow,
                });
            }

            // 默认排序：慢查询/活跃查询在前，按耗时降序
            sessions.sort_by(|a, b| {
                let a_active = !a.command.eq_ignore_ascii_case("Sleep");
                let b_active = !b.command.eq_ignore_ascii_case("Sleep");
                b_active
                    .cmp(&a_active)
                    .then_with(|| b.duration_secs.cmp(&a.duration_secs))
            });

            let elapsed_ms = start.elapsed().as_millis() as u64;
            let count = sessions.len();
            Ok(DbSessionListResult {
                engine: "mysql".to_string(),
                sessions,
                elapsed_ms,
                message: format!("已获取 {count} 个 MySQL 会话"),
            })
        }
        ConnectionKind::Postgres => {
            let sql = "SELECT \
                pid::text AS session_id, \
                COALESCE(usename, '') AS username, \
                COALESCE(host(client_addr), 'local') || COALESCE(':' || client_port::text, '') AS client_host, \
                datname AS db_name, \
                COALESCE(backend_type, '') AS backend_type, \
                COALESCE(state, '') || CASE WHEN wait_event IS NOT NULL THEN ' (' || COALESCE(wait_event_type, '') || ':' || wait_event || ')' ELSE '' END AS state_desc, \
                GREATEST(0, COALESCE(EXTRACT(EPOCH FROM (now() - COALESCE(query_start, xact_start, backend_start)))::bigint, 0)) AS duration_secs, \
                query, \
                (pid = pg_backend_pid()) AS is_current \
                FROM pg_stat_activity \
                ORDER BY CASE \
                    WHEN backend_type = 'client backend' AND state = 'active' THEN 0 \
                    WHEN backend_type = 'client backend' THEN 1 \
                    ELSE 2 \
                END, duration_secs DESC \
                LIMIT 200";
            let res = crate::postgres::execute_query(conn_info, secret, database, sql).await?;
            let mut sessions = Vec::with_capacity(res.rows.len());
            for row in &res.rows {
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
                let database = if db_raw.is_empty() {
                    None
                } else {
                    Some(db_raw)
                };
                let command = get_str(4);
                let state = get_str(5);
                let duration_secs = row.get(6).and_then(json_to_u64).unwrap_or(0);
                let q_raw = get_str(7);
                let query = if q_raw.trim().is_empty() {
                    None
                } else {
                    Some(q_raw)
                };
                let is_current = row.get(8).and_then(|v| v.as_bool()).unwrap_or(false);
                let is_client = command.eq_ignore_ascii_case("client backend");
                let is_active = is_client && state.to_lowercase().starts_with("active");
                let is_slow =
                    is_active && !is_current && duration_secs >= SLOW_QUERY_THRESHOLD_SECS;

                sessions.push(DbActiveSession {
                    session_id,
                    user,
                    host,
                    database,
                    command,
                    state,
                    duration_secs,
                    query,
                    is_current,
                    is_slow,
                });
            }

            let elapsed_ms = start.elapsed().as_millis() as u64;
            let count = sessions.len();
            Ok(DbSessionListResult {
                engine: "postgres".to_string(),
                sessions,
                elapsed_ms,
                message: format!("已获取 {count} 个 PostgreSQL 会话"),
            })
        }
        ConnectionKind::Clickhouse => {
            crate::clickhouse::list_active_sessions(conn_info, secret, database).await
        }
        ConnectionKind::Sqlserver => {
            crate::sqlserver::list_active_sessions(conn_info, secret, database).await
        }
        ConnectionKind::Sqlite => Err(OxiError::Validation(
            "SQLite 为本地嵌入式文件数据库，不支持服务端活跃会话监控".to_string(),
        )),
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持活跃会话监控"
        ))),
    }
}

/// 严格校验会话 ID 并生成对应方言的终止会话 / 查询 SQL（用于风控预检与服务端执行一致化）。
pub fn build_kill_session_sql(
    kind: ConnectionKind,
    session_id: &str,
    query_only: bool,
) -> OxiResult<String> {
    if kind == ConnectionKind::Clickhouse {
        // ClickHouse `system.processes.query_id` 仅允许安全字符集，严防引号/分号/空白/注释注入。
        if session_id.is_empty()
            || session_id.len() > MAX_CLICKHOUSE_QUERY_ID_LEN
            || !session_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(OxiError::Validation(format!(
                "非法 ClickHouse query_id：`{session_id}`，仅允许 1-255 位 ASCII 字母、数字、下划线与连字符"
            )));
        }
        return Ok(format!("KILL QUERY WHERE query_id = '{session_id}'"));
    }

    let cleaned = session_id.trim();
    if cleaned.is_empty() || !cleaned.chars().all(|c| c.is_ascii_digit()) {
        return Err(OxiError::Validation(format!(
            "非法会话 ID：`{session_id}`，必须为纯正整数"
        )));
    }

    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let id: u64 = cleaned
                .parse()
                .map_err(|_| OxiError::Validation(format!("会话 ID 超出范围：`{cleaned}`")))?;
            if id == 0 {
                return Err(OxiError::Validation("会话 ID 必须大于 0".to_string()));
            }
            if query_only {
                Ok(format!("KILL QUERY {id}"))
            } else {
                Ok(format!("KILL {id}"))
            }
        }
        ConnectionKind::Postgres => {
            let pid: i32 = cleaned.parse().map_err(|_| {
                OxiError::Validation(format!("PostgreSQL PID 超出范围：`{cleaned}`"))
            })?;
            if pid <= 0 {
                return Err(OxiError::Validation(
                    "PostgreSQL PID 必须大于 0".to_string(),
                ));
            }
            if query_only {
                Ok(format!("SELECT pg_cancel_backend({pid})"))
            } else {
                Ok(format!("SELECT pg_terminate_backend({pid})"))
            }
        }
        ConnectionKind::Sqlserver => {
            let spid: i32 = cleaned.parse().map_err(|_| {
                OxiError::Validation(format!("SQL Server SPID 超出范围：`{cleaned}`"))
            })?;
            if spid <= 0 {
                return Err(OxiError::Validation(
                    "SQL Server SPID 必须大于 0".to_string(),
                ));
            }
            Ok(format!("KILL {spid}"))
        }
        ConnectionKind::Sqlite => Err(OxiError::Validation(
            "SQLite 为本地文件数据库，不支持终止服务端会话".to_string(),
        )),
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持终止会话"
        ))),
    }
}

/// 执行已通过风控放行的会话终止或查询中断操作。
pub async fn kill_session(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    session_id: &str,
    query_only: bool,
) -> OxiResult<DbKillSessionResult> {
    let sql = build_kill_session_sql(conn_info.kind, session_id, query_only)?;
    let start = Instant::now();

    match conn_info.kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let _ = crate::mysql::execute_query(conn_info, secret, None, &sql).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let action = if query_only {
                "中止查询"
            } else {
                "断开会话"
            };
            Ok(DbKillSessionResult {
                session_id: session_id.trim().to_string(),
                query_only,
                executed_sql: sql,
                elapsed_ms,
                message: format!("已对 MySQL 会话 #{} 下发{action}指令", session_id.trim()),
            })
        }
        ConnectionKind::Postgres => {
            let res = crate::postgres::execute_query(conn_info, secret, None, &sql).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let ok = res
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let action = if query_only {
                "取消查询"
            } else {
                "终止连接"
            };
            let message = if ok {
                format!("已对 PostgreSQL PID {} 执行{action}", session_id.trim())
            } else {
                format!(
                    "PostgreSQL 返回 false：PID {} 可能已结束或当前账号权限不足",
                    session_id.trim()
                )
            };
            Ok(DbKillSessionResult {
                session_id: session_id.trim().to_string(),
                query_only,
                executed_sql: sql,
                elapsed_ms,
                message,
            })
        }
        ConnectionKind::Clickhouse => {
            let _ = crate::clickhouse::execute_query(conn_info, secret, None, &sql).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(DbKillSessionResult {
                session_id: session_id.trim().to_string(),
                query_only: true,
                executed_sql: sql,
                elapsed_ms,
                message: format!(
                    "已对 ClickHouse query_id {} 下发 KILL QUERY 指令",
                    session_id.trim()
                ),
            })
        }
        ConnectionKind::Sqlserver => {
            let _ = crate::sqlserver::execute_query(conn_info, secret, None, &sql).await?;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(DbKillSessionResult {
                session_id: session_id.trim().to_string(),
                query_only,
                executed_sql: sql,
                elapsed_ms,
                message: format!("已对 SQL Server SPID {} 下发 KILL 指令", session_id.trim()),
            })
        }
        _ => Err(OxiError::Validation(
            "当前连接类型不支持终止会话".to_string(),
        )),
    }
}

fn mysql_row_col_string(row: &MysqlRow, col_name: &str) -> Option<String> {
    let idx = row
        .columns_ref()
        .iter()
        .position(|c| c.name_str().eq_ignore_ascii_case(col_name))?;
    match row.as_ref(idx)? {
        MysqlValue::NULL => None,
        MysqlValue::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        MysqlValue::Int(i) => Some(i.to_string()),
        MysqlValue::UInt(u) => Some(u.to_string()),
        MysqlValue::Float(f) => Some(f.to_string()),
        MysqlValue::Double(d) => Some(d.to_string()),
        other => Some(format!("{other:?}")),
    }
}

// ===========================================================================
// 七、单元测试
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_explain_target_sql_guardrails() {
        assert_eq!(
            sanitize_explain_target_sql("SELECT * FROM users WHERE id = 1;").unwrap(),
            "SELECT * FROM users WHERE id = 1"
        );
        assert_eq!(
            sanitize_explain_target_sql("/* top */ EXPLAIN FORMAT=JSON SELECT id FROM orders;")
                .unwrap(),
            "SELECT id FROM orders"
        );
        assert_eq!(
            sanitize_explain_target_sql(
                "EXPLAIN (FORMAT JSON) WITH cte AS (SELECT 1) SELECT * FROM cte"
            )
            .unwrap(),
            "WITH cte AS (SELECT 1) SELECT * FROM cte"
        );
        // 禁止 EXPLAIN ANALYZE
        assert!(sanitize_explain_target_sql("EXPLAIN ANALYZE SELECT * FROM users").is_err());
        assert!(
            sanitize_explain_target_sql("EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM users")
                .is_err()
        );
        // 禁止写操作与多语句拼接
        assert!(sanitize_explain_target_sql("DELETE FROM users WHERE id = 1").is_err());
        assert!(sanitize_explain_target_sql("SELECT 1; DROP TABLE users").is_err());
        // 引号内的分号必须允许
        assert!(sanitize_explain_target_sql("SELECT * FROM users WHERE tag = 'a;b'").is_ok());
    }

    #[test]
    fn test_parse_mysql_explain_json_full_scan_and_filesort() {
        let sample = r#"{
          "query_block": {
            "select_id": 1,
            "cost_info": { "query_cost": "18450.25" },
            "ordering_operation": {
              "using_temporary_table": true,
              "using_filesort": true,
              "nested_loop": [
                {
                  "table": {
                    "table_name": "orders",
                    "access_type": "ALL",
                    "rows_examined_per_scan": 52000,
                    "filtered": "10.00",
                    "cost_info": { "read_cost": "12000.00", "eval_cost": "5200.00" },
                    "attached_condition": "(`orders`.`status` = 'pending')"
                  }
                },
                {
                  "table": {
                    "table_name": "users",
                    "access_type": "eq_ref",
                    "possible_keys": ["PRIMARY"],
                    "key": "PRIMARY",
                    "rows_examined_per_scan": 1,
                    "using_index": true
                  }
                }
              ]
            }
          }
        }"#;

        let res = parse_mysql_explain_json(sample, "EXPLAIN FORMAT=JSON SELECT ...", 12).unwrap();
        assert_eq!(res.engine, "mysql");
        assert!(res.has_full_table_scan);
        assert!(res.has_high_rows);
        assert_eq!(res.estimated_rows, Some(52_000));
        assert_eq!(res.involved_tables, vec!["orders", "users"]);
        assert!(res.warnings.iter().any(|w| w.contains("全表扫描")));
        assert!(res.warnings.iter().any(|w| w.contains("Using filesort")));
        assert!(res.warnings.iter().any(|w| w.contains("Using temporary")));
    }

    #[test]
    fn test_parse_postgres_explain_json_tree() {
        let sample: JsonValue = serde_json::json!([
          {
            "Plan": {
              "Node Type": "Sort",
              "Total Cost": 2345.67,
              "Plan Rows": 15000,
              "Sort Key": ["created_at DESC"],
              "Plans": [
                {
                  "Node Type": "Seq Scan",
                  "Relation Name": "audit_logs",
                  "Alias": "a",
                  "Startup Cost": 0.0,
                  "Total Cost": 1800.0,
                  "Plan Rows": 15000,
                  "Filter": "(level = 'ERROR'::text)"
                }
              ]
            }
          }
        ]);

        let res = parse_postgres_explain_json(&sample, "EXPLAIN (FORMAT JSON) ...", 8).unwrap();
        assert_eq!(res.engine, "postgres");
        assert!(res.has_full_table_scan);
        assert!(res.has_high_rows);
        assert_eq!(res.involved_tables, vec!["audit_logs"]);
        assert_eq!(res.nodes.len(), 1);
        assert_eq!(res.nodes[0].children.len(), 1);
        assert!(res.nodes[0].children[0].is_full_table_scan);
        assert_eq!(
            res.nodes[0].children[0].filter_condition.as_deref(),
            Some("(level = 'ERROR'::text)")
        );
    }

    #[test]
    fn test_parse_sqlite_explain_rows_hierarchy() {
        let query_res = DbQueryResult {
            columns: vec![
                "id".to_string(),
                "parent".to_string(),
                "notused".to_string(),
                "detail".to_string(),
            ],
            rows: vec![
                vec![
                    serde_json::json!(2),
                    serde_json::json!(0),
                    serde_json::json!(0),
                    serde_json::json!("SCAN orders"),
                ],
                vec![
                    serde_json::json!(4),
                    serde_json::json!(0),
                    serde_json::json!(0),
                    serde_json::json!("SEARCH users USING INTEGER PRIMARY KEY (rowid=?)"),
                ],
                vec![
                    serde_json::json!(9),
                    serde_json::json!(0),
                    serde_json::json!(0),
                    serde_json::json!("USE TEMP B-TREE FOR ORDER BY"),
                ],
            ],
            affected_rows: 0,
            elapsed_ms: 2,
            truncated: false,
            message: String::new(),
        };

        let res = parse_sqlite_explain_rows(&query_res, "EXPLAIN QUERY PLAN ...", 2);
        assert_eq!(res.engine, "sqlite");
        assert!(res.has_full_table_scan);
        assert_eq!(res.involved_tables, vec!["orders", "users"]);
        assert_eq!(res.nodes.len(), 3);
        assert!(res.nodes[0].is_full_table_scan);
        assert!(!res.nodes[1].is_full_table_scan);
        assert_eq!(res.nodes[1].index_name.as_deref(), Some("PRIMARY KEY"));
        assert!(res.warnings.iter().any(|w| w.contains("临时 B-Tree")));
    }

    #[test]
    fn test_build_kill_session_sql_strict_validation() {
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Mysql, "42", true).unwrap(),
            "KILL QUERY 42"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Mysql, "42", false).unwrap(),
            "KILL 42"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Postgres, "9876", true).unwrap(),
            "SELECT pg_cancel_backend(9876)"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Postgres, "9876", false).unwrap(),
            "SELECT pg_terminate_backend(9876)"
        );
        // 严防 SQL 注入
        assert!(build_kill_session_sql(ConnectionKind::Mysql, "42; DROP TABLE a", false).is_err());
        assert!(build_kill_session_sql(ConnectionKind::Postgres, "-1", false).is_err());
        assert!(build_kill_session_sql(ConnectionKind::Sqlite, "1", false).is_err());
    }

    #[test]
    fn test_build_kill_session_sql_clickhouse_query_id() {
        let valid_ids = [
            "oxihelm_1a2b3c4d",
            "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
            "QUERY_123-abc",
        ];
        for id in valid_ids {
            let expected = format!("KILL QUERY WHERE query_id = '{id}'");
            assert_eq!(
                build_kill_session_sql(ConnectionKind::Clickhouse, id, true).unwrap(),
                expected
            );
            assert_eq!(
                build_kill_session_sql(ConnectionKind::Clickhouse, id, false).unwrap(),
                expected
            );
        }

        let invalid_ids = [
            "",
            "   ",
            " oxihelm_1",
            "oxihelm_1 ",
            "oxihelm_1; DROP TABLE users",
            "oxihelm_1' OR '1' = '1",
            "oxihelm_1\\' OR 1=1",
            "oxihelm_1\nKILL QUERY WHERE 1=1",
            "oxihelm_1/* comment */",
            "oxihelm_1 --",
            "中文query_id",
        ];
        for id in invalid_ids {
            assert!(
                matches!(
                    build_kill_session_sql(ConnectionKind::Clickhouse, id, true),
                    Err(OxiError::Validation(_))
                ),
                "非法 query_id 应被 Validation 拒绝：`{id}`"
            );
        }
        let too_long = "a".repeat(MAX_CLICKHOUSE_QUERY_ID_LEN + 1);
        assert!(matches!(
            build_kill_session_sql(ConnectionKind::Clickhouse, &too_long, true),
            Err(OxiError::Validation(_))
        ));
    }

    #[tokio::test]
    async fn test_clickhouse_kill_session_dispatch() {
        use oxihelm_types::{DbSslMode, EnvironmentTag};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let body = req
                .split_once("\r\n\r\n")
                .map(|(_, body)| body.to_string())
                .unwrap_or_default();
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes()).await;
            body
        });

        let conn = ConnectionSummary {
            id: "ch-kill-test".to_string(),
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

        let res = kill_session(&conn, None, "oxihelm_1a2b3c4d", false)
            .await
            .unwrap();
        assert_eq!(res.session_id, "oxihelm_1a2b3c4d");
        assert!(res.query_only);
        assert_eq!(
            res.executed_sql,
            "KILL QUERY WHERE query_id = 'oxihelm_1a2b3c4d'"
        );
        assert!(res.message.contains("KILL QUERY"));
        assert_eq!(
            server.await.unwrap(),
            "KILL QUERY WHERE query_id = 'oxihelm_1a2b3c4d'"
        );
    }

    #[tokio::test]
    async fn test_sqlite_real_explain_e2e() {
        let db_path = std::env::temp_dir().join(format!(
            "oxihelm_explain_{}_{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path_str = db_path.to_string_lossy().to_string();

        crate::sqlite::execute_query(
            path_str.clone(),
            "CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT, price REAL); \
             CREATE INDEX idx_items_code ON items(code);"
                .to_string(),
        )
        .await
        .unwrap();

        let conn = ConnectionSummary {
            id: "c-sqlite".to_string(),
            name: "local_sqlite".to_string(),
            kind: ConnectionKind::Sqlite,
            env: oxihelm_types::EnvironmentTag::Dev,
            host: path_str.clone(),
            port: 0,
            username: None,
            database: None,
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };

        // 1. 无索引过滤 -> 必须识别全表扫描
        let fts = explain_sql(&conn, None, None, "SELECT * FROM items WHERE price > 10")
            .await
            .unwrap();
        assert!(fts.has_full_table_scan);
        assert_eq!(fts.involved_tables, vec!["items"]);

        // 2. 命中索引 -> 不应标为全表扫描
        let idx = explain_sql(&conn, None, None, "SELECT * FROM items WHERE code = 'A1'")
            .await
            .unwrap();
        assert!(!idx.has_full_table_scan);
        assert!(idx
            .nodes
            .iter()
            .any(|n| n.index_name.as_deref() == Some("idx_items_code")));

        let _ = std::fs::remove_file(&db_path);
    }
}
