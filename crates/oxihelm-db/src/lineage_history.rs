//! 查询历史 SQL 的跨表等值谓词提取（`historyHint` 级血缘证据，支持 `WITH` CTE 穿透）。

use std::collections::{BTreeMap, BTreeSet};

use oxihelm_types::ConnectionKind;
use sqlparser::ast::{
    BinaryOperator, Expr, Ident, JoinConstraint, JoinOperator, Query, Select, SetExpr, Statement,
    TableFactor, TableWithJoins,
};

use crate::lineage_ast::{
    build_context, build_cte_environment, build_table_lookup, parse_statements, resolve_table_name,
    ColumnRef, CteEnvironment, QueryContext, TableLookup,
};

/// 查询历史中的跨表等值谓词推测（`left = right`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryHint {
    pub left: ColumnRef,
    pub right: ColumnRef,
}

/// 解析单列引用表达式（`col` / `table.col`，CTE 列展开为底层基础列）。
fn expr_as_column_refs(expr: &Expr, ctx: &QueryContext) -> Vec<ColumnRef> {
    match expr {
        Expr::Identifier(id) => ctx.resolve_column_refs(std::slice::from_ref(id)),
        Expr::CompoundIdentifier(parts) => ctx.resolve_column_refs(parts),
        Expr::Nested(inner) => expr_as_column_refs(inner, ctx),
        _ => Vec::new(),
    }
}

fn collect_equalities(expr: &Expr, ctx: &QueryContext, out: &mut Vec<HistoryHint>) {
    match expr {
        Expr::BinaryOp {
            left,
            op: BinaryOperator::And,
            right,
        } => {
            collect_equalities(left, ctx, out);
            collect_equalities(right, ctx, out);
        }
        Expr::BinaryOp {
            left,
            op: BinaryOperator::Eq,
            right,
        } => {
            let lefts = expr_as_column_refs(left, ctx);
            let rights = expr_as_column_refs(right, ctx);
            for a in &lefts {
                for b in &rights {
                    if a.table.eq_ignore_ascii_case(&b.table)
                        && a.column.eq_ignore_ascii_case(&b.column)
                    {
                        continue;
                    }
                    out.push(HistoryHint {
                        left: a.clone(),
                        right: b.clone(),
                    });
                }
            }
        }
        Expr::Nested(inner) => collect_equalities(inner, ctx, out),
        _ => {}
    }
}

fn join_constraint(constraint: &JoinConstraint) -> Option<&Expr> {
    match constraint {
        JoinConstraint::On(expr) => Some(expr),
        _ => None,
    }
}

fn join_constraint_using(constraint: &JoinConstraint) -> Option<&[Ident]> {
    match constraint {
        JoinConstraint::Using(cols) => Some(cols),
        _ => None,
    }
}

fn join_operator_constraint(op: &JoinOperator) -> Option<&JoinConstraint> {
    match op {
        JoinOperator::Inner(c)
        | JoinOperator::LeftOuter(c)
        | JoinOperator::RightOuter(c)
        | JoinOperator::FullOuter(c)
        | JoinOperator::Semi(c)
        | JoinOperator::LeftSemi(c)
        | JoinOperator::RightSemi(c)
        | JoinOperator::Anti(c)
        | JoinOperator::LeftAnti(c)
        | JoinOperator::RightAnti(c) => Some(c),
        _ => None,
    }
}

fn analyze_history_select(
    select: &Select,
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<HistoryHint>,
) {
    let ctx = build_context(select, lookup, table_columns, cte_env);
    // 先收集 JOIN ON / USING 的结构性关联，再收集 WHERE / HAVING 谓词；去重时保留先出现者
    for twj in &select.from {
        collect_join_equalties(twj, &ctx, out);
    }
    if let Some(selection) = &select.selection {
        collect_equalities(selection, &ctx, out);
    }
    if let Some(having) = &select.having {
        collect_equalities(having, &ctx, out);
    }
}

fn collect_join_equalties(twj: &TableWithJoins, ctx: &QueryContext, out: &mut Vec<HistoryHint>) {
    let primary_table = ctx.from_tables.first().cloned();
    for join in &twj.joins {
        let Some(constraint) = join_operator_constraint(&join.join_operator) else {
            continue;
        };
        if let Some(expr) = join_constraint(constraint) {
            collect_equalities(expr, ctx, out);
        }
        if let (Some(cols), Some(primary)) =
            (join_constraint_using(constraint), primary_table.as_ref())
        {
            if let TableFactor::Table { name, .. } = &join.relation {
                let joined = resolve_table_name(name, ctx.lookup);
                if joined.eq_ignore_ascii_case(primary) {
                    continue;
                }
                for col in cols {
                    let lefts =
                        ctx.resolve_column_refs(&[Ident::new(primary.clone()), col.clone()]);
                    let rights =
                        ctx.resolve_column_refs(&[Ident::new(joined.clone()), col.clone()]);
                    for a in &lefts {
                        for b in &rights {
                            out.push(HistoryHint {
                                left: a.clone(),
                                right: b.clone(),
                            });
                        }
                    }
                }
            }
        }
    }
}

fn analyze_history_set_expr(
    body: &SetExpr,
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<HistoryHint>,
) {
    match body {
        SetExpr::Select(select) => {
            analyze_history_select(select, lookup, table_columns, cte_env, out)
        }
        SetExpr::SetOperation { left, right, .. } => {
            analyze_history_set_expr(left, lookup, table_columns, cte_env, out);
            analyze_history_set_expr(right, lookup, table_columns, cte_env, out);
        }
        SetExpr::Query(q) => analyze_history_query(q, lookup, table_columns, cte_env, out),
        _ => {}
    }
}

fn analyze_history_query(
    query: &Query,
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<HistoryHint>,
) {
    let local_ctes = build_cte_environment(query, lookup, table_columns, cte_env);
    // CTE 定义内部的等值谓词同样纳入分析（CTE 别名可解析到基础表）
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            analyze_history_query(&cte.query, lookup, table_columns, &local_ctes, out);
        }
    }
    analyze_history_set_expr(query.body.as_ref(), lookup, table_columns, &local_ctes, out);
}

/// 解析单条查询历史 SQL，提取跨表等值关联（`a.col = b.col`，支持 CTE）。
pub fn extract_history_hints(
    kind: ConnectionKind,
    sql: &str,
    table_names: &[String],
    table_columns: &BTreeMap<String, Vec<String>>,
) -> Result<Vec<HistoryHint>, String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("SQL 为空".to_string());
    }
    let stmts = parse_statements(kind, trimmed)?;
    let lookup = build_table_lookup(table_names.iter().map(String::as_str));
    let empty_ctes = CteEnvironment::new();
    let mut hints = Vec::new();
    for stmt in stmts {
        if let Statement::Query(query) = stmt {
            analyze_history_query(&query, &lookup, table_columns, &empty_ctes, &mut hints);
        }
    }
    // 去重（无向等值：交换左右视为同一提示）
    let mut seen = BTreeSet::new();
    hints.retain(|hint| {
        let a = format!(
            "{}.{}",
            hint.left.table.to_lowercase(),
            hint.left.column.to_lowercase()
        );
        let b = format!(
            "{}.{}",
            hint.right.table.to_lowercase(),
            hint.right.column.to_lowercase()
        );
        let key = if a <= b {
            format!("{a}|{b}")
        } else {
            format!("{b}|{a}")
        };
        seen.insert(key)
    });
    Ok(hints)
}
