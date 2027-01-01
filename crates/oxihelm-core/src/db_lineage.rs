//! 字段血缘图构建（外键 / 视图 AST / 查询历史 / 同名推测四档证据合并）。
//!
//! 由 [`crate::db_analysis::OxiHelmCore::db_field_lineage`] 调用，独立成模块以保持领域文件精简。

use std::collections::{BTreeMap, BTreeSet};

use oxihelm_db::lineage_ast::{
    build_table_lookup, extract_history_hints, extract_view_lineage, ColumnRef,
};
use oxihelm_types::{
    ConnectionKind, DbColumnMeta, DbFieldLineageNode, DbFieldLineageRelation, DbFieldLineageResult,
    DbTableStructure,
};

/// 单次血缘分析最多解析的历史 SQL 条数。
const MAX_HISTORY_SQL: usize = 200;
/// 单次血缘分析最多记录的警告条数。
const MAX_WARNINGS: usize = 20;

/// 置信度优先级：数值越大越可信（同列对仅保留最高优先级证据）。
fn confidence_rank(confidence: &str) -> u8 {
    match confidence {
        "foreignKey" => 4,
        "viewAst" => 3,
        "historyHint" => 2,
        "sameName" => 1,
        _ => 0,
    }
}

/// 列类型族（与前端 `fieldLineage.ts` 的 `TYPE_FAMILIES` 口径保持一致）。
fn data_type_family(raw: &str) -> Option<&'static str> {
    let normalized = raw
        .trim()
        .to_lowercase()
        .replace(['`', '"', '[', ']'], "")
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let base = normalized
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_string();
    let family = match base.as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "serial" | "int1"
        | "int2" | "int3" | "int4" | "int8" | "bool" | "boolean" => "integer",
        "decimal" | "dec" | "numeric" | "fixed" | "float" | "double" | "real" | "money"
        | "smallmoney" => "decimal",
        "char" | "nchar" | "varchar" | "nvarchar" | "varchar2" | "nvarchar2" | "bpchar"
        | "citext" | "text" | "tinytext" | "mediumtext" | "longtext" | "ntext" | "clob"
        | "string" | "enum" | "set" | "uuid" | "uniqueidentifier" => "text",
        "binary" | "varbinary" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "bytea"
        | "bit" | "image" | "raw" => "binary",
        "date" | "datetime" | "timestamp" | "timestamptz" | "time" | "timetz" | "year"
        | "interval" => "datetime",
        "json" | "jsonb" | "xml" => "json",
        _ => return None,
    };
    Some(family)
}

/// 判断两个列类型是否属于同一兼容族（与前端 `areColumnTypesCompatible` 等价）。
fn are_column_types_compatible(left: &str, right: &str) -> bool {
    match (data_type_family(left), data_type_family(right)) {
        (Some(a), Some(b)) => a == b,
        (None, None) => {
            let norm = |raw: &str| {
                raw.trim()
                    .to_lowercase()
                    .replace(['`', '"', '[', ']'], "")
                    .split('(')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            let l = norm(left);
            !l.is_empty() && l == norm(right)
        }
        _ => false,
    }
}

fn relation_key(
    source_table: &str,
    source_column: &str,
    target_table: &str,
    target_column: &str,
) -> String {
    format!(
        "{}|{}|{}|{}",
        source_table.trim().to_lowercase(),
        source_column.trim().to_lowercase(),
        target_table.trim().to_lowercase(),
        target_column.trim().to_lowercase()
    )
}

struct LineageIndex {
    nodes: Vec<DbFieldLineageNode>,
    /// 与 `nodes` 对齐的原始表结构（用于外键与视图 DDL）。
    structures: Vec<Option<DbTableStructure>>,
}

impl LineageIndex {
    fn find_node(&self, table: &str) -> Option<usize> {
        let key = table.trim().to_lowercase();
        if key.is_empty() {
            return None;
        }
        if let Some(idx) = self
            .nodes
            .iter()
            .position(|n| n.table.to_lowercase() == key)
        {
            return Some(idx);
        }
        let short = key.rsplit('.').next().unwrap_or(key.as_str()).to_string();
        let matches: Vec<usize> = self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                n.table.rsplit('.').next().map(str::to_lowercase).as_deref() == Some(short.as_str())
            })
            .map(|(idx, _)| idx)
            .collect();
        if matches.len() == 1 {
            matches.first().copied()
        } else {
            None
        }
    }

    fn find_column(&self, node_idx: usize, column: &str) -> Option<&DbColumnMeta> {
        let key = column.trim().to_lowercase();
        self.nodes[node_idx]
            .columns
            .iter()
            .find(|c| c.name.to_lowercase() == key)
    }

    fn is_view(&self, node_idx: usize) -> bool {
        self.nodes[node_idx].kind == "view"
    }
}

/// 去重收集的结构化关系（同一列对仅保留最高置信度证据）。
struct RelationCollector {
    best: BTreeMap<String, (u8, DbFieldLineageRelation)>,
    /// 无向列对集合（用于同名列推测避开已有任何证据的列对）。
    existing_pairs: BTreeSet<String>,
}

impl RelationCollector {
    fn new() -> Self {
        Self {
            best: BTreeMap::new(),
            existing_pairs: BTreeSet::new(),
        }
    }

    fn has_existing(
        &self,
        source_table: &str,
        source_column: &str,
        target_table: &str,
        target_column: &str,
    ) -> bool {
        let a = relation_key(source_table, source_column, target_table, target_column);
        let b = relation_key(target_table, target_column, source_table, source_column);
        self.existing_pairs.contains(&a) || self.existing_pairs.contains(&b)
    }

    fn push(&mut self, relation: DbFieldLineageRelation) {
        let rank = confidence_rank(&relation.confidence);
        let key = relation_key(
            &relation.source_table,
            &relation.source_column,
            &relation.target_table,
            &relation.target_column,
        );
        let reverse = relation_key(
            &relation.target_table,
            &relation.target_column,
            &relation.source_table,
            &relation.source_column,
        );
        self.existing_pairs.insert(key.clone());
        self.existing_pairs.insert(reverse);
        match self.best.get(&key) {
            Some((existing_rank, _)) if *existing_rank >= rank => {}
            _ => {
                self.best.insert(key, (rank, relation));
            }
        }
    }

    fn into_relations(self) -> Vec<DbFieldLineageRelation> {
        self.best.into_values().map(|(_, rel)| rel).collect()
    }
}

fn make_relation(
    id_prefix: &str,
    source: (&str, &str, &str),
    target: (&str, &str, &str),
    confidence: &str,
    evidence_source: &str,
    evidence: String,
) -> DbFieldLineageRelation {
    DbFieldLineageRelation {
        id: format!(
            "{id_prefix}:{}",
            relation_key(source.0, source.1, target.0, target.1)
        ),
        source_table: source.0.to_string(),
        source_column: source.1.to_string(),
        source_data_type: source.2.to_string(),
        target_table: target.0.to_string(),
        target_column: target.1.to_string(),
        target_data_type: target.2.to_string(),
        confidence: confidence.to_string(),
        evidence_source: evidence_source.to_string(),
        constraint_name: None,
        on_delete: None,
        on_update: None,
        evidence,
    }
}

/// 解析视图 DDL 与历史 SQL 所需的表名 / 列名索引。
fn build_ast_inputs(index: &LineageIndex) -> (Vec<String>, BTreeMap<String, Vec<String>>) {
    let table_names: Vec<String> = index.nodes.iter().map(|n| n.table.clone()).collect();
    let mut table_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for node in &index.nodes {
        table_columns.insert(
            node.table.clone(),
            node.columns.iter().map(|c| c.name.clone()).collect(),
        );
    }
    (table_names, table_columns)
}

fn collect_foreign_keys(index: &LineageIndex, collector: &mut RelationCollector) {
    for (idx, structure) in index.structures.iter().enumerate() {
        let Some(structure) = structure else { continue };
        let source_table = &index.nodes[idx].table;
        for fk in &structure.foreign_keys {
            let Some(target_idx) = index.find_node(&fk.referenced_table) else {
                continue;
            };
            let target_table = &index.nodes[target_idx].table;
            for (col_idx, source_col_name) in fk.columns.iter().enumerate() {
                let Some(source_col) = index.find_column(idx, source_col_name) else {
                    continue;
                };
                let target_col = match fk.referenced_columns.get(col_idx) {
                    Some(name) => index.find_column(target_idx, name),
                    None => {
                        // 驱动未返回 referencedColumns 时：优先同名列，其次单列主键
                        index.find_column(target_idx, source_col_name).or_else(|| {
                            let pks: Vec<&DbColumnMeta> = index.nodes[target_idx]
                                .columns
                                .iter()
                                .filter(|c| c.is_primary_key)
                                .collect();
                            if pks.len() == 1 {
                                Some(pks[0])
                            } else {
                                None
                            }
                        })
                    }
                };
                let Some(target_col) = target_col else {
                    continue;
                };
                let mut evidence = if fk.name.trim().is_empty() {
                    "外键约束（未命名）".to_string()
                } else {
                    format!("外键约束 {}", fk.name.trim())
                };
                if let Some(on_delete) = fk.on_delete.as_deref().filter(|s| !s.trim().is_empty()) {
                    evidence.push_str(&format!(" · ON DELETE {}", on_delete.trim()));
                }
                if let Some(on_update) = fk.on_update.as_deref().filter(|s| !s.trim().is_empty()) {
                    evidence.push_str(&format!(" · ON UPDATE {}", on_update.trim()));
                }
                let mut relation = make_relation(
                    "fk",
                    (source_table, &source_col.name, &source_col.data_type),
                    (target_table, &target_col.name, &target_col.data_type),
                    "foreignKey",
                    "foreignKeys",
                    evidence,
                );
                relation.constraint_name = if fk.name.trim().is_empty() {
                    None
                } else {
                    Some(fk.name.clone())
                };
                relation.on_delete = fk.on_delete.clone();
                relation.on_update = fk.on_update.clone();
                collector.push(relation);
            }
        }
    }
}

fn resolve_column_ref<'a>(
    index: &'a LineageIndex,
    column_ref: &ColumnRef,
) -> Option<(usize, &'a DbColumnMeta)> {
    let node_idx = index.find_node(&column_ref.table)?;
    let col = index.find_column(node_idx, &column_ref.column)?;
    Some((node_idx, col))
}

fn collect_view_ast(
    index: &LineageIndex,
    kind: ConnectionKind,
    collector: &mut RelationCollector,
    warnings: &mut Vec<String>,
) -> (usize, usize) {
    let (table_names, table_columns) = build_ast_inputs(index);
    let lookup = build_table_lookup(table_names.iter().map(String::as_str));
    let mut view_count = 0usize;
    let mut parsed = 0usize;
    for (idx, node) in index.nodes.iter().enumerate() {
        if !index.is_view(idx) {
            continue;
        }
        view_count += 1;
        let Some(structure) = index.structures[idx].as_ref() else {
            continue;
        };
        let Some(ddl) = structure
            .ddl
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match extract_view_lineage(kind, ddl, &table_names, &table_columns) {
            Ok(mappings) => {
                parsed += 1;
                for mapping in mappings {
                    let Some(view_col) = index.find_column(idx, &mapping.view_column) else {
                        continue;
                    };
                    for source in &mapping.sources {
                        // 仅接受指向已知表/视图且列存在的映射（过滤 CTE 等匿名来源）
                        let resolved_table = lookup
                            .get(&source.table.to_lowercase())
                            .cloned()
                            .unwrap_or_else(|| source.table.clone());
                        let Some(target_idx) = index.find_node(&resolved_table) else {
                            continue;
                        };
                        let Some(target_col) = index.find_column(target_idx, &source.column) else {
                            continue;
                        };
                        let target_table = &index.nodes[target_idx].table;
                        let relation = make_relation(
                            "view",
                            (&node.table, &view_col.name, &view_col.data_type),
                            (target_table, &target_col.name, &target_col.data_type),
                            "viewAst",
                            "viewAst",
                            format!(
                                "视图 {} 定义 AST 解析：{}.{} ← {}.{}",
                                node.table,
                                node.table,
                                view_col.name,
                                target_table,
                                target_col.name
                            ),
                        );
                        collector.push(relation);
                    }
                }
            }
            Err(err) => {
                if warnings.len() < MAX_WARNINGS {
                    warnings.push(format!("视图 {} 血缘解析失败：{err}", node.table));
                }
            }
        }
    }
    (view_count, parsed)
}

fn collect_history_hints(
    index: &LineageIndex,
    kind: ConnectionKind,
    history_sql: &[String],
    collector: &mut RelationCollector,
    warnings: &mut Vec<String>,
) -> usize {
    let (table_names, table_columns) = build_ast_inputs(index);
    let mut parsed = 0usize;
    let mut attempts = 0usize;
    for (idx, sql) in history_sql.iter().enumerate() {
        let trimmed = sql.trim();
        let lower = trimmed.to_lowercase();
        if trimmed.is_empty() || !(lower.starts_with("select") || lower.starts_with("with")) {
            continue;
        }
        if attempts >= MAX_HISTORY_SQL {
            break;
        }
        attempts += 1;
        match extract_history_hints(kind, trimmed, &table_names, &table_columns) {
            Ok(hints) => {
                parsed += 1;
                for hint in hints {
                    let Some((left_idx, left_col)) = resolve_column_ref(index, &hint.left) else {
                        continue;
                    };
                    let Some((right_idx, right_col)) = resolve_column_ref(index, &hint.right)
                    else {
                        continue;
                    };
                    if left_idx == right_idx {
                        continue;
                    }
                    let left_table = &index.nodes[left_idx].table;
                    let right_table = &index.nodes[right_idx].table;
                    let relation = make_relation(
                        "hist",
                        (left_table, &left_col.name, &left_col.data_type),
                        (right_table, &right_col.name, &right_col.data_type),
                        "historyHint",
                        "historyHint",
                        format!(
                            "本地查询历史等值谓词：{}.{} = {}.{}",
                            left_table, left_col.name, right_table, right_col.name
                        ),
                    );
                    collector.push(relation);
                }
            }
            Err(err) => {
                if warnings.len() < MAX_WARNINGS {
                    warnings.push(format!("历史查询 #{} 解析失败：{err}", idx + 1));
                }
            }
        }
    }
    parsed
}

fn collect_same_name(index: &LineageIndex, collector: &mut RelationCollector) {
    let mut groups: BTreeMap<String, Vec<(usize, usize)>> = BTreeMap::new();
    for (node_idx, node) in index.nodes.iter().enumerate() {
        for (col_idx, col) in node.columns.iter().enumerate() {
            groups
                .entry(col.name.trim().to_lowercase())
                .or_default()
                .push((node_idx, col_idx));
        }
    }
    for group in groups.values() {
        if group.len() < 2 {
            continue;
        }
        for &(from_node, from_col_idx) in group {
            for &(to_node, to_col_idx) in group {
                if from_node == to_node {
                    continue;
                }
                let from = &index.nodes[from_node];
                let to = &index.nodes[to_node];
                let from_col = &from.columns[from_col_idx];
                let to_col = &to.columns[to_col_idx];
                if !are_column_types_compatible(&from_col.data_type, &to_col.data_type) {
                    continue;
                }
                if collector.has_existing(&from.table, &from_col.name, &to.table, &to_col.name) {
                    continue;
                }
                let relation = make_relation(
                    "same",
                    (&from.table, &from_col.name, &from_col.data_type),
                    (&to.table, &to_col.name, &to_col.data_type),
                    "sameName",
                    "sameName",
                    format!(
                        "不同表同名列 {} 且类型兼容（{} ≈ {}），潜在关联",
                        from_col.name, from_col.data_type, to_col.data_type
                    ),
                );
                collector.push(relation);
            }
        }
    }
}

/// 合并四档证据并生成最终字段血缘结果。
pub(crate) fn build_lineage_graph(
    kind: ConnectionKind,
    nodes: Vec<DbFieldLineageNode>,
    structures: Vec<Option<DbTableStructure>>,
    history_sql: &[String],
    mut warnings: Vec<String>,
) -> DbFieldLineageResult {
    let index = LineageIndex { nodes, structures };
    let mut collector = RelationCollector::new();
    collect_foreign_keys(&index, &mut collector);
    let (view_count, view_ast_parsed) =
        collect_view_ast(&index, kind, &mut collector, &mut warnings);
    let history_queries_parsed =
        collect_history_hints(&index, kind, history_sql, &mut collector, &mut warnings);
    collect_same_name(&index, &mut collector);
    DbFieldLineageResult {
        nodes: index.nodes,
        relations: collector.into_relations(),
        view_count,
        view_ast_parsed,
        history_queries_parsed,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_families_match_frontend_compatibility() {
        assert!(are_column_types_compatible("BIGINT", "INTEGER"));
        assert!(are_column_types_compatible("varchar(32)", "TEXT"));
        assert!(are_column_types_compatible(
            "DECIMAL(10,2)",
            "double precision"
        ));
        assert!(are_column_types_compatible(
            "timestamp with time zone",
            "datetime"
        ));
        assert!(!are_column_types_compatible("VARCHAR(32)", "BIGINT"));
        assert!(!are_column_types_compatible("jsonb", "integer"));
        assert!(are_column_types_compatible("GEOMETRY", "geometry"));
        assert!(!are_column_types_compatible("GEOMETRY", "point"));
        assert!(!are_column_types_compatible("", "TEXT"));
    }
}
