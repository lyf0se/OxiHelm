//! MCP SQL 作用域守卫的 AST 关系名提取子模块（从 `sql_scope_guard.rs` 拆分）。

use oxihelm_types::ConnectionKind;
use sqlparser::ast::{
    Expr, FromTable, FunctionArg, FunctionArgExpr, FunctionArguments, JoinOperator, ObjectName,
    Query, SelectItem, SetExpr, Statement, TableFactor, TableWithJoins,
};
use sqlparser::dialect::{
    ClickHouseDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

fn dialect_for(kind: ConnectionKind) -> Box<dyn Dialect> {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => Box::new(MySqlDialect {}),
        ConnectionKind::Postgres => Box::new(PostgreSqlDialect {}),
        ConnectionKind::Sqlite => Box::new(SQLiteDialect {}),
        ConnectionKind::Clickhouse => Box::new(ClickHouseDialect {}),
        ConnectionKind::Sqlserver => Box::new(MsSqlDialect {}),
        _ => Box::new(GenericDialect {}),
    }
}

fn collect_query_relations(query: &Query, out: &mut Vec<ObjectName>) {
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            collect_query_relations(&cte.query, out);
        }
    }
    collect_set_expr_relations(&query.body, out);
}

fn collect_set_expr_relations(expr: &SetExpr, out: &mut Vec<ObjectName>) {
    match expr {
        SetExpr::Select(select) => {
            for twj in &select.from {
                collect_table_with_joins(twj, out);
            }
            for item in &select.projection {
                match item {
                    SelectItem::UnnamedExpr(expr) => collect_expr_relations(expr, out),
                    SelectItem::ExprWithAlias { expr, .. } => collect_expr_relations(expr, out),
                    _ => {}
                }
            }
            if let Some(selection) = &select.selection {
                collect_expr_relations(selection, out);
            }
            if let Some(having) = &select.having {
                collect_expr_relations(having, out);
            }
        }
        SetExpr::Query(query) => collect_query_relations(query, out),
        SetExpr::SetOperation { left, right, .. } => {
            collect_set_expr_relations(left, out);
            collect_set_expr_relations(right, out);
        }
        _ => {}
    }
}

fn collect_table_with_joins(twj: &TableWithJoins, out: &mut Vec<ObjectName>) {
    collect_table_factor_relations(&twj.relation, out);
    for join in &twj.joins {
        collect_table_factor_relations(&join.relation, out);
        let constraint = match &join.join_operator {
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
        };
        if let Some(sqlparser::ast::JoinConstraint::On(expr)) = constraint {
            collect_expr_relations(expr, out);
        }
    }
}

fn collect_table_factor_relations(factor: &TableFactor, out: &mut Vec<ObjectName>) {
    match factor {
        TableFactor::Table { name, .. } => out.push(name.clone()),
        TableFactor::Derived { subquery, .. } => collect_query_relations(subquery, out),
        TableFactor::TableFunction { expr, .. } => collect_expr_relations(expr, out),
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => collect_table_with_joins(table_with_joins, out),
        _ => {}
    }
}

fn collect_expr_relations(expr: &Expr, out: &mut Vec<ObjectName>) {
    match expr {
        Expr::Subquery(query) => collect_query_relations(query, out),
        Expr::Exists { subquery, .. } => collect_query_relations(subquery, out),
        Expr::InSubquery { expr, subquery, .. } => {
            collect_expr_relations(expr, out);
            collect_query_relations(subquery, out);
        }
        Expr::BinaryOp { left, right, .. } => {
            collect_expr_relations(left, out);
            collect_expr_relations(right, out);
        }
        Expr::UnaryOp { expr, .. }
        | Expr::Nested(expr)
        | Expr::Cast { expr, .. }
        | Expr::IsNull(expr)
        | Expr::IsNotNull(expr)
        | Expr::IsTrue(expr)
        | Expr::IsNotTrue(expr)
        | Expr::IsFalse(expr)
        | Expr::IsNotFalse(expr) => collect_expr_relations(expr, out),
        Expr::Case {
            operand,
            conditions,
            results,
            else_result,
        } => {
            if let Some(op) = operand {
                collect_expr_relations(op, out);
            }
            for e in conditions {
                collect_expr_relations(e, out);
            }
            for e in results {
                collect_expr_relations(e, out);
            }
            if let Some(e) = else_result {
                collect_expr_relations(e, out);
            }
        }
        Expr::Between {
            expr, low, high, ..
        } => {
            collect_expr_relations(expr, out);
            collect_expr_relations(low, out);
            collect_expr_relations(high, out);
        }
        Expr::InList { expr, list, .. } => {
            collect_expr_relations(expr, out);
            for item in list {
                collect_expr_relations(item, out);
            }
        }
        Expr::Function(func) => {
            if let FunctionArguments::List(list) = &func.args {
                for arg in &list.args {
                    let arg_expr = match arg {
                        FunctionArg::Named { arg, .. }
                        | FunctionArg::ExprNamed { arg, .. }
                        | FunctionArg::Unnamed(arg) => arg,
                    };
                    if let FunctionArgExpr::Expr(e) = arg_expr {
                        collect_expr_relations(e, out);
                    }
                }
            }
        }
        Expr::Tuple(items) => {
            for item in items {
                collect_expr_relations(item, out);
            }
        }
        _ => {}
    }
}

fn collect_statement_relations(stmt: &Statement, out: &mut Vec<ObjectName>) {
    match stmt {
        Statement::Query(query) => collect_query_relations(query, out),
        Statement::Insert(insert) => {
            out.push(insert.table_name.clone());
            if let Some(source) = &insert.source {
                collect_query_relations(source, out);
            }
        }
        Statement::Update {
            table,
            from,
            selection,
            ..
        } => {
            collect_table_with_joins(table, out);
            if let Some(from) = from {
                collect_table_with_joins(from, out);
            }
            if let Some(selection) = selection {
                collect_expr_relations(selection, out);
            }
        }
        Statement::Delete(delete) => {
            for table in &delete.tables {
                out.push(table.clone());
            }
            match &delete.from {
                FromTable::WithFromKeyword(tables) | FromTable::WithoutKeyword(tables) => {
                    for twj in tables {
                        collect_table_with_joins(twj, out);
                    }
                }
            }
            if let Some(using) = &delete.using {
                for twj in using {
                    collect_table_with_joins(twj, out);
                }
            }
            if let Some(selection) = &delete.selection {
                collect_expr_relations(selection, out);
            }
        }
        Statement::CreateView { name, query, .. } => {
            out.push(name.clone());
            collect_query_relations(query, out);
        }
        Statement::CreateTable(create) => {
            out.push(create.name.clone());
            if let Some(query) = &create.query {
                collect_query_relations(query, out);
            }
            if let Some(like) = &create.like {
                out.push(like.clone());
            }
            if let Some(clone) = &create.clone {
                out.push(clone.clone());
            }
        }
        Statement::Drop { names, .. } => out.extend(names.iter().cloned()),
        Statement::AlterTable { name, .. } => out.push(name.clone()),
        Statement::Truncate { table_names, .. } => {
            out.extend(table_names.iter().map(|target| target.name.clone()));
        }
        Statement::Explain { statement, .. } => collect_statement_relations(statement, out),
        _ => {}
    }
}

/// 解析 SQL 并收集全部被引用的关系名（表/视图/CTE/子查询/写入目标/DDL 对象）。
pub(crate) fn parse_relation_names(
    kind: ConnectionKind,
    sql: &str,
) -> Result<Vec<ObjectName>, String> {
    let dialect = dialect_for(kind);
    let statements = Parser::parse_sql(dialect.as_ref(), sql).map_err(|e| e.to_string())?;
    let mut relations = Vec::new();
    for stmt in &statements {
        collect_statement_relations(stmt, &mut relations);
    }
    Ok(relations)
}
