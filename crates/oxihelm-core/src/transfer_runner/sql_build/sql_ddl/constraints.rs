//! 自动建表约束与索引派生（内联外键 / 非主键索引），自 `sql_ddl.rs` 拆出以守住 600 行门禁。
//!
//! 外键统一内联进 `CREATE TABLE`（SQLite / PostgreSQL / MySQL / MariaDB / SQL Server 均支持），
//! 既避免跨表建表顺序问题，也让自动建表风控语义保持为 L1（CREATE + INSERT），不因新增索引/外键升级为 L2。

use oxihelm_db::sql_dump::{quote_ident, quote_table};
use oxihelm_types::{
    ConnectionKind, DbColumnMeta, DbForeignKeyMeta, DbIndexMeta, OxiError, OxiResult,
};

use super::render_create_table_sql;

/// 生成自动建表的完整语句组：建表（内联允许引用的外键）+ 非主键索引语句。
///
/// `fk_ref_allowed` 由调用方异步判定引用表在目标库是否已存在（SQLite 不强制引用表存在，全部放行）。
pub(crate) fn build_auto_create_statements(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
    mapped_columns: &[DbColumnMeta],
    source_indexes: &[DbIndexMeta],
    source_foreign_keys: &[DbForeignKeyMeta],
    fk_ref_allowed: &dyn Fn(&str) -> bool,
) -> OxiResult<Vec<String>> {
    if mapped_columns.is_empty() {
        return Err(OxiError::Validation("自动建表缺少列定义".into()));
    }
    let inline_fks = inline_foreign_keys(
        kind,
        table,
        mapped_columns,
        source_foreign_keys,
        fk_ref_allowed,
    );
    let create_sql = render_create_table_sql(kind, database, table, mapped_columns, &inline_fks)?;
    let mut statements = vec![create_sql];
    statements.extend(build_index_statements(
        kind,
        database,
        table,
        mapped_columns,
        source_indexes,
    ));
    Ok(statements)
}

/// 在目标列中按精确匹配优先、忽略大小写兜底解析列名；缺失返回 `None`。
fn resolve_mapped_column(columns: &[DbColumnMeta], name: &str) -> Option<String> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    columns
        .iter()
        .find(|c| c.name == name)
        .or_else(|| columns.iter().find(|c| c.name.eq_ignore_ascii_case(name)))
        .map(|c| c.name.clone())
}

fn resolve_fk_columns(
    kind: ConnectionKind,
    columns: &[DbColumnMeta],
    names: &[String],
) -> Option<Vec<String>> {
    if names.is_empty() {
        return None;
    }
    let mut resolved = Vec::with_capacity(names.len());
    for name in names {
        resolved.push(quote_ident(kind, &resolve_mapped_column(columns, name)?));
    }
    Some(resolved)
}

/// 归一化外键级联动作；`None`/空表示未声明，`Err(())` 表示不可移植动作（放弃该外键复制）。
fn normalize_fk_action(raw: Option<&str>) -> Result<Option<&'static str>, ()> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let upper = text.to_ascii_uppercase();
    match upper.as_str() {
        "CASCADE" => Ok(Some("CASCADE")),
        "RESTRICT" => Ok(Some("RESTRICT")),
        "NO ACTION" => Ok(Some("NO ACTION")),
        "SET NULL" => Ok(Some("SET NULL")),
        _ => Err(()),
    }
}

fn fk_actions_sql(fk: &DbForeignKeyMeta) -> Option<String> {
    let on_update = normalize_fk_action(fk.on_update.as_deref()).ok()?;
    let on_delete = normalize_fk_action(fk.on_delete.as_deref()).ok()?;
    let mut sql = String::new();
    if let Some(action) = on_update {
        sql.push_str(&format!(" ON UPDATE {action}"));
    }
    if let Some(action) = on_delete {
        sql.push_str(&format!(" ON DELETE {action}"));
    }
    Some(sql)
}

/// 内联外键子句：仅复制列齐全、动作可移植且引用表可用的外键（`CONSTRAINT name FOREIGN KEY ...`）。
/// 非 SQLite 目标必须显式引用列；SQLite 允许省略引用列（引用主键）。
fn inline_foreign_keys(
    kind: ConnectionKind,
    table: &str,
    columns: &[DbColumnMeta],
    foreign_keys: &[DbForeignKeyMeta],
    fk_ref_allowed: &dyn Fn(&str) -> bool,
) -> Vec<String> {
    if !matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Sqlserver
    ) {
        return Vec::new();
    }
    let mut clauses = Vec::new();
    for (idx, fk) in foreign_keys.iter().enumerate() {
        let ref_table = fk.referenced_table.trim();
        if ref_table.is_empty() || !fk_ref_allowed(ref_table) {
            continue;
        }
        if kind != ConnectionKind::Sqlite && fk.referenced_columns.is_empty() {
            continue;
        }
        let Some(cols) = resolve_fk_columns(kind, columns, &fk.columns) else {
            continue;
        };
        let Some(actions) = fk_actions_sql(fk) else {
            continue;
        };
        let raw_name = fk.name.trim();
        let cname = if raw_name.is_empty() {
            format!(
                "oxi_fk_{}_{}",
                table.trim().replace(['.', ' '], "_"),
                idx + 1
            )
        } else {
            String::from(raw_name)
        };
        let q_ref = quote_table(kind, None, ref_table);
        let ref_part = if fk.referenced_columns.is_empty() {
            q_ref
        } else {
            let ref_cols: Vec<String> = fk
                .referenced_columns
                .iter()
                .map(|c| quote_ident(kind, c.trim()))
                .collect();
            format!("{q_ref} ({})", ref_cols.join(", "))
        };
        clauses.push(format!(
            "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {ref_part}{actions}",
            quote_ident(kind, &cname),
            cols.join(", ")
        ));
    }
    clauses
}

/// 非主键索引：仅复制所有索引列都存在于目标列中的索引；SQLite 自动索引名改写为确定性名称。
fn build_index_statements(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
    mapped_columns: &[DbColumnMeta],
    source_indexes: &[DbIndexMeta],
) -> Vec<String> {
    if !matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Sqlserver
    ) {
        return Vec::new();
    }
    let q_table = quote_table(kind, database, table);
    let mut statements = Vec::new();
    for (idx, index) in source_indexes.iter().enumerate() {
        if index.is_primary || index.columns.is_empty() {
            continue;
        }
        let mut cols = Vec::with_capacity(index.columns.len());
        let mut all_found = true;
        for col_name in &index.columns {
            match resolve_mapped_column(mapped_columns, col_name) {
                Some(resolved) => cols.push(quote_ident(kind, &resolved)),
                None => {
                    all_found = false;
                    break;
                }
            }
        }
        if !all_found {
            continue;
        }
        let raw_name = index.name.trim();
        let name = if raw_name.is_empty()
            || raw_name
                .to_ascii_lowercase()
                .starts_with("sqlite_autoindex")
        {
            format!(
                "oxi_idx_{}_{}",
                table.trim().replace(['.', ' '], "_"),
                idx + 1
            )
        } else {
            String::from(raw_name)
        };
        let unique = if index.is_unique { "UNIQUE " } else { "" };
        statements.push(format!(
            "CREATE {unique}INDEX {} ON {q_table} ({});",
            quote_ident(kind, &name),
            cols.join(", ")
        ));
    }
    statements
}
