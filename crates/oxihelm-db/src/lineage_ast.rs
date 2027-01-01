//! 基于 `sqlparser` AST 的字段血缘提取（视图定义 + 本地查询历史）。
//!
//! - [`extract_view_lineage`]：解析 `CREATE VIEW ... AS SELECT ...`（含 `WITH` CTE），把每个视图输出列映射到
//!   基础表列（`viewAst` 级证据）；
//! - [`extract_history_hints`]：解析查询历史中的 `JOIN ... ON a.x = b.y` 与 `WHERE a.x = b.y`
//!   等值谓词，提取跨表列关联（`historyHint` 级推测）。
//!
//! 表达式遍历位于子模块 [`crate::lineage_expr`]，本文件保持查询级分析精简。

use std::collections::BTreeMap;

use oxihelm_types::ConnectionKind;
use sqlparser::ast::{
    Ident, ObjectName, Query, Select, SelectItem, SetExpr, Statement, TableFactor,
};
use sqlparser::dialect::{
    ClickHouseDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

use crate::lineage_expr::{collect_expr_columns, expr_output_name};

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

/// CTE 输出列（保持 SELECT 顺序，name 为输出列名，sources 为底层基础列引用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CteColumn {
    pub name: String,
    pub sources: Vec<ColumnRef>,
}

/// CTE 环境：CTE 名称（小写）→ 有序输出列清单。
pub(crate) type CteEnvironment = BTreeMap<String, Vec<CteColumn>>;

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

pub use crate::lineage_names::build_table_lookup;
pub(crate) use crate::lineage_names::{
    full_name_lower, last_ident, lower_ident, resolve_table_name, TableLookup,
};

pub(crate) struct QueryContext<'a> {
    /// 别名 / 表名（小写）→ 规范表名。
    alias_map: BTreeMap<String, String>,
    /// FROM / JOIN 中出现的真实规范表名（保持顺序，去重）。
    pub(crate) from_tables: Vec<String>,
    /// FROM / JOIN 中引用的 CTE 键（保持顺序，去重）。
    pub(crate) from_ctes: Vec<String>,
    /// 别名 / CTE 名称（小写）→ CTE 键。
    cte_aliases: BTreeMap<String, String>,
    pub(crate) lookup: &'a TableLookup,
    /// 规范表名 → 已知列名（原始大小写）。
    table_columns: &'a BTreeMap<String, Vec<String>>,
    cte_env: &'a CteEnvironment,
}

impl<'a> QueryContext<'a> {
    pub(crate) fn table_columns_of(&self, table: &str) -> Option<&Vec<String>> {
        self.table_columns.get(table)
    }

    /// 依据限定符解析真实表名（别名优先，其次表名短名）。
    pub(crate) fn table_for_qualifier(&self, qualifier: &str) -> Option<&str> {
        self.alias_map
            .get(qualifier)
            .map(String::as_str)
            .or_else(|| self.lookup.get(qualifier).map(String::as_str))
    }

    /// 依据限定符解析 CTE 列映射（别名或 CTE 名）。
    pub(crate) fn cte_columns_for_qualifier(&self, qualifier: &str) -> Option<&[CteColumn]> {
        let key = self.cte_aliases.get(qualifier).cloned().or_else(|| {
            self.cte_env
                .contains_key(qualifier)
                .then(|| qualifier.to_string())
        })?;
        self.cte_env.get(&key).map(Vec::as_slice)
    }

    pub(crate) fn cte_columns_by_key(&self, key: &str) -> Option<&[CteColumn]> {
        self.cte_env.get(key).map(Vec::as_slice)
    }

    fn cte_sources(&self, cte_key: &str, col_lower: &str) -> Vec<ColumnRef> {
        self.cte_env
            .get(cte_key)
            .and_then(|cols| {
                cols.iter()
                    .find(|col| col.name.to_lowercase() == col_lower)
                    .map(|col| col.sources.clone())
            })
            .unwrap_or_default()
    }

    /// 解析列引用为底层基础列引用列表（支持真实表别名与 CTE 穿透）。
    pub(crate) fn resolve_column_refs(&self, parts: &[Ident]) -> Vec<ColumnRef> {
        if parts.is_empty() {
            return Vec::new();
        }
        let column = parts[parts.len() - 1].value.clone();
        let col_lower = column.to_lowercase();
        if parts.len() >= 2 {
            let qualifier = lower_ident(&parts[parts.len() - 2]);
            if let Some(cte_cols) = self.cte_columns_for_qualifier(&qualifier) {
                return cte_cols
                    .iter()
                    .find(|col| col.name.to_lowercase() == col_lower)
                    .map(|col| col.sources.clone())
                    .unwrap_or_default();
            }
            let table = if let Some(canonical) = self.alias_map.get(&qualifier) {
                canonical.clone()
            } else if let Some(canonical) = self.lookup.get(&qualifier) {
                canonical.clone()
            } else {
                parts[parts.len() - 2].value.clone()
            };
            return vec![ColumnRef { table, column }];
        }
        // 非限定列：在真实表与 CTE 列中唯一消歧；单真实表（无 CTE）沿用原直接归属行为
        let mut candidates: Vec<ColumnRef> = Vec::new();
        for table in &self.from_tables {
            if let Some(cols) = self.table_columns.get(table) {
                if cols.iter().any(|c| c.to_lowercase() == col_lower) {
                    candidates.push(ColumnRef {
                        table: table.clone(),
                        column: column.clone(),
                    });
                }
            }
        }
        for cte_key in &self.from_ctes {
            let sources = self.cte_sources(cte_key, &col_lower);
            candidates.extend(sources);
        }
        candidates.sort();
        candidates.dedup();
        if candidates.len() == 1 {
            return candidates;
        }
        if candidates.is_empty() && self.from_tables.len() == 1 && self.from_ctes.is_empty() {
            return vec![ColumnRef {
                table: self.from_tables[0].clone(),
                column,
            }];
        }
        Vec::new()
    }

    fn resolve_cte_key(&self, name: &ObjectName) -> Option<String> {
        let full = full_name_lower(name);
        if self.cte_env.contains_key(&full) {
            return Some(full);
        }
        let short = last_ident(name).to_lowercase();
        self.cte_env.contains_key(&short).then_some(short)
    }

    fn register_table_factor(&mut self, factor: &TableFactor) {
        if let TableFactor::Table { name, alias, .. } = factor {
            if let Some(cte_key) = self.resolve_cte_key(name) {
                if !self.from_ctes.contains(&cte_key) {
                    self.from_ctes.push(cte_key.clone());
                }
                if let Some(alias) = alias {
                    self.cte_aliases
                        .insert(lower_ident(&alias.name), cte_key.clone());
                }
                let short = last_ident(name).to_lowercase();
                self.cte_aliases.entry(short).or_insert(cte_key);
                return;
            }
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
    cte_env: &'a CteEnvironment,
) -> QueryContext<'a> {
    let mut ctx = QueryContext {
        alias_map: BTreeMap::new(),
        from_tables: Vec::new(),
        from_ctes: Vec::new(),
        cte_aliases: BTreeMap::new(),
        lookup,
        table_columns,
        cte_env,
    };
    for twj in &select.from {
        ctx.register_table_factor(&twj.relation);
        for join in &twj.joins {
            ctx.register_table_factor(&join.relation);
        }
    }
    ctx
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

/// 构建查询级 CTE 环境（按定义顺序支持后续 CTE 引用前序 CTE；递归自引用部分安全忽略）。
pub(crate) fn build_cte_environment(
    query: &Query,
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    parent: &CteEnvironment,
) -> CteEnvironment {
    let mut env = parent.clone();
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            let alias_cols: Vec<String> = cte
                .alias
                .columns
                .iter()
                .map(|c| c.name.value.clone())
                .collect();
            let mut mappings = Vec::new();
            analyze_query(
                &cte.query,
                &alias_cols,
                lookup,
                table_columns,
                &env,
                &mut mappings,
            );
            let cols: Vec<CteColumn> = mappings
                .into_iter()
                .map(|m| CteColumn {
                    name: m.view_column,
                    sources: m.sources,
                })
                .collect();
            env.insert(lower_ident(&cte.alias.name), cols);
        }
    }
    env
}

fn analyze_query(
    query: &Query,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<ViewColumnMapping>,
) {
    let local_ctes = build_cte_environment(query, lookup, table_columns, cte_env);
    match query.body.as_ref() {
        SetExpr::Select(select) => {
            analyze_select(
                select,
                view_columns,
                lookup,
                table_columns,
                &local_ctes,
                out,
            );
        }
        SetExpr::SetOperation { left, right, .. } => {
            let mut left_mappings = Vec::new();
            let mut right_mappings = Vec::new();
            analyze_set_expr(
                left,
                view_columns,
                lookup,
                table_columns,
                &local_ctes,
                &mut left_mappings,
            );
            analyze_set_expr(
                right,
                view_columns,
                lookup,
                table_columns,
                &local_ctes,
                &mut right_mappings,
            );
            for mapping in left_mappings.into_iter().chain(right_mappings) {
                push_mapping(out, mapping);
            }
        }
        SetExpr::Query(inner) => {
            analyze_query(inner, view_columns, lookup, table_columns, &local_ctes, out)
        }
        _ => {}
    }
}

fn analyze_set_expr(
    body: &SetExpr,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<ViewColumnMapping>,
) {
    match body {
        SetExpr::Select(select) => {
            analyze_select(select, view_columns, lookup, table_columns, cte_env, out)
        }
        SetExpr::Query(inner) => {
            analyze_query(inner, view_columns, lookup, table_columns, cte_env, out)
        }
        SetExpr::SetOperation { left, right, .. } => {
            analyze_set_expr(left, view_columns, lookup, table_columns, cte_env, out);
            analyze_set_expr(right, view_columns, lookup, table_columns, cte_env, out);
        }
        _ => {}
    }
}

fn analyze_select(
    select: &Select,
    view_columns: &[String],
    lookup: &TableLookup,
    table_columns: &BTreeMap<String, Vec<String>>,
    cte_env: &CteEnvironment,
    out: &mut Vec<ViewColumnMapping>,
) {
    let ctx = build_context(select, lookup, table_columns, cte_env);
    for (idx, item) in select.projection.iter().enumerate() {
        let explicit_name = view_columns.get(idx).cloned();
        match item {
            SelectItem::Wildcard(_) => {
                for table in &ctx.from_tables {
                    if let Some(cols) = ctx.table_columns_of(table) {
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
                for cte_key in &ctx.from_ctes {
                    if let Some(cols) = ctx.cte_columns_by_key(cte_key) {
                        for col in cols {
                            push_mapping(
                                out,
                                ViewColumnMapping {
                                    view_column: col.name.clone(),
                                    sources: col.sources.clone(),
                                },
                            );
                        }
                    }
                }
            }
            SelectItem::QualifiedWildcard(name, _) => {
                let qualifier = last_ident(name).to_lowercase();
                if let Some(cols) = ctx.cte_columns_for_qualifier(&qualifier) {
                    for col in cols {
                        push_mapping(
                            out,
                            ViewColumnMapping {
                                view_column: col.name.clone(),
                                sources: col.sources.clone(),
                            },
                        );
                    }
                } else if let Some(table) = ctx.table_for_qualifier(&qualifier).map(str::to_string)
                {
                    if let Some(cols) = ctx.table_columns_of(&table) {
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

/// 解析视图定义 DDL 并提取视图列 → 基础表列映射（支持 `WITH` CTE）。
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
    let cte_env = CteEnvironment::new();
    analyze_query(
        &query,
        &view_columns,
        &lookup,
        table_columns,
        &cte_env,
        &mut mappings,
    );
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
