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
pub use crate::session_kill::MAX_CLICKHOUSE_QUERY_ID_LEN;

#[path = "diagnostics_mysql.rs"]
mod mysql_explain;
pub use mysql_explain::{parse_mysql_explain_json, parse_mysql_explain_table};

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
            crate::engine_depth::clickhouse_ext::explain_clickhouse(
                conn_info,
                secret,
                database,
                &target_sql,
            )
            .await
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

pub(crate) fn finalize_explain_result(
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

pub(crate) fn next_id(seq: &mut usize) -> String {
    *seq += 1;
    format!("node-{}", *seq)
}

pub(crate) fn json_to_u64(v: &JsonValue) -> Option<u64> {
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

pub(crate) fn json_to_i64(v: &JsonValue) -> Option<i64> {
    match v {
        JsonValue::Number(n) => n.as_i64(),
        JsonValue::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

pub(crate) fn json_to_f64(v: &JsonValue) -> Option<f64> {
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

pub use crate::session_kill::build_kill_session_sql;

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
#[path = "tests/diagnostics_tests.rs"]
mod tests;
