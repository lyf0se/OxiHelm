//! 自动建表规划：列类型/默认值映射 + 目标库外键引用表可用性检查 + 建表/索引/外键语句组生成。

use std::collections::HashSet;

use oxihelm_types::{ConnectionKind, ConnectionSummary, DbColumnMeta, DbTableStructure, OxiResult};

use super::sql_build::{build_auto_create_statements, map_structure_for_target};

/// 为缺失的目标表规划自动建表：返回映射后的列元数据与按顺序执行的 DDL 语句组。
///
/// 非 SQLite 目标仅当外键引用表已存在于目标库（或自引用）时才追加外键约束，
/// 避免跨表自动建表时因创建顺序导致 `ALTER TABLE ... ADD CONSTRAINT` 失败。
pub(super) async fn plan_auto_create(
    target_conn: &ConnectionSummary,
    target_secret: Option<&str>,
    target_db: Option<&str>,
    target_kind: ConnectionKind,
    target_table: &str,
    source: &DbTableStructure,
) -> OxiResult<(Vec<DbColumnMeta>, Vec<String>)> {
    let mapped = map_structure_for_target(target_kind, source)?;
    let mut allowed_refs: HashSet<String> = HashSet::new();
    for fk in &source.foreign_keys {
        let ref_table = fk.referenced_table.trim();
        if ref_table.is_empty() {
            continue;
        }
        let self_ref = ref_table.eq_ignore_ascii_case(target_table);
        if self_ref || target_kind == ConnectionKind::Sqlite {
            allowed_refs.insert(ref_table.to_ascii_lowercase());
            continue;
        }
        if let Ok(structure) =
            oxihelm_db::fetch_table_structure(target_conn, target_secret, target_db, ref_table)
                .await
        {
            if !structure.columns.is_empty() {
                allowed_refs.insert(ref_table.to_ascii_lowercase());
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
