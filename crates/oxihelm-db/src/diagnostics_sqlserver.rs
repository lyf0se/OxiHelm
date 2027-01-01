//! SQL Server `SET SHOWPLAN_ALL ON` 执行计划解析（独立模块，避免撑大 `diagnostics.rs`）。
//!
//! 流程：同一连接依次执行 `SET SHOWPLAN_ALL ON` → 目标只读 SQL（仅编译不执行）→
//! `SET SHOWPLAN_ALL OFF`，读取 `StmtText / NodeId / Parent / PhysicalOp / EstimateRows /
//! TotalSubtreeCost / Argument / Warnings` 列还原计划树；解析函数为纯函数，便于离线单测。

use std::collections::{BTreeSet, HashMap};
use std::time::Instant;

use futures_util::TryStreamExt;
use oxihelm_types::{ConnectionSummary, DbExplainNode, DbExplainResult, OxiError, OxiResult};
use serde_json::Value as JsonValue;
use tiberius::QueryItem;

use crate::diagnostics::{finalize_explain_result, json_to_f64, json_to_i64, HIGH_ROWS_THRESHOLD};
use crate::sqlserver::{row_to_json_vec, MssqlClient};

const MAX_PLAN_ROWS: usize = 5000;

/// 执行 SQL Server 只读查询的 SHOWPLAN_ALL 并解析为统一执行计划树。
pub(crate) async fn explain_sqlserver(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    target_sql: &str,
) -> OxiResult<DbExplainResult> {
    let start = Instant::now();
    let mut client = crate::sqlserver::open_client(conn_info, secret, database).await?;
    run_batch(&mut client, "SET SHOWPLAN_ALL ON").await?;
    let (columns, rows) = match run_batch(&mut client, target_sql).await {
        Ok(res) => res,
        Err(e) => {
            let _ = run_batch(&mut client, "SET SHOWPLAN_ALL OFF").await;
            return Err(e);
        }
    };
    let _ = run_batch(&mut client, "SET SHOWPLAN_ALL OFF").await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let executed_sql = format!("SET SHOWPLAN_ALL ON; {target_sql}");
    parse_showplan_all_rows(&columns, &rows, &executed_sql, elapsed_ms)
}

/// 通过原始 TDS 批处理执行 SQL 并归集第一个结果集（`SET SHOWPLAN_ALL` 只在当前会话生效）。
async fn run_batch(
    client: &mut MssqlClient,
    sql: &str,
) -> OxiResult<(Vec<String>, Vec<Vec<JsonValue>>)> {
    let mut stream = client
        .simple_query(sql)
        .await
        .map_err(|e| OxiError::Execution(format!("SQL Server SHOWPLAN 执行失败: {e}")))?;
    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<JsonValue>> = Vec::new();
    while let Some(item) = stream
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server SHOWPLAN 结果失败: {e}")))?
    {
        match item {
            QueryItem::Metadata(meta) => {
                columns = meta
                    .columns()
                    .iter()
                    .map(|c| String::from(c.name()))
                    .collect();
                rows.clear();
            }
            QueryItem::Row(row) => {
                if rows.len() < MAX_PLAN_ROWS {
                    rows.push(row_to_json_vec(row));
                }
            }
            QueryItem::RowsAffected(_) => {}
        }
    }
    Ok((columns, rows))
}

fn find_col(columns: &[String], name: &str) -> Option<usize> {
    columns.iter().position(|c| c.eq_ignore_ascii_case(name))
}

fn cell_str(row: &[JsonValue], idx: Option<usize>) -> Option<String> {
    idx.and_then(|i| row.get(i)).and_then(|v| match v {
        JsonValue::String(s) => Some(s.clone()),
        JsonValue::Null | JsonValue::Object(_) | JsonValue::Array(_) => None,
        other => Some(other.to_string()),
    })
}

struct RawPlanRow {
    node_id: i64,
    parent_id: Option<i64>,
    node: DbExplainNode,
}

/// 解析 SHOWPLAN_ALL 结果集为 `DbExplainResult`（纯函数）。
pub(crate) fn parse_showplan_all_rows(
    columns: &[String],
    rows: &[Vec<JsonValue>],
    executed_sql: &str,
    elapsed_ms: u64,
) -> OxiResult<DbExplainResult> {
    let idx_text = find_col(columns, "StmtText");
    let idx_node = find_col(columns, "NodeId");
    let idx_parent = find_col(columns, "Parent");
    let idx_phys = find_col(columns, "PhysicalOp");
    let idx_logical = find_col(columns, "LogicalOp");
    let idx_arg = find_col(columns, "Argument");
    let idx_rows = find_col(columns, "EstimateRows");
    let idx_cost = find_col(columns, "TotalSubtreeCost");
    let idx_warn = find_col(columns, "Warnings");
    if idx_text.is_none() || idx_node.is_none() {
        return Err(OxiError::Execution(
            "SQL Server SHOWPLAN_ALL 未返回 StmtText/NodeId 列，无法解析执行计划".into(),
        ));
    }

    let mut parsed: Vec<RawPlanRow> = Vec::new();
    let mut raw_lines: Vec<String> = Vec::new();
    let mut max_cost: Option<f64> = None;
    for (order, row) in rows.iter().enumerate() {
        let stmt_text = cell_str(row, idx_text).unwrap_or_default();
        if stmt_text.trim().is_empty() && cell_str(row, idx_phys).is_none() {
            continue;
        }
        raw_lines.push(stmt_text.clone());
        let node_id = idx_node
            .and_then(|i| row.get(i))
            .and_then(json_to_i64)
            .unwrap_or(order as i64);
        let parent_id = idx_parent
            .and_then(|i| row.get(i))
            .and_then(json_to_i64)
            .filter(|p| *p >= 0);
        let physical_op = cell_str(row, idx_phys)
            .unwrap_or_default()
            .trim()
            .to_string();
        let logical_op = cell_str(row, idx_logical)
            .unwrap_or_default()
            .trim()
            .to_string();
        let argument = cell_str(row, idx_arg).unwrap_or_default();
        let estimated_rows = idx_rows
            .and_then(|i| row.get(i))
            .and_then(json_to_f64)
            .filter(|v| *v >= 0.0)
            .map(|v| v.round() as u64);
        let cost = idx_cost
            .and_then(|i| row.get(i))
            .and_then(json_to_f64)
            .filter(|v| *v >= 0.0);
        if let Some(c) = cost {
            max_cost = Some(max_cost.map_or(c, |cur| cur.max(c)));
        }
        let warning_text = cell_str(row, idx_warn).unwrap_or_default();
        let table_name = extract_object_table(&argument);
        let index_name = extract_object_index(&argument);
        let lower_phys = physical_op.to_ascii_lowercase();
        let is_full_table_scan =
            matches!(lower_phys.as_str(), "table scan" | "clustered index scan");
        let is_high_rows =
            !physical_op.is_empty() && estimated_rows.is_some_and(|r| r >= HIGH_ROWS_THRESHOLD);

        let mut warnings = Vec::new();
        if is_full_table_scan {
            warnings.push(format!(
                "SQL Server 全表/聚集索引扫描（{physical_op}）：表 `{}` 未走索引查找",
                table_name.as_deref().unwrap_or("unknown")
            ));
        }
        if is_high_rows {
            warnings.push(format!(
                "估算扫描行数偏高（{} 行 ≥ {}），建议检查过滤条件或索引",
                estimated_rows.unwrap_or(0),
                HIGH_ROWS_THRESHOLD
            ));
        }
        if !warning_text.trim().is_empty() {
            warnings.push(format!("SQL Server 计划警告: {}", warning_text.trim()));
        }
        let mut extra = Vec::new();
        if !logical_op.is_empty() && !logical_op.eq_ignore_ascii_case(&physical_op) {
            extra.push(format!("LogicalOp: {logical_op}"));
        }
        let filter_condition = extract_predicate(&argument);

        let title = match (&table_name, physical_op.is_empty()) {
            (Some(t), false) => format!("{physical_op} {t}"),
            (None, false) => physical_op.clone(),
            (_, true) => {
                if stmt_text.trim().is_empty() {
                    "STATEMENT".to_string()
                } else {
                    stmt_text.trim().to_string()
                }
            }
        };
        let operation = if physical_op.is_empty() {
            "STATEMENT".to_string()
        } else {
            physical_op.clone()
        };
        let node = DbExplainNode {
            id: format!("mssql-{node_id}-{order}"),
            title,
            operation,
            table_name: table_name.clone(),
            access_type: (!logical_op.is_empty()).then_some(logical_op),
            index_name,
            possible_keys: vec![],
            estimated_rows,
            estimated_cost: cost,
            filtered_pct: None,
            filter_condition,
            extra,
            is_full_table_scan,
            is_high_rows,
            warnings,
            children: vec![],
        };
        parsed.push(RawPlanRow {
            node_id,
            parent_id,
            node,
        });
    }

    let existing: BTreeSet<i64> = parsed.iter().map(|r| r.node_id).collect();
    let mut children_map: HashMap<i64, Vec<usize>> = HashMap::new();
    let mut roots: Vec<usize> = Vec::new();
    for (idx, item) in parsed.iter().enumerate() {
        match item.parent_id {
            Some(pid) if existing.contains(&pid) && pid != item.node_id => {
                children_map.entry(pid).or_default().push(idx);
            }
            _ => roots.push(idx),
        }
    }
    fn assemble(
        idx: usize,
        rows: &[RawPlanRow],
        children_map: &HashMap<i64, Vec<usize>>,
        visited: &mut BTreeSet<usize>,
    ) -> DbExplainNode {
        let mut node = rows[idx].node.clone();
        if !visited.insert(idx) {
            return node;
        }
        if let Some(child_idxs) = children_map.get(&rows[idx].node_id) {
            for &c in child_idxs {
                node.children.push(assemble(c, rows, children_map, visited));
            }
        }
        node
    }
    let mut visited = BTreeSet::new();
    let nodes: Vec<DbExplainNode> = roots
        .into_iter()
        .map(|idx| assemble(idx, &parsed, &children_map, &mut visited))
        .collect();
    if nodes.is_empty() {
        return Err(OxiError::Execution(
            "SQL Server SHOWPLAN_ALL 返回空计划，无法生成执行计划树".into(),
        ));
    }
    Ok(finalize_explain_result(
        "sqlserver",
        executed_sql,
        elapsed_ms,
        max_cost,
        nodes,
        raw_lines.join("\n"),
    ))
}

/// 从 `OBJECT:([db].[schema].[table].[index])` 参数中提取对象名（表为第 3 段，索引为第 4 段）。
fn split_object_parts(argument: &str) -> Vec<String> {
    let Some(start) = argument.find("OBJECT:(") else {
        return Vec::new();
    };
    let rest = &argument[start + "OBJECT:(".len()..];
    let Some(end) = rest.find(')') else {
        return Vec::new();
    };
    rest[..end]
        .split("].[")
        .map(|p| p.trim_matches(|c| c == '[' || c == ']').to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

fn extract_object_table(argument: &str) -> Option<String> {
    let parts = split_object_parts(argument);
    match parts.len() {
        0 => None,
        1 | 2 => parts.last().cloned(),
        _ => parts.get(2).cloned(),
    }
}

fn extract_object_index(argument: &str) -> Option<String> {
    let parts = split_object_parts(argument);
    if parts.len() >= 4 {
        Some(parts[3].clone())
    } else {
        None
    }
}

/// 从 `SEEK:(...)` / `WHERE:(...)` 参数中提取谓词表达式（括号配对截取）。
fn extract_predicate(argument: &str) -> Option<String> {
    for marker in ["SEEK:(", "WHERE:("] {
        if let Some(pos) = argument.find(marker) {
            let start = pos + marker.len();
            let bytes = argument.as_bytes();
            let mut depth = 1i32;
            let mut end = None;
            for (i, b) in bytes.iter().enumerate().skip(start) {
                match b {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = Some(i);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            if let Some(e) = end {
                let expr = argument[start..e].trim();
                if !expr.is_empty() {
                    return Some(expr.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn showplan_columns() -> Vec<String> {
        [
            "StmtText",
            "StmtId",
            "NodeId",
            "Parent",
            "PhysicalOp",
            "LogicalOp",
            "Argument",
            "EstimateRows",
            "TotalSubtreeCost",
            "Warnings",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    }

    #[test]
    fn parse_showplan_builds_hierarchy_and_flags_full_scan() {
        let cols = showplan_columns();
        let rows = vec![
            vec![
                json!("SELECT * FROM dbo.users WHERE id > 1"),
                json!(1),
                json!(0),
                JsonValue::Null,
                json!(""),
                json!(""),
                json!(""),
                json!(0.0),
                json!(0.5),
                json!(""),
            ],
            vec![
                json!("  |--Clustered Index Scan(OBJECT:([shop].[dbo].[users].[PK_users]), WHERE:([id]>(1)))"),
                json!(1),
                json!(1),
                json!(0),
                json!("Clustered Index Scan"),
                json!("Clustered Index Scan"),
                json!("OBJECT:([shop].[dbo].[users].[PK_users]), WHERE:([id]>(1))"),
                json!(12000.0),
                json!(0.5),
                json!(""),
            ],
        ];
        let plan =
            parse_showplan_all_rows(&cols, &rows, "SET SHOWPLAN_ALL ON; SELECT ...", 7).unwrap();
        assert_eq!(plan.engine, "sqlserver");
        assert_eq!(plan.nodes.len(), 1);
        let root = &plan.nodes[0];
        assert_eq!(root.children.len(), 1);
        let child = &root.children[0];
        assert_eq!(child.operation, "Clustered Index Scan");
        assert_eq!(child.table_name.as_deref(), Some("users"));
        assert_eq!(child.index_name.as_deref(), Some("PK_users"));
        assert_eq!(child.estimated_rows, Some(12000));
        assert!(child.is_full_table_scan);
        assert!(child.is_high_rows);
        assert_eq!(child.filter_condition.as_deref(), Some("[id]>(1)"));
        assert!(plan.has_full_table_scan);
        assert!(plan.has_high_rows);
        assert!(plan.involved_tables.contains(&"users".to_string()));
        assert_eq!(plan.total_cost, Some(0.5));
        assert!(plan.raw_plan.contains("Clustered Index Scan"));
    }

    #[test]
    fn parse_showplan_seek_is_not_full_scan_and_missing_columns_rejected() {
        let cols = showplan_columns();
        let rows = vec![
            vec![
                json!("SELECT * FROM dbo.orders WHERE id = 1"),
                json!(1),
                json!(0),
                JsonValue::Null,
                json!(""),
                json!(""),
                json!(""),
                json!(0.0),
                json!(0.1),
                json!(""),
            ],
            vec![
                json!("  |--Index Seek"),
                json!(1),
                json!(1),
                json!(0),
                json!("Index Seek"),
                json!("Index Seek"),
                json!("OBJECT:([shop].[dbo].[orders].[IX_orders_id]), SEEK:([id]=(1)) ORDER BY ([id] ASC)"),
                json!(1.0),
                json!(0.1),
                json!(""),
            ],
        ];
        let plan =
            parse_showplan_all_rows(&cols, &rows, "SET SHOWPLAN_ALL ON; SELECT ...", 3).unwrap();
        let child = &plan.nodes[0].children[0];
        assert!(!child.is_full_table_scan);
        assert!(!plan.has_full_table_scan);
        assert_eq!(child.table_name.as_deref(), Some("orders"));
        assert_eq!(child.index_name.as_deref(), Some("IX_orders_id"));
        assert_eq!(child.filter_condition.as_deref(), Some("[id]=(1)"));

        let err = parse_showplan_all_rows(&["foo".to_string()], &[], "x", 1).unwrap_err();
        assert!(err.to_string().contains("SHOWPLAN_ALL"));
    }
}
