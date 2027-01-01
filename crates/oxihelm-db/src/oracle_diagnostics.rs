//! Oracle 只读诊断：`V$SESSION` 活跃会话解析与 `PLAN_TABLE` 执行计划解析（纯函数可离线单测）。

use std::collections::{BTreeSet, HashMap};

use oracle_rs::{Row, Value};
use oxihelm_types::{DbActiveSession, DbExplainNode, DbExplainResult, OxiError, OxiResult};

use crate::diagnostics::{finalize_explain_result, HIGH_ROWS_THRESHOLD, SLOW_QUERY_THRESHOLD_SECS};

/// `V$SESSION` 用户会话查询（关联 `V$SQL` 取当前 SQL 文本）。
pub const LIST_SESSIONS_SQL: &str =
    "SELECT s.SID, s.SERIAL#, s.USERNAME, s.MACHINE, s.PROGRAM, s.STATUS, s.STATE, \
s.LAST_CALL_ET, q.SQL_TEXT, SYS_CONTEXT('USERENV','SID') AS CUR_SID \
FROM V$SESSION s LEFT JOIN V$SQL q ON q.SQL_ID = s.SQL_ID AND q.CHILD_NUMBER = s.SQL_CHILD_NUMBER \
WHERE s.TYPE = 'USER' ORDER BY s.LAST_CALL_ET DESC";

/// `PLAN_TABLE` 结构化计划行查询（绑定 `:1` = STATEMENT_ID）。
pub const EXPLAIN_PLAN_SQL: &str =
    "SELECT ID, PARENT_ID, OPERATION, OPTIONS, OBJECT_NAME, COST, CARDINALITY, \
ACCESS_PREDICATES, FILTER_PREDICATES FROM PLAN_TABLE WHERE STATEMENT_ID = :1 ORDER BY ID";

/// Oracle `PLAN_TABLE.STATEMENT_ID` 列宽上限（VARCHAR2(30)）。
pub const MAX_EXPLAIN_STATEMENT_ID_LEN: usize = 30;

/// 生成不超过 30 字符的定长 STATEMENT_ID：`OXH_<pid 十六进制>_<低 48 位纳秒十六进制>`（最长 25 字符）。
pub(crate) fn explain_statement_id(pid: u32, nanos: u128) -> String {
    let short = (nanos as u64) & 0x0000_FFFF_FFFF_FFFF;
    format!("OXH_{pid:x}_{short:x}")
}

/// 跳过前导空白与 `--` / `/* ... */` 注释后提取首个 SQL 关键字（大写）；
/// 以 `(` 开头返回 `"("`（括号包裹的 SELECT），空/仅注释返回空串。
pub(crate) fn first_sql_keyword(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut i = 0usize;
    loop {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes[i..].starts_with(b"--") {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i..].starts_with(b"/*") {
            match sql[i + 2..].find("*/") {
                Some(pos) => {
                    i += 2 + pos + 2;
                    continue;
                }
                None => return String::new(),
            }
        }
        break;
    }
    if i >= bytes.len() {
        return String::new();
    }
    if bytes[i] == b'(' {
        return "(".into();
    }
    let rest = &sql[i..];
    let end = rest
        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .unwrap_or(rest.len());
    rest[..end].to_ascii_uppercase()
}

fn cell_text(row: &Row, idx: usize) -> Option<String> {
    match row.get(idx)? {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Integer(i) => Some(i.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Number(n) => n
            .to_i64()
            .map(|v| v.to_string())
            .ok()
            .or_else(|| n.to_f64().ok().map(|v| v.to_string())),
        _ => None,
    }
}

fn cell_i64(row: &Row, idx: usize) -> Option<i64> {
    match row.get(idx)? {
        Value::Integer(i) => Some(*i),
        Value::Float(f) => Some(*f as i64),
        Value::Number(n) => n.to_i64().ok(),
        _ => None,
    }
}

fn cell_f64(row: &Row, idx: usize) -> Option<f64> {
    match row.get(idx)? {
        Value::Float(f) => Some(*f),
        Value::Integer(i) => Some(*i as f64),
        Value::Number(n) => n.to_f64().ok(),
        _ => None,
    }
}

/// 解析 `LIST_SESSIONS_SQL` 结果：列 0 SID / 1 SERIAL# / 2 USERNAME / 3 MACHINE / 4 PROGRAM /
/// 5 STATUS / 6 STATE / 7 LAST_CALL_ET / 8 SQL_TEXT / 9 CUR_SID。
pub fn parse_sessions(rows: &[Row]) -> Vec<DbActiveSession> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(sid) = cell_i64(row, 0) else {
            continue;
        };
        let serial = cell_i64(row, 1).unwrap_or(0);
        let user = cell_text(row, 2).unwrap_or_default();
        let host = cell_text(row, 3).unwrap_or_default();
        let program = cell_text(row, 4).unwrap_or_default();
        let status = cell_text(row, 5).unwrap_or_default();
        let state_text = cell_text(row, 6).unwrap_or_default();
        let duration_secs = cell_i64(row, 7).unwrap_or(0).max(0) as u64;
        let query = cell_text(row, 8).filter(|q| !q.is_empty());
        let cur_sid = cell_i64(row, 9);
        let is_current = cur_sid == Some(sid);
        let state = if state_text.is_empty() {
            status.clone()
        } else {
            state_text.clone()
        };
        // V$SESSION.STATUS 才是 ACTIVE/INACTIVE；STATE 是等待状态（WAITING / ON CPU 等）
        let active = status.eq_ignore_ascii_case("ACTIVE");
        out.push(DbActiveSession {
            session_id: format!("{sid},{serial}"),
            user,
            host,
            database: None,
            command: if program.is_empty() { status } else { program },
            state,
            duration_secs,
            query,
            is_current,
            is_slow: active && !is_current && duration_secs >= SLOW_QUERY_THRESHOLD_SECS,
        });
    }
    out
}

struct PlanRow {
    node_id: i64,
    parent_id: Option<i64>,
    node: DbExplainNode,
}

/// 解析 `EXPLAIN_PLAN_SQL` 结果并构建统一执行计划树。
pub fn parse_explain_plan(
    rows: &[Row],
    executed_sql: &str,
    elapsed_ms: u64,
) -> OxiResult<DbExplainResult> {
    let mut raw_lines = Vec::new();
    let mut parsed: Vec<PlanRow> = Vec::new();
    let mut max_cost: Option<f64> = None;
    let mut seq = 0usize;
    for row in rows {
        let Some(id) = cell_i64(row, 0) else {
            continue;
        };
        let parent_id = cell_i64(row, 1).filter(|p| *p >= 0 && *p != id);
        let op = cell_text(row, 2).unwrap_or_default();
        let options = cell_text(row, 3).unwrap_or_default();
        let object = cell_text(row, 4).filter(|o| !o.is_empty());
        let cost = cell_f64(row, 5).filter(|c| *c >= 0.0);
        let cardinality = cell_i64(row, 6).filter(|c| *c >= 0).map(|c| c as u64);
        let access_pred = cell_text(row, 7).filter(|p| !p.is_empty());
        let filter_pred = cell_text(row, 8).filter(|p| !p.is_empty());
        if let Some(c) = cost {
            max_cost = Some(max_cost.map_or(c, |cur| cur.max(c)));
        }
        let op_upper = op.to_ascii_uppercase();
        let options_upper = options.to_ascii_uppercase();
        let is_index_op = op_upper.contains("INDEX");
        let (table_name, index_name) = if is_index_op {
            (None, object.clone())
        } else {
            (object.clone(), None)
        };
        let is_full_table_scan = op_upper == "TABLE ACCESS" && options_upper == "FULL";
        let is_high_rows = cardinality.is_some_and(|c| c >= HIGH_ROWS_THRESHOLD);
        let operation = if options.is_empty() {
            op.clone()
        } else {
            format!("{op} {options}")
        };
        let title = match &object {
            Some(o) if !o.is_empty() => format!("{operation} {o}"),
            _ => operation.clone(),
        };
        let mut warnings = Vec::new();
        if is_full_table_scan {
            warnings.push(format!(
                "Oracle 全表扫描（TABLE ACCESS FULL）：表 `{}` 未使用索引",
                object.as_deref().unwrap_or("unknown")
            ));
        }
        if is_high_rows {
            warnings.push(format!(
                "估算扫描行数偏高（{} 行 ≥ {}），建议检查过滤条件或索引",
                cardinality.unwrap_or(0),
                HIGH_ROWS_THRESHOLD
            ));
        }
        // ACCESS_PREDICATES（访问路径谓词）与 FILTER_PREDICATES（过滤谓词）共存时全部保留
        let filter_condition = match (access_pred, filter_pred) {
            (Some(a), Some(f)) => Some(format!("{a} AND {f}")),
            (Some(a), None) => Some(a),
            (None, Some(f)) => Some(f),
            (None, None) => None,
        };
        seq += 1;
        raw_lines.push(format!(
            "{id} {} {} rows={} cost={}",
            operation,
            object.as_deref().unwrap_or(""),
            cardinality.unwrap_or(0),
            cost.unwrap_or(0.0)
        ));
        let node = DbExplainNode {
            id: format!("oracle-{id}-{seq}"),
            title,
            operation,
            table_name,
            access_type: (!options.is_empty()).then_some(options),
            index_name,
            possible_keys: vec![],
            estimated_rows: cardinality,
            estimated_cost: cost,
            filtered_pct: None,
            filter_condition,
            extra: vec![],
            is_full_table_scan,
            is_high_rows,
            warnings,
            children: vec![],
        };
        parsed.push(PlanRow {
            node_id: id,
            parent_id,
            node,
        });
    }
    if parsed.is_empty() {
        return Err(OxiError::Execution(
            "Oracle EXPLAIN PLAN 未返回计划行：请确认当前账号可用 PLAN_TABLE 且 SQL 可被解析"
                .into(),
        ));
    }
    let existing: BTreeSet<i64> = parsed.iter().map(|p| p.node_id).collect();
    let mut children_map: HashMap<i64, Vec<usize>> = HashMap::new();
    let mut roots = Vec::new();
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
        rows: &[PlanRow],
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
    Ok(finalize_explain_result(
        "oracle",
        executed_sql,
        elapsed_ms,
        max_cost,
        nodes,
        raw_lines.join("\n"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> Value {
        Value::String(v.into())
    }

    #[test]
    fn parses_oracle_sessions_with_current_and_slow_flags() {
        let rows = vec![
            Row::new(vec![
                Value::Integer(101),
                Value::Integer(5001),
                s("SCOTT"),
                s("app-host"),
                s("JDBC Thin Client"),
                s("ACTIVE"),
                s("WAITING"),
                Value::Integer(12),
                s("SELECT * FROM emp"),
                Value::Integer(200),
            ]),
            Row::new(vec![
                Value::Integer(200),
                Value::Integer(9),
                s("SCOTT"),
                s("app-host"),
                s("sqlplus"),
                s("INACTIVE"),
                s("WAITING"),
                Value::Integer(0),
                Value::Null,
                Value::Integer(200),
            ]),
        ];
        let sessions = parse_sessions(&rows);
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].session_id, "101,5001");
        assert_eq!(sessions[0].command, "JDBC Thin Client");
        assert_eq!(sessions[0].query.as_deref(), Some("SELECT * FROM emp"));
        assert!(sessions[0].is_slow && !sessions[0].is_current);
        assert_eq!(sessions[0].state, "WAITING");
        assert!(sessions[1].is_current && !sessions[1].is_slow);
        assert!(sessions[1].query.is_none());
    }

    #[test]
    fn first_sql_keyword_skips_leading_comments() {
        assert_eq!(
            first_sql_keyword("  -- note\n/* block */ select 1 from dual"),
            "SELECT"
        );
        assert_eq!(
            first_sql_keyword("/* only comment */ WITH x AS (SELECT 1) SELECT * FROM x"),
            "WITH"
        );
        assert_eq!(first_sql_keyword("(SELECT 1 FROM DUAL)"), "(");
        assert_eq!(first_sql_keyword("-- unterminated"), "");
        assert_eq!(first_sql_keyword("/* unterminated"), "");
        assert_eq!(first_sql_keyword("UPDATE t SET a = 1"), "UPDATE");
    }

    #[test]
    fn explain_statement_id_never_exceeds_plan_table_limit() {
        for pid in [0u32, 1, std::process::id(), 99_999, u32::MAX] {
            for nanos in [0u128, 1, 123_456_789, u64::MAX as u128, u128::MAX] {
                let id = explain_statement_id(pid, nanos);
                assert!(id.starts_with("OXH_"), "{id}");
                assert!(
                    id.len() <= MAX_EXPLAIN_STATEMENT_ID_LEN,
                    "STATEMENT_ID 超长（{} > {MAX_EXPLAIN_STATEMENT_ID_LEN}）: {id}",
                    id.len()
                );
                assert!(id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
            }
        }
        assert!(explain_statement_id(100_000, 9_999_999_999_999).len() <= 30);
    }

    #[test]
    fn parses_oracle_plan_tree_and_flags_full_table_scan() {
        let rows = vec![
            Row::new(vec![
                Value::Integer(0),
                Value::Null,
                s("SELECT STATEMENT"),
                s(""),
                Value::Null,
                Value::Float(3.5),
                Value::Integer(1),
                Value::Null,
                Value::Null,
            ]),
            Row::new(vec![
                Value::Integer(1),
                Value::Integer(0),
                s("TABLE ACCESS"),
                s("FULL"),
                s("EMP"),
                Value::Float(3.0),
                Value::Integer(15000),
                s("\"DEPT_ID\"=10"),
                s("\"SAL\">100"),
            ]),
            Row::new(vec![
                Value::Integer(2),
                Value::Integer(1),
                s("INDEX UNIQUE SCAN"),
                s("UNIQUE SCAN"),
                s("PK_EMP"),
                Value::Float(0.1),
                Value::Integer(1),
                s("ROWID=:B1"),
                Value::Null,
            ]),
        ];
        let plan = parse_explain_plan(&rows, "EXPLAIN PLAN ...", 5).unwrap();
        assert_eq!(plan.engine, "oracle");
        assert_eq!(plan.nodes.len(), 1);
        let root = &plan.nodes[0];
        assert_eq!(root.children.len(), 1);
        let table_node = &root.children[0];
        assert_eq!(table_node.operation, "TABLE ACCESS FULL");
        assert_eq!(table_node.table_name.as_deref(), Some("EMP"));
        assert!(table_node.is_full_table_scan);
        assert!(table_node.is_high_rows);
        assert_eq!(
            table_node.filter_condition.as_deref(),
            Some("\"DEPT_ID\"=10 AND \"SAL\">100")
        );
        let idx_node = &table_node.children[0];
        assert_eq!(idx_node.index_name.as_deref(), Some("PK_EMP"));
        assert_eq!(idx_node.filter_condition.as_deref(), Some("ROWID=:B1"));
        assert!(idx_node.table_name.is_none());
        assert!(!idx_node.is_full_table_scan);
        assert_eq!(plan.total_cost, Some(3.5));
        assert!(plan.has_full_table_scan && plan.has_high_rows);
        assert!(plan.involved_tables.contains(&"EMP".to_string()));

        let err = parse_explain_plan(&[], "x", 1).unwrap_err();
        assert!(err.to_string().contains("PLAN_TABLE"));
    }
}
