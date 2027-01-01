//! 自动建表规划：列类型/默认值映射 + 目标库外键引用表可用性检查 + 建表/索引/外键语句组生成。

use std::collections::HashSet;

use oxihelm_types::{ConnectionKind, ConnectionSummary, DbColumnMeta, DbTableStructure, OxiResult};

use super::sql_build::{
    build_auto_create_statements, map_structure_for_target, normalize_fk_ref_table, table_basename,
};

/// 为缺失的目标表规划自动建表：返回映射后的列元数据与按顺序执行的 DDL 语句组。
///
/// 外键复制条件：SQLite 全部放行；自引用放行；非 SQLite 仅当引用表已存在于目标库，
/// 或已由同一批次中先前的自动建表计划创建（`prior_batch_targets`，小写表名基名）时才追加，
/// 避免跨表自动建表时因创建顺序导致 `FOREIGN KEY` 引用失败。
pub(super) async fn plan_auto_create(
    target_conn: &ConnectionSummary,
    target_secret: Option<&str>,
    target_db: Option<&str>,
    target_kind: ConnectionKind,
    target_table: &str,
    source: &DbTableStructure,
    prior_batch_targets: &HashSet<String>,
) -> OxiResult<(Vec<DbColumnMeta>, Vec<String>)> {
    let mapped = map_structure_for_target(target_kind, source)?;
    let mut allowed_refs: HashSet<String> = HashSet::new();
    for fk in &source.foreign_keys {
        let ref_table = fk.referenced_table.trim();
        if ref_table.is_empty() {
            continue;
        }
        let normalized = normalize_fk_ref_table(target_kind, target_table, ref_table);
        let self_ref = if target_kind == ConnectionKind::Postgres {
            normalized.eq_ignore_ascii_case(target_table.trim())
        } else {
            normalized.eq_ignore_ascii_case(table_basename(target_table))
        };
        let ref_base = table_basename(&normalized).to_ascii_lowercase();
        if self_ref
            || target_kind == ConnectionKind::Sqlite
            || prior_batch_targets.contains(&ref_base)
        {
            allowed_refs.insert(normalized.to_ascii_lowercase());
            continue;
        }
        if let Ok(structure) =
            oxihelm_db::fetch_table_structure(target_conn, target_secret, target_db, &normalized)
                .await
        {
            if !structure.columns.is_empty() {
                allowed_refs.insert(normalized.to_ascii_lowercase());
            }
        }
    }
    let statements = build_auto_create_statements(
        target_kind,
        target_db,
        target_table,
        &mapped,
        &source.indexes,
        &source.foreign_keys,
        &|ref_table| allowed_refs.contains(&ref_table.to_ascii_lowercase()),
    )?;
    Ok((mapped, statements))
}
