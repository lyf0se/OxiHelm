//! MySQL / MariaDB EXPLAIN 解析器（`FORMAT=JSON` 树形解析 + 传统表格降级）。

use oxihelm_types::{DbExplainNode, DbExplainResult, DbQueryResult, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use crate::diagnostics::{
    finalize_explain_result, json_to_f64, json_to_u64, next_id, HIGH_ROWS_THRESHOLD,
};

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
