//! 血缘表名查找索引与规范名解析（从 `lineage_ast.rs` 拆分的子模块）。

use std::collections::BTreeMap;

use sqlparser::ast::{Ident, ObjectName};

pub(crate) fn last_ident(name: &ObjectName) -> String {
    name.0.last().map(|id| id.value.clone()).unwrap_or_default()
}

pub(crate) fn full_name_lower(name: &ObjectName) -> String {
    name.0
        .iter()
        .map(|id| id.value.to_lowercase())
        .collect::<Vec<_>>()
        .join(".")
}

pub(crate) fn lower_ident(id: &Ident) -> String {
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
