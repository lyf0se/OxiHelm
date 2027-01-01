//! SQLite `EXPLAIN QUERY PLAN` 解析器（独立模块，避免撑大 `diagnostics.rs`）。

use std::collections::{BTreeSet, HashMap};

use oxihelm_types::{DbExplainNode, DbExplainResult, DbQueryResult};

use crate::diagnostics::{finalize_explain_result, json_to_i64};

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
