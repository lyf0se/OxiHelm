//! 自动建表约束与索引派生（内联外键 / 非主键索引），自 `sql_ddl.rs` 拆出以守住 600 行门禁。
//!
//! 外键统一内联进 `CREATE TABLE`（SQLite / PostgreSQL / MySQL / MariaDB / SQL Server 均支持），
//! 既避免跨表建表顺序问题，也让自动建表风控语义保持为 L1（CREATE + INSERT），不因新增索引/外键升级为 L2。
//! 索引名与约束名统一按目标表名限定并限长，避免同库克隆表（users → users_copy）时沿用源名冲突。

use oxihelm_db::sql_dump::{quote_ident, quote_table};
use oxihelm_types::{
    ConnectionKind, DbColumnMeta, DbForeignKeyMeta, DbIndexMeta, OxiError, OxiResult,
};

use super::{render_create_table_sql, table_basename};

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

/// 归一化外键引用表名：
/// - PostgreSQL 源常返回 `schema.table`（如 `public.orgs`）；同表自引用（含一方缺 schema 的 `public.users` vs `users`）
///   统一改写为目标表名，保证外键指向新建表自身；
/// - SQLite / MySQL / MariaDB / SQL Server 目标去掉 schema 前缀，避免生成指向不存在 `public.orgs` 的坏外键。
pub(crate) fn normalize_fk_ref_table(kind: ConnectionKind, table: &str, ref_table: &str) -> String {
    let table = table.trim();
    let raw = ref_table.trim();
    let target_base = table_basename(table);
    let ref_base = table_basename(raw);
    let schemas_compatible = match (table.rsplit_once('.'), raw.rsplit_once('.')) {
        (Some((target_schema, _)), Some((ref_schema, _))) => {
            target_schema.trim().eq_ignore_ascii_case(ref_schema.trim())
        }
        _ => true,
    };
    let is_self =
        !ref_base.is_empty() && ref_base.eq_ignore_ascii_case(target_base) && schemas_compatible;
    if matches!(kind, ConnectionKind::Postgres | ConnectionKind::Oracle) {
        if is_self {
            return String::from(table);
        }
        if kind == ConnectionKind::Oracle && !raw.contains('.') {
            // Oracle 显式目标 Schema（HR.ORDERS）时，未限定引用表沿用同一 OWNER 前缀，避免指向当前用户 Schema
            if let Some((target_schema, _)) = table.rsplit_once('.') {
                let schema = target_schema.trim();
                if !schema.is_empty() {
                    return format!("{schema}.{raw}");
                }
            }
        }
        return String::from(raw);
    }
    String::from(ref_base)
}

/// 32 位 FNV-1a 哈希（超长标识符截断时追加确定性短后缀）。
fn fnv1a_hex(text: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in text.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

/// 目标方言标识符长度上限（字符数）：PostgreSQL 63 / MySQL·MariaDB 64 / SQL Server 128。
fn max_ident_chars(kind: ConnectionKind) -> usize {
    match kind {
        ConnectionKind::Postgres => 63,
        ConnectionKind::Mysql | ConnectionKind::Mariadb => 64,
        ConnectionKind::Sqlserver => 128,
        // 兼容 Oracle 11g（30 字节标识符上限），避免 12c+ 生成的对象在旧库建表失败
        ConnectionKind::Oracle => 30,
        _ => 128,
    }
}

/// 生成目标表作用域内的索引 / 外键约束名：`{table_basename}__{raw_or_generated}`。
/// 索引名在 PostgreSQL / SQLite 为 schema 级唯一，外键约束名在 MySQL 为库级唯一 / SQL Server 为 schema 级唯一，
/// 同库克隆表沿用源名会冲突，因此统一按目标表名限定；超过方言长度上限时截断并追加 8 位哈希。
fn scoped_object_name(kind: ConnectionKind, table: &str, raw: &str) -> String {
    let prefix: String = table_basename(table)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let candidate = format!("{prefix}__{raw}");
    let max = max_ident_chars(kind);
    if candidate.chars().count() <= max {
        return candidate;
    }
    let hash = fnv1a_hex(&candidate);
    let keep = max.saturating_sub(hash.len() + 1);
    let truncated: String = candidate.chars().take(keep).collect();
    format!("{truncated}_{hash}")
}

/// 在目标列中按精确匹配优先、忽略大小写兜底解析列元数据；缺失返回 `None`。
fn resolve_mapped_column<'a>(columns: &'a [DbColumnMeta], name: &str) -> Option<&'a DbColumnMeta> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    columns
        .iter()
        .find(|c| c.name == name)
        .or_else(|| columns.iter().find(|c| c.name.eq_ignore_ascii_case(name)))
}

/// MySQL/MariaDB 的 JSON 列不能直接建索引或作外键列（无前缀长度/键长限制），遇到即跳过该约束。
fn is_mysql_json_column(kind: ConnectionKind, col: &DbColumnMeta) -> bool {
    matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb)
        && col.data_type.trim().eq_ignore_ascii_case("JSON")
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
        let meta = resolve_mapped_column(columns, name)?;
        if is_mysql_json_column(kind, meta) {
            return None;
        }
        resolved.push(quote_ident(kind, &meta.name));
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

fn fk_actions_sql(kind: ConnectionKind, fk: &DbForeignKeyMeta) -> Option<String> {
    if kind == ConnectionKind::Oracle {
        // Oracle 外键不支持 ON UPDATE，ON DELETE 仅支持 CASCADE / SET NULL；
        // RESTRICT / NO ACTION 按 Oracle 默认 NO ACTION 省略，其余不可移植动作放弃该外键。
        let on_delete = normalize_fk_action(fk.on_delete.as_deref()).ok()?;
        let mut sql = String::new();
        if let Some(action) = on_delete {
            if matches!(action, "CASCADE" | "SET NULL") {
                sql.push_str(&format!(" ON DELETE {action}"));
            }
        }
        return Some(sql);
    }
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
            | ConnectionKind::Oracle
    ) {
        return Vec::new();
    }
    let mut clauses = Vec::new();
    for (idx, fk) in foreign_keys.iter().enumerate() {
        let ref_table = fk.referenced_table.trim();
        if ref_table.is_empty() {
            continue;
        }
        let normalized_ref = normalize_fk_ref_table(kind, table, ref_table);
        if !fk_ref_allowed(&normalized_ref) {
            continue;
        }
        if kind != ConnectionKind::Sqlite && fk.referenced_columns.is_empty() {
            continue;
        }
        let Some(cols) = resolve_fk_columns(kind, columns, &fk.columns) else {
            continue;
        };
        let self_ref = table_basename(&normalized_ref).eq_ignore_ascii_case(table_basename(table));
        if self_ref
            && !fk.referenced_columns.is_empty()
            && resolve_fk_columns(kind, columns, &fk.referenced_columns).is_none()
        {
            continue;
        }
        let Some(actions) = fk_actions_sql(kind, fk) else {
            continue;
        };
        let raw_name = fk.name.trim();
        let base_name = if raw_name.is_empty() {
            format!("fk_{}", idx + 1)
        } else {
            String::from(raw_name)
        };
        let cname = scoped_object_name(kind, table, &base_name);
        let q_ref = quote_table(kind, None, &normalized_ref);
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

/// 非主键索引：仅复制索引列齐全且目标方言可索引的索引；索引名按目标表名限定。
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
            | ConnectionKind::Oracle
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
                Some(meta) if !is_mysql_json_column(kind, meta) => {
                    cols.push(quote_ident(kind, &meta.name));
                }
                _ => {
                    all_found = false;
                    break;
                }
            }
        }
        if !all_found {
            continue;
        }
        let raw_name = index.name.trim();
        let base_name = if raw_name.is_empty()
            || raw_name
                .to_ascii_lowercase()
                .starts_with("sqlite_autoindex")
        {
            format!("idx_{}", idx + 1)
        } else {
            String::from(raw_name)
        };
        let name = scoped_object_name(kind, table, &base_name);
        let unique = if index.is_unique { "UNIQUE " } else { "" };
        statements.push(format!(
            "CREATE {unique}INDEX {} ON {q_table} ({});",
            quote_ident(kind, &name),
            cols.join(", ")
        ));
    }
    statements
}
