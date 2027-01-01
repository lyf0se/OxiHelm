//! 基于 `sqlparser` AST 的字段血缘提取（视图定义 + 本地查询历史）。
//!
//! - [`extract_view_lineage`]：解析 `CREATE VIEW ... AS SELECT ...`，把每个视图输出列映射到
//!   基础表列（`viewAst` 级证据）；
//! - [`extract_history_hints`]：解析查询历史中的 `JOIN ... ON a.x = b.y` 与 `WHERE a.x = b.y`
//!   等值谓词，提取跨表列关联（`historyHint` 级推测）。
//!
//! 解析失败或方言不支持时返回空结果或错误字符串，由调用方降级，不阻断血缘分析。

use std::collections::BTreeMap;

use oxihelm_types::ConnectionKind;
use sqlparser::ast::{
    Expr, FunctionArg, FunctionArgExpr, FunctionArguments, Ident, ObjectName, Query, Select,
    SelectItem, SetExpr, Statement, TableFactor,
};
use sqlparser::dialect::{
    ClickHouseDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

/// 解析得到的一列引用（表名为元数据中的规范名称）。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ColumnRef {
    pub table: String,
    pub column: String,
}

/// 视图输出列 → 源列映射。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewColumnMapping {
    pub view_column: String,
    pub sources: Vec<ColumnRef>,
}

/// 按连接类型选择 `sqlparser` 方言。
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

pub(crate) fn parse_statements(kind: ConnectionKind, sql: &str) -> Result<Vec<Statement>, String> {
    let dialect = dialect_for(kind);
    Parser::parse_sql(dialect.as_ref(), sql).map_err(|e| e.to_string())
}

fn last_ident(name: &ObjectName) -> String {
    name.0.last().map(|id| id.value.clone()).unwrap_or_default()
}

fn full_name_lower(name: &ObjectName) -> String {
    name.0
        .iter()
        .map(|id| id.value.to_lowercase())
        .collect::<Vec<_>>()
        .join(".")
}

fn lower_ident(id: &Ident) -> String {
    id.value.to_lowercase()
}

/// 表名查找索引：规范表名（小写）→ 元数据原始表名；最后一段短名（小写）→ 唯一表名（重复则移除）。
pub type TableLookup = BTreeMap<String, String>;

/// 由元数据表名列表构建查找索引。
pub fn build_table_lookup<'a>(table_names: impl IntoIterator<Item = &'a str>) -> TableLookup {
    let names: Vec<&str> = table_names.into_iter().collect();
    let mut lookup = TableLookup::new();
    for name in &names {
        lookup.insert(name.trim().to_lowercase(), (*name).to_string());
    }
    for name in &names {
        let lower = name.trim().to_lowercase();
        let short = lower
            .rsplit('.')
            .next()
            .unwrap_or(lower.as_str())
            .to_string();
        match lookup.get(&short) {
            Some(existing) if existing == name => {}
            Some(_) => {
                // 短名冲突（例如 public.orders 与 sales.orders 并存）时移除歧义项
                lookup.remove(&short);
            }
            None => {
                lookup.insert(short, (*name).to_string());
            }
        }
    }
    lookup
}

pub(crate) fn resolve_table_name(name: &ObjectName, lookup: &TableLookup) -> String {
    let full = full_name_lower(name);
    if let Some(canonical) = lookup.get(&full) {
        return canonical.clone();
    }
    let short = last_ident(name).to_lowercase();
    if let Some(canonical) = lookup.get(&short) {
        return canonical.clone();
    }
    last_ident(name)
}

pub(crate) struct QueryContext<'a> {
    /// 别名 / 表名（小写）→ 规范表名。
    alias_map: BTreeMap<String, String>,
    /// FROM / JOIN 中出现的规范表名（保持顺序，去重）。
    pub(crate) from_tables: Vec<String>,
    pub(crate) lookup: &'a TableLookup,
    /// 规范表名 → 已知列名（原始大小写）。
    table_columns: &'a BTreeMap<String, Vec<String>>,
}

impl<'a> QueryContext<'a> {
    fn table_columns_ci(&self, table: &str) -> Option<&Vec<String>> {
        self.table_columns.get(table)
    }

    pub(crate) fn resolve_parts(&self, parts: &[Ident]) -> Option<ColumnRef> {
        if parts.is_empty() {
            return None;
        }
        let column = parts[parts.len() - 1].value.clone();
        if parts.len() >= 2 {
            let qualifier = lower_ident(&parts[parts.len() - 2]);
            let table = if let Some(canonical) = self.alias_map.get(&qualifier) {
                canonical.clone()
            } else if let Some(canonical) = self.lookup.get(&qualifier) {
                canonical.clone()
            } else {
                parts[parts.len() - 2].value.clone()
            };
            return Some(ColumnRef { table, column });
        }
        // 非限定列：仅一张 FROM 表直接归属；多表时按列目录消歧（唯一命中才采纳）
        if self.from_tables.len() == 1 {
            return Some(ColumnRef {
                table: self.from_tables[0].clone(),
                column,
            });
        }
        let col_lower = column.to_lowercase();
        let mut matched: Option<&str> = None;
        for table in &self.from_tables {
            if let Some(cols) = self.table_columns_ci(table) {
                if cols.iter().any(|c| c.to_lowercase() == col_lower) {
                    if matched.is_some() {
                        return None;
                    }
                    matched = Some(table.as_str());
                }
            }
        }
        matched.map(|table| ColumnRef {
            table: table.to_string(),
            column,
        })
    }

    fn register_table_factor(&mut self, factor: &TableFactor) {
        if let TableFactor::Table { name, alias, .. } = factor {
            let canonical = resolve_table_name(name, self.lookup);
            if !self.from_tables.contains(&canonical) {
                self.from_tables.push(canonical.clone());
            }
            if let Some(alias) = alias {
                self.alias_map
                    .insert(lower_ident(&alias.name), canonical.clone());
            }
            let short = last_ident(name).to_lowercase();
            self.alias_map
                .entry(short)
                .or_insert_with(|| canonical.clone());
            self.alias_map
                .entry(full_name_lower(name))
                .or_insert(canonical);
        }
    }
}

pub(crate) fn build_context<'a>(
    select: &Select,
    lookup: &'a TableLookup,
    table_columns: &'a BTreeMap<String, Vec<String>>,
) -> QueryContext<'a> {
    let mut ctx = QueryContext {
        alias_map: BTreeMap::new(),
        from_tables: Vec::new(),
        lookup,
        table_columns,
    };
    for twj in &select.from {
        ctx.register_table_factor(&twj.relation);
        for join in &twj.joins {
            ctx.register_table_factor(&join.relation);
        }
    }
    ctx
}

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
                    if let Some(table) = ctx.alias_map.get(&last_ident(name).to_lowercase()) {
                        if let Some(cols) = ctx.table_columns_ci(table) {
                            for col in cols {
                                out.push(ColumnRef {
                                    table: table.clone(),
                                    column: col.clone(),
                                });
                            }
                        }
                    }
                }
                FunctionArgExpr::Wildcard => {}
            }
        }
    }
}

/// 递归收集表达式内引用的列（无法归属的列自动跳过）。
fn collect_expr_columns(expr: &Expr, ctx: &QueryContext, out: &mut Vec<ColumnRef>) {
    match expr {
        Expr::Identifier(id) => {
            if let Some(col) = ctx.resolve_parts(std::slice::from_ref(id)) {
                out.push(col);
            }
        }
        Expr::CompoundIdentifier(parts) => {
            if let Some(col) = ctx.resolve_parts(parts) {
                out.push(col);
            }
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
        | Expr::SimilarTo { expr, pattern, .. } => {
            collect_expr_columns(expr, ctx, out);
            collect_expr_columns(pattern, ctx, out);
        }
        Expr::RLike { expr, pattern, .. } => {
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

fn expr_output_name(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Identifier(id) => Some(id.value.clone()),
        Expr::CompoundIdentifier(parts) => parts.last().map(|id| id.value.clone()),
        Expr::Nested(inner) => expr_output_name(inner),
        Expr::Cast { expr, .. } => expr_output_name(expr),
        _ => None,
    }
}

fn push_mapping(target: &mut Vec<ViewColumnMapping>, mapping: ViewColumnMapping) {
    if mapping.view_column.trim().is_empty() || mapping.sources.is_empty() {
        return;
    }
    if let Some(existing) = target
        .iter_mut()
        .find(|m| m.view_column.eq_ignore_ascii_case(&mapping.view_column))
    {
        for src in mapping.sources {
            if !existing.sources.contains(&src) {
                existing.sources.push(src);
            }
        }
        return;
    }
    target.push(mapping);
}

fn analyze_query(
    query: &Query,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    out: &mut Vec<ViewColumnMapping>,
) {
    match query.body.as_ref() {
        SetExpr::Select(select) => {
            analyze_select(select, view_columns, lookup, table_columns, out);
        }
        SetExpr::SetOperation { left, right, .. } => {
            let mut left_mappings = Vec::new();
            let mut right_mappings = Vec::new();
            analyze_set_expr(
                left,
                view_columns,
                lookup,
                table_columns,
                &mut left_mappings,
            );
            analyze_set_expr(
                right,
                view_columns,
                lookup,
                table_columns,
                &mut right_mappings,
            );
            for mapping in left_mappings.into_iter().chain(right_mappings) {
                push_mapping(out, mapping);
            }
        }
        SetExpr::Query(inner) => analyze_query(inner, view_columns, lookup, table_columns, out),
        _ => {}
    }
}

fn analyze_set_expr(
    body: &SetExpr,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    out: &mut Vec<ViewColumnMapping>,
) {
    match body {
        SetExpr::Select(select) => analyze_select(select, view_columns, lookup, table_columns, out),
        SetExpr::Query(inner) => analyze_query(inner, view_columns, lookup, table_columns, out),
        SetExpr::SetOperation { left, right, .. } => {
            analyze_set_expr(left, view_columns, lookup, table_columns, out);
            analyze_set_expr(right, view_columns, lookup, table_columns, out);
        }
        _ => {}
    }
}

fn analyze_select(
    select: &Select,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    out: &mut Vec<ViewColumnMapping>,
) {
    let ctx = build_context(select, lookup, table_columns);
    for (idx, item) in select.projection.iter().enumerate() {
        let explicit_name = view_columns.get(idx).cloned();
        match item {
            SelectItem::Wildcard(_) => {
                for table in &ctx.from_tables {
                    if let Some(cols) = ctx.table_columns_ci(table) {
                        for col in cols {
                            push_mapping(
                                out,
                                ViewColumnMapping {
                                    view_column: col.clone(),
                                    sources: vec![ColumnRef {
                                        table: table.clone(),
                                        column: col.clone(),
                                    }],
                                },
                            );
                        }
                    }
                }
            }
            SelectItem::QualifiedWildcard(name, _) => {
                let qualifier = last_ident(name).to_lowercase();
                let table = ctx
                    .alias_map
                    .get(&qualifier)
                    .cloned()
                    .or_else(|| lookup.get(&qualifier).cloned());
                if let Some(table) = table {
                    if let Some(cols) = table_columns.get(&table) {
                        for col in cols {
                            push_mapping(
                                out,
                                ViewColumnMapping {
                                    view_column: col.clone(),
                                    sources: vec![ColumnRef {
                                        table: table.clone(),
                                        column: col.clone(),
                                    }],
                                },
                            );
                        }
                    }
                }
            }
            SelectItem::UnnamedExpr(expr) => {
                let Some(view_column) = explicit_name.or_else(|| expr_output_name(expr)) else {
                    continue;
                };
                let mut sources = Vec::new();
                collect_expr_columns(expr, &ctx, &mut sources);
                sources.sort();
                sources.dedup();
                push_mapping(
                    out,
                    ViewColumnMapping {
                        view_column,
                        sources,
                    },
                );
            }
            SelectItem::ExprWithAlias { expr, alias } => {
                let view_column = explicit_name.unwrap_or_else(|| alias.value.clone());
                let mut sources = Vec::new();
                collect_expr_columns(expr, &ctx, &mut sources);
                sources.sort();
                sources.dedup();
                push_mapping(
                    out,
                    ViewColumnMapping {
                        view_column,
                        sources,
                    },
                );
            }
        }
    }
}

/// 解析视图定义 DDL 并提取视图列 → 基础表列映射。
///
/// `table_names` 为当前库已知表/视图名（用于把别名解析回规范表名与列目录）。
pub fn extract_view_lineage(
    kind: ConnectionKind,
    ddl: &str,
    table_names: &[String],
    table_columns: &BTreeMap<String, Vec<String>>,
) -> Result<Vec<ViewColumnMapping>, String> {
    let lookup = build_table_lookup(table_names.iter().map(String::as_str));
    let trimmed = ddl.trim();
    if trimmed.is_empty() {
        return Err("视图定义为空".to_string());
    }
    // 1) 直接按目标方言解析
    let mut query_and_columns: Option<(Query, Vec<String>)> = None;
    if let Ok(stmts) = parse_statements(kind, trimmed) {
        for stmt in stmts {
            if let Statement::CreateView {
                name,
                columns,
                query,
                ..
            } = stmt
            {
                let _ = name;
                let view_cols: Vec<String> = columns.into_iter().map(|c| c.name.value).collect();
                query_and_columns = Some((*query, view_cols));
                break;
            }
        }
    }
    // 2) MySQL `SHOW CREATE VIEW` 等带 DEFINER/ALGORITHM 前缀的兜底：截取 VIEW ... AS 之后的 SELECT
    if query_and_columns.is_none() {
        if let Some(query) = fallback_extract_view_query(kind, trimmed) {
            query_and_columns = Some((query, Vec::new()));
        }
    }
    let Some((query, view_columns)) = query_and_columns else {
        return Err("无法从视图定义中解析 CREATE VIEW 语句".to_string());
    };
    let mut mappings = Vec::new();
    analyze_query(&query, &view_columns, &lookup, table_columns, &mut mappings);
    Ok(mappings)
}

fn fallback_extract_view_query(kind: ConnectionKind, ddl: &str) -> Option<Query> {
    let lower = ddl.to_lowercase();
    let view_pos = lower.find(" view ")?;
    let after_view = &ddl[view_pos + " view ".len()..];
    let after_lower = after_view.to_lowercase();
    let as_pos = after_lower.find(" as ")?;
    let select_part = after_view[as_pos + " as ".len()..]
        .trim()
        .trim_end_matches(';');
    let stmts = parse_statements(kind, select_part).ok()?;
    for stmt in stmts {
        if let Statement::Query(q) = stmt {
            return Some(*q);
        }
    }
    None
}

pub use crate::lineage_history::extract_history_hints;

#[cfg(test)]
#[path = "tests/lineage_ast_tests.rs"]
mod tests;
