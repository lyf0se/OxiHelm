//! ClickHouse 深度补齐（迭代 C P1-7）：
//! - `EXPLAIN PLAN` / `EXPLAIN PIPELINE` 文本缩进树解析为 `DbExplainNode` 树，并识别主键索引全表扫描；
//! - 跳数索引 / 主键 / 排序键组装为 `DbIndexMeta`；
//! - `SHOW CREATE TABLE` → `system.tables.create_table_query` → 列元数据合成三级 DDL 兜底。

use std::collections::BTreeSet;
use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbColumnMeta, DbExplainNode, DbExplainResult, DbIndexMeta,
    OxiResult,
};

/// 把 ClickHouse `EXPLAIN PLAN` / `EXPLAIN PIPELINE` 的缩进文本行解析为树形计划节点。
pub fn parse_explain_tree(lines: &[String]) -> Vec<DbExplainNode> {
    let mut stack: Vec<(usize, DbExplainNode)> = Vec::new();
    let mut roots: Vec<DbExplainNode> = Vec::new();

    for (idx, raw_line) in lines.iter().enumerate() {
        let expanded = raw_line.replace('\t', "    ");
        let trimmed = expanded.trim();
        if trimmed.is_empty() {
            continue;
        }
        let indent = expanded.len() - expanded.trim_start().len();
        let node = build_explain_node(idx + 1, trimmed);
        loop {
            let should_pop = match stack.last() {
                Some((top_indent, _)) => *top_indent >= indent,
                None => false,
            };
            if !should_pop {
                break;
            }
            if let Some((_, done)) = stack.pop() {
                attach_node(&mut stack, &mut roots, done);
            }
        }
        stack.push((indent, node));
    }
    while let Some((_, done)) = stack.pop() {
        attach_node(&mut stack, &mut roots, done);
    }
    mark_clickhouse_full_scans(&mut roots);
    roots
}

fn attach_node(
    stack: &mut [(usize, DbExplainNode)],
    roots: &mut Vec<DbExplainNode>,
    node: DbExplainNode,
) {
    if let Some((_, parent)) = stack.last_mut() {
        parent.children.push(node);
    } else {
        roots.push(node);
    }
}

/// 取首对圆括号内部文本（不处理嵌套括号，足够覆盖 EXPLAIN 单行括号信息）。
fn first_parenthesized(text: &str) -> Option<&str> {
    let start = text.find('(')?;
    let rest = &text[start + 1..];
    let end = rest.find(')')?;
    Some(rest[..end].trim())
}

fn looks_like_table_identifier(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '$' | '-'))
}

fn build_explain_node(seq: usize, line: &str) -> DbExplainNode {
    let trimmed = line.trim();
    let mut operation = trimmed
        .split(|c: char| c.is_whitespace() || c == '(' || c == ':')
        .next()
        .unwrap_or("")
        .to_string();
    if operation.is_empty() {
        // 形如 `(Expression)` / `(Aggregating)` 的 PIPELINE 节点，操作名取括号内首个词
        if let Some(inner) = first_parenthesized(trimmed) {
            operation = inner
                .split_whitespace()
                .next()
                .unwrap_or("PLAN")
                .to_string();
        }
    }
    if operation.is_empty() {
        operation = "PLAN".to_string();
    }

    let table_name = if operation.starts_with("ReadFrom") {
        first_parenthesized(trimmed)
            .map(|inner| inner.split(',').next().unwrap_or("").trim().to_string())
            .filter(|name| {
                !name.is_empty() && name != &operation && looks_like_table_identifier(name)
            })
    } else {
        None
    };
    let access_type = if operation.starts_with("ReadFrom") {
        Some(
            operation
                .trim_start_matches("ReadFrom")
                .trim_end_matches("Storage")
                .to_string(),
        )
        .filter(|s| !s.is_empty())
    } else {
        None
    };
    let filter_condition = trimmed
        .strip_prefix("Filter")
        .and_then(first_parenthesized)
        .map(str::to_string)
        .filter(|s| !s.is_empty());

    DbExplainNode {
        id: format!("ch-{seq}"),
        title: trimmed.to_string(),
        operation,
        table_name,
        access_type,
        index_name: None,
        possible_keys: vec![],
        estimated_rows: None,
        estimated_cost: None,
        filtered_pct: None,
        filter_condition,
        extra: vec![],
        is_full_table_scan: false,
        is_high_rows: false,
        warnings: vec![],
        children: vec![],
    }
}

fn collect_titles(nodes: &[DbExplainNode], out: &mut Vec<String>) {
    for node in nodes {
        out.push(node.title.clone());
        collect_titles(&node.children, out);
    }
}

/// 遍历树：`ReadFromMergeTree` 子树的 `PrimaryKey` 索引条件为 `Condition: true` 时标记全表扫描。
fn mark_clickhouse_full_scans(nodes: &mut [DbExplainNode]) {
    for node in nodes {
        if node.operation.starts_with("ReadFromMergeTree") {
            let full_scan = {
                let pk = find_pk_node(&node.children);
                pk.map(|pk| pk_condition_is_true(&pk.children))
                    .unwrap_or(false)
            };
            if full_scan {
                node.is_full_table_scan = true;
                let warning = format!(
                    "表 {} 的主键索引条件为 Condition: true，未裁剪数据范围，可能触发全表扫描",
                    node.table_name.as_deref().unwrap_or("<未知表>")
                );
                if !node.warnings.contains(&warning) {
                    node.warnings.push(warning);
                }
            }
        }
        mark_clickhouse_full_scans(&mut node.children);
    }
}

fn find_pk_node(nodes: &[DbExplainNode]) -> Option<&DbExplainNode> {
    for node in nodes {
        if node.title.trim() == "PrimaryKey" {
            return Some(node);
        }
        if let Some(found) = find_pk_node(&node.children) {
            return Some(found);
        }
    }
    None
}

fn pk_condition_is_true(nodes: &[DbExplainNode]) -> bool {
    let mut titles = Vec::new();
    collect_titles(nodes, &mut titles);
    titles.iter().any(|title| {
        title
            .strip_prefix("Condition:")
            .map(|value| value.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false)
    })
}

fn walk_summary(
    node: &DbExplainNode,
    has_full_table_scan: &mut bool,
    has_high_rows: &mut bool,
    max_rows: &mut Option<u64>,
    warnings: &mut Vec<String>,
    tables: &mut BTreeSet<String>,
) {
    if node.is_full_table_scan {
        *has_full_table_scan = true;
    }
    if node.is_high_rows {
        *has_high_rows = true;
    }
    if let Some(rows) = node.estimated_rows {
        *max_rows = Some(max_rows.map_or(rows, |cur| cur.max(rows)));
    }
    if let Some(table) = &node.table_name {
        let trimmed = table.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('<') {
            tables.insert(trimmed.to_string());
        }
    }
    for warning in &node.warnings {
        if !warnings.contains(warning) {
            warnings.push(warning.clone());
        }
    }
    for child in &node.children {
        walk_summary(
            child,
            has_full_table_scan,
            has_high_rows,
            max_rows,
            warnings,
            tables,
        );
    }
}

/// 汇总节点树为与前端 `ExplainPlanPanel` 兼容的 `DbExplainResult`（与 diagnostics 聚合口径一致）。
pub fn summarize_explain_result(
    engine: &str,
    executed_sql: &str,
    elapsed_ms: u64,
    nodes: Vec<DbExplainNode>,
    raw_plan: String,
) -> DbExplainResult {
    let mut has_full_table_scan = false;
    let mut has_high_rows = false;
    let mut max_rows: Option<u64> = None;
    let mut warnings: Vec<String> = Vec::new();
    let mut tables: BTreeSet<String> = BTreeSet::new();
    for node in &nodes {
        walk_summary(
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
        total_cost: None,
        estimated_rows: max_rows,
        has_full_table_scan,
        has_high_rows,
        warnings,
        involved_tables: tables.into_iter().collect(),
        nodes,
        raw_plan,
    }
}

/// 对已由 `sanitize_explain_target_sql` 清理过的只读 SQL 执行 ClickHouse 结构化 `EXPLAIN PLAN`。
///
/// 说明：`diagnostics::explain_sql` 的 ClickHouse 分支目前为扁平行解析，主线程可在此函数就绪后
/// 直接改为调用本函数（签名与本函数一致，无需新增依赖）。
pub async fn explain_clickhouse(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    target_sql: &str,
) -> OxiResult<DbExplainResult> {
    let start = Instant::now();
    let explain_stmt = format!("EXPLAIN PLAN {target_sql}");
    let res =
        crate::clickhouse::execute_query(conn_info, password, database, &explain_stmt).await?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let raw_lines: Vec<String> = res
        .rows
        .iter()
        .filter_map(|row| row.first().and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    let raw_plan = raw_lines.join("\n");
    let nodes = parse_explain_tree(&raw_lines);
    Ok(summarize_explain_result(
        "clickhouse",
        &explain_stmt,
        elapsed_ms,
        nodes,
        raw_plan,
    ))
}

/// 组装 ClickHouse 索引列表：主键、排序键（Order By）与 `system.data_skipping_indices` 跳数索引。
pub fn assemble_clickhouse_indexes(
    pk_cols: Vec<String>,
    sort_cols: Vec<String>,
    skipping: Vec<(String, String, Option<String>)>,
) -> Vec<DbIndexMeta> {
    let mut indexes = Vec::new();
    if !pk_cols.is_empty() {
        indexes.push(DbIndexMeta {
            name: "PRIMARY KEY".to_string(),
            columns: pk_cols,
            is_unique: false,
            is_primary: true,
            index_type: Some("MergeTree".to_string()),
            include_columns: Vec::new(),
            filter: None,
        });
    }
    if !sort_cols.is_empty() {
        indexes.push(DbIndexMeta {
            name: "ORDER BY (Sorting Key)".to_string(),
            columns: sort_cols,
            is_unique: false,
            is_primary: false,
            index_type: Some("SORTING".to_string()),
            include_columns: Vec::new(),
            filter: None,
        });
    }
    for (name, expr, idx_type) in skipping {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() {
            continue;
        }
        indexes.push(DbIndexMeta {
            name: trimmed_name.to_string(),
            columns: vec![expr.trim().to_string()],
            is_unique: false,
            is_primary: false,
            index_type: idx_type
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty()),
            include_columns: Vec::new(),
            filter: None,
        });
    }
    indexes
}

fn quote_ch_string_local(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// 当 `SHOW CREATE TABLE` 与 `system.tables.create_table_query` 均不可用时，按列元数据合成兜底 DDL。
pub fn build_clickhouse_ddl(
    database: &str,
    table: &str,
    columns: &[DbColumnMeta],
    engine: Option<&str>,
    partition_key: Option<&str>,
    sorting_key: Option<&str>,
    primary_key: Option<&str>,
) -> String {
    let mut lines: Vec<String> = Vec::with_capacity(columns.len());
    for col in columns {
        let mut line = format!(
            "    {} {}",
            crate::dialect::quote_ident(ConnectionKind::Clickhouse, &col.name),
            col.data_type.trim()
        );
        if let Some(default_expr) = col
            .default_value
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let kind = match col.extra.as_deref().map(str::trim) {
                Some(k) if !k.is_empty() && !k.eq_ignore_ascii_case("SORTING KEY") => k,
                _ => "DEFAULT",
            };
            line.push_str(&format!(" {kind} {default_expr}"));
        }
        if let Some(comment) = col
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            line.push_str(&format!(" COMMENT {}", quote_ch_string_local(comment)));
        }
        lines.push(line);
    }
    let engine_text = engine
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("MergeTree");
    // system.tables.engine 仅为引擎名（如 MergeTree），补全括号形态；已是完整表达式时原样保留
    let engine_expr = if engine_text.contains('(') || engine_text.chars().any(char::is_whitespace) {
        engine_text.to_string()
    } else {
        format!("{engine_text}()")
    };
    let mut ddl = format!(
        "CREATE TABLE {}.{}\n(\n{}\n)\nENGINE = {engine_expr}",
        crate::dialect::quote_ident(ConnectionKind::Clickhouse, database),
        crate::dialect::quote_ident(ConnectionKind::Clickhouse, table),
        lines.join(",\n"),
    );
    if let Some(partition) = partition_key.map(str::trim).filter(|s| !s.is_empty()) {
        ddl.push_str(&format!("\nPARTITION BY {partition}"));
    }
    if let Some(primary) = primary_key.map(str::trim).filter(|s| !s.is_empty()) {
        ddl.push_str(&format!("\nPRIMARY KEY {primary}"));
    }
    if let Some(sorting) = sorting_key.map(str::trim).filter(|s| !s.is_empty()) {
        ddl.push_str(&format!("\nORDER BY {sorting}"));
    }
    ddl
}

/// 读取 ClickHouse 表 DDL：优先 `SHOW CREATE TABLE`，回退 `system.tables.create_table_query`，
/// 再回退到按 `columns` + `system.tables` 引擎信息合成。
pub(crate) async fn fetch_table_ddl(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    db_name: &str,
    table: &str,
    columns: &[DbColumnMeta],
) -> Option<String> {
    let first_text_cell = |res: oxihelm_types::DbQueryResult| -> Option<String> {
        res.rows
            .first()
            .and_then(|row| row.first())
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let ddl_sql = format!(
        "SHOW CREATE TABLE {}.{}",
        crate::dialect::quote_ident(ConnectionKind::Clickhouse, db_name),
        crate::dialect::quote_ident(ConnectionKind::Clickhouse, table)
    );
    if let Ok(res) =
        crate::clickhouse::execute_query(conn_info, password, Some(db_name), &ddl_sql).await
    {
        if let Some(ddl) = first_text_cell(res) {
            return Some(ddl);
        }
    }
    let escaped_db = db_name.replace('\\', "\\\\").replace('\'', "\\'");
    let escaped_table = table.replace('\\', "\\\\").replace('\'', "\\'");
    let create_sql = format!(
        "SELECT create_table_query FROM system.tables WHERE database = '{escaped_db}' AND name = '{escaped_table}'"
    );
    if let Ok(res) =
        crate::clickhouse::execute_query(conn_info, password, Some(db_name), &create_sql).await
    {
        if let Some(ddl) = first_text_cell(res) {
            return Some(ddl);
        }
    }
    let meta_sql = format!(
        "SELECT engine, partition_key, sorting_key, primary_key FROM system.tables WHERE database = '{escaped_db}' AND name = '{escaped_table}'"
    );
    let res = crate::clickhouse::execute_query(conn_info, password, Some(db_name), &meta_sql)
        .await
        .ok()?;
    let row = res.rows.first()?;
    let text_at = |idx: usize| -> Option<&str> { row.get(idx).and_then(|v| v.as_str()) };
    Some(build_clickhouse_ddl(
        db_name,
        table,
        columns,
        text_at(0),
        text_at(1),
        text_at(2),
        text_at(3),
    ))
}

#[cfg(test)]
#[path = "../tests/engine_depth_clickhouse_tests.rs"]
mod tests;
