//! 血缘 AST 表达式遍历（从 `lineage_ast.rs` 拆分的子模块：收集表达式引用列与输出列名）。

use sqlparser::ast::{Expr, FunctionArg, FunctionArgExpr, FunctionArguments, ObjectName};

use crate::lineage_ast::{last_ident, ColumnRef, QueryContext};

fn recurse_function_args(args: &FunctionArguments, ctx: &QueryContext, out: &mut Vec<ColumnRef>) {
    if let FunctionArguments::List(list) = args {
        for arg in &list.args {
            let arg_expr = match arg {
                FunctionArg::Named { arg, .. } => arg,
                FunctionArg::ExprNamed { arg, .. } => arg,
                FunctionArg::Unnamed(arg) => arg,
            };
            match arg_expr {
                FunctionArgExpr::Expr(expr) => collect_expr_columns(expr, ctx, out),
                FunctionArgExpr::QualifiedWildcard(name) => {
                    expand_qualified_wildcard(name, ctx, out);
                }
                FunctionArgExpr::Wildcard => {}
            }
        }
    }
}

fn expand_qualified_wildcard(name: &ObjectName, ctx: &QueryContext, out: &mut Vec<ColumnRef>) {
    let qualifier = last_ident(name).to_lowercase();
    if let Some(cols) = ctx.cte_columns_for_qualifier(&qualifier) {
        for col in cols {
            out.extend(col.sources.iter().cloned());
        }
    } else if let Some(table) = ctx.table_for_qualifier(&qualifier) {
        if let Some(cols) = ctx.table_columns_of(table) {
            for col in cols {
                out.push(ColumnRef {
                    table: table.to_string(),
                    column: col.clone(),
                });
            }
        }
    }
}

/// 递归收集表达式内引用的底层列（CTE 列会展开为来源基础列；无法归属的列自动跳过）。
pub(crate) fn collect_expr_columns(expr: &Expr, ctx: &QueryContext, out: &mut Vec<ColumnRef>) {
    match expr {
        Expr::Identifier(id) => {
            out.extend(ctx.resolve_column_refs(std::slice::from_ref(id)));
        }
        Expr::CompoundIdentifier(parts) => {
            out.extend(ctx.resolve_column_refs(parts));
        }
        Expr::BinaryOp { left, right, .. } => {
            collect_expr_columns(left, ctx, out);
            collect_expr_columns(right, ctx, out);
        }
        Expr::UnaryOp { expr, .. } | Expr::Nested(expr) | Expr::Cast { expr, .. } => {
            collect_expr_columns(expr, ctx, out);
        }
        Expr::IsNull(e)
        | Expr::IsNotNull(e)
        | Expr::IsTrue(e)
        | Expr::IsNotTrue(e)
        | Expr::IsFalse(e)
        | Expr::IsNotFalse(e)
        | Expr::IsUnknown(e)
        | Expr::IsNotUnknown(e) => collect_expr_columns(e, ctx, out),
        Expr::IsDistinctFrom(a, b) | Expr::IsNotDistinctFrom(a, b) => {
            collect_expr_columns(a, ctx, out);
            collect_expr_columns(b, ctx, out);
        }
        Expr::Case {
            operand,
            conditions,
            results,
            else_result,
        } => {
            if let Some(op) = operand {
                collect_expr_columns(op, ctx, out);
            }
            for e in conditions {
                collect_expr_columns(e, ctx, out);
            }
            for e in results {
                collect_expr_columns(e, ctx, out);
            }
            if let Some(e) = else_result {
                collect_expr_columns(e, ctx, out);
            }
        }
        Expr::Function(func) => {
            recurse_function_args(&func.args, ctx, out);
            if let Some(filter) = &func.filter {
                collect_expr_columns(filter, ctx, out);
            }
        }
        Expr::Between {
            expr, low, high, ..
        } => {
            collect_expr_columns(expr, ctx, out);
            collect_expr_columns(low, ctx, out);
            collect_expr_columns(high, ctx, out);
        }
        Expr::InList { expr, list, .. } => {
            collect_expr_columns(expr, ctx, out);
            for item in list {
                collect_expr_columns(item, ctx, out);
            }
        }
        Expr::InSubquery { expr, .. } => collect_expr_columns(expr, ctx, out),
        Expr::Like { expr, pattern, .. }
        | Expr::ILike { expr, pattern, .. }
        | Expr::SimilarTo { expr, pattern, .. }
        | Expr::RLike { expr, pattern, .. } => {
            collect_expr_columns(expr, ctx, out);
            collect_expr_columns(pattern, ctx, out);
        }
        Expr::Tuple(items) => {
            for item in items {
                collect_expr_columns(item, ctx, out);
            }
        }
        Expr::Array(array) => {
            for item in &array.elem {
                collect_expr_columns(item, ctx, out);
            }
        }
        Expr::Trim {
            expr,
            trim_what,
            trim_characters,
            ..
        } => {
            collect_expr_columns(expr, ctx, out);
            if let Some(what) = trim_what {
                collect_expr_columns(what, ctx, out);
            }
            if let Some(chars) = trim_characters {
                for c in chars {
                    collect_expr_columns(c, ctx, out);
                }
            }
        }
        Expr::Convert { expr, .. } => collect_expr_columns(expr, ctx, out),
        _ => {}
    }
}

pub(crate) fn expr_output_name(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Identifier(id) => Some(id.value.clone()),
        Expr::CompoundIdentifier(parts) => parts.last().map(|id| id.value.clone()),
        Expr::Nested(inner) => expr_output_name(inner),
        Expr::Cast { expr, .. } => expr_output_name(expr),
        _ => None,
    }
}
