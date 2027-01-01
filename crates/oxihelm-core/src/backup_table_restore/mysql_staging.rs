//! MySQL/MariaDB 原子换表计划构建（backup_table_restore 子模块）。

use oxihelm_types::ConnectionKind;

/// MySQL/MariaDB 原子换表计划（纯数据，可单测）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct MysqlSwapPlan {
    /// 单条原子 `RENAME TABLE ...`（包含所有存在/不存在表的换入换出对）。
    pub rename_sql: String,
    /// 换表成功后清理旧表备份的 `DROP TABLE` 语句。
    pub drop_backup_sqls: Vec<String>,
    /// 任一失败路径下清理暂存表的 `DROP TABLE IF EXISTS` 语句。
    pub cleanup_staging_sqls: Vec<String>,
}

impl MysqlSwapPlan {
    /// 用于服务端风控评估的预览文本（换表 + 旧表清理）。
    pub(super) fn risk_preview(&self) -> String {
        let mut parts = vec![self.rename_sql.clone()];
        parts.extend(self.drop_backup_sqls.iter().cloned());
        parts.join("\n")
    }
}

fn staging_qualifier<'a>(
    table: &'a oxihelm_db::table_restore::StagingTable,
    fallback_db: Option<&'a str>,
) -> Option<&'a str> {
    table
        .qualifier
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(fallback_db)
}

fn existing_table_names(existing: &[String], original_name: &str) -> bool {
    existing.iter().any(|name| {
        let trimmed = name.trim();
        if trimmed.eq_ignore_ascii_case(original_name) {
            return true;
        }
        trimmed
            .rsplit('.')
            .next()
            .map(|seg| {
                seg.trim_matches(|c| c == '`' || c == '"' || c == '[' || c == ']')
                    .eq_ignore_ascii_case(original_name)
            })
            .unwrap_or(false)
    })
}

/// 构造 MySQL/MariaDB 原子换表计划：
/// - 原表存在：`orig TO backup, staging TO orig`；原表不存在：`staging TO orig`；
/// - 所有对合并进**同一条** `RENAME TABLE`，MySQL 保证多对重命名原子生效。
pub(super) fn build_mysql_swap_plan(
    kind: ConnectionKind,
    fallback_db: Option<&str>,
    staging: &[oxihelm_db::table_restore::StagingTable],
    existing: &[String],
) -> MysqlSwapPlan {
    let mut pairs: Vec<String> = Vec::new();
    let mut drop_backup_sqls: Vec<String> = Vec::new();
    let mut cleanup_staging_sqls: Vec<String> = Vec::new();
    for table in staging {
        let qualifier = staging_qualifier(table, fallback_db);
        let orig = oxihelm_db::sql_dump::quote_table(kind, qualifier, &table.original_name);
        let staging_q = oxihelm_db::sql_dump::quote_table(kind, qualifier, &table.staging_name);
        let backup_q = oxihelm_db::sql_dump::quote_table(kind, qualifier, &table.backup_name);
        if existing_table_names(existing, &table.original_name) {
            pairs.push(format!("{orig} TO {backup_q}"));
            pairs.push(format!("{staging_q} TO {orig}"));
            drop_backup_sqls.push(format!("DROP TABLE IF EXISTS {backup_q};"));
        } else {
            pairs.push(format!("{staging_q} TO {orig}"));
        }
        cleanup_staging_sqls.push(format!("DROP TABLE IF EXISTS {staging_q};"));
    }
    MysqlSwapPlan {
        rename_sql: if pairs.is_empty() {
            String::new()
        } else {
            format!("RENAME TABLE {};", pairs.join(", "))
        },
        drop_backup_sqls,
        cleanup_staging_sqls,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup_table_restore::{create_secure_temp_sql, random_token};
    use oxihelm_db::table_restore::{plan_mysql_staging_tables, StagingTable};
    use std::fs;
    use std::fs::OpenOptions;

    fn staging(tables: &[&str]) -> Vec<StagingTable> {
        let owned: Vec<String> = tables.iter().map(|t| t.to_string()).collect();
        plan_mysql_staging_tables(&owned, "ab12cd34").unwrap()
    }

    #[test]
    fn existing_table_swaps_via_backup_name_and_new_table_direct_renames() {
        let plan = build_mysql_swap_plan(
            ConnectionKind::Mysql,
            Some("shop"),
            &staging(&["orders", "sales.items"]),
            &["orders".to_string()],
        );
        assert_eq!(
            plan.rename_sql,
            "RENAME TABLE `shop`.`orders` TO `shop`.`orders__oxi_old_ab12cd34`, `shop`.`orders__oxi_restore_ab12cd34` TO `shop`.`orders`, `sales`.`items__oxi_restore_ab12cd34` TO `sales`.`items`;"
        );
        assert_eq!(
            plan.drop_backup_sqls,
            vec!["DROP TABLE IF EXISTS `shop`.`orders__oxi_old_ab12cd34`;"]
        );
        assert_eq!(plan.cleanup_staging_sqls.len(), 2);
        assert!(plan
            .cleanup_staging_sqls
            .iter()
            .all(|s| s.contains("__oxi_restore_ab12cd34")));
        assert!(plan.risk_preview().contains("RENAME TABLE"));
        assert!(plan.risk_preview().contains("DROP TABLE IF EXISTS"));
    }

    #[test]
    fn tables_normalized_case_insensitively_and_empty_plan_is_noop() {
        let plan = build_mysql_swap_plan(
            ConnectionKind::Mariadb,
            None,
            &staging(&["Orders"]),
            &["`orders`".to_string()],
        );
        assert!(plan
            .rename_sql
            .contains("`Orders` TO `orders__oxi_old_ab12cd34`"));
        assert!(plan
            .rename_sql
            .contains("`orders__oxi_restore_ab12cd34` TO `Orders`"));
        let empty = build_mysql_swap_plan(ConnectionKind::Mysql, None, &[], &[]);
        assert!(empty.rename_sql.is_empty());
        assert!(empty.drop_backup_sqls.is_empty());
        assert!(empty.cleanup_staging_sqls.is_empty());
    }

    #[test]
    fn secure_temp_sql_files_use_random_create_new_names() {
        let (path_a, _file_a) = create_secure_temp_sql().unwrap();
        let (path_b, _file_b) = create_secure_temp_sql().unwrap();
        assert_ne!(path_a, path_b);
        assert!(path_a.is_file() && path_b.is_file());
        let name = path_a.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("oxihelm_restore_"));
        assert!(name.ends_with(".sql"));
        assert!(!name.contains("oxi_table_restore"));
        // 二次创建同名文件必须失败（create_new 防抢占），验证不会复写已存在文件
        let again = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path_a);
        assert!(again.is_err());
        let _ = fs::remove_file(&path_a);
        let _ = fs::remove_file(&path_b);
    }

    #[test]
    fn random_tokens_are_distinct_and_hex() {
        let a = random_token();
        let b = random_token();
        assert_ne!(a, b);
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
