//! 跨库数据传输的 SQL 构造与类型映射纯函数（不触达任何 I/O，便于单测与风控文案复用）。

use oxihelm_types::{ConnectionKind, DbColumnMeta, OxiError, OxiResult};

use oxihelm_db::query_export::ExportCell;
use oxihelm_db::sql_dump::{quote_ident, quote_table};

mod sql_ddl;
#[cfg(test)]
pub(crate) use sql_ddl::build_create_table_sql;
pub(crate) use sql_ddl::{
    build_auto_create_statements, map_structure_for_target, normalize_fk_ref_table, table_basename,
};

/// 传输写入模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransferMode {
    Append,
    Replace,
    Upsert,
}

impl TransferMode {
    pub(crate) fn parse(raw: &str) -> OxiResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "append" => Ok(Self::Append),
            "replace" => Ok(Self::Replace),
            "upsert" => Ok(Self::Upsert),
            other => Err(OxiError::Validation(format!(
                "不支持的传输写入模式：{other}（仅支持 append / replace / upsert）"
            ))),
        }
    }
}

/// 校验源端是否支持流式读取（`query_export::stream_query_export`）。
pub(crate) fn ensure_supported_source_kind(kind: ConnectionKind) -> OxiResult<()> {
    match kind {
        ConnectionKind::Mysql
        | ConnectionKind::Mariadb
        | ConnectionKind::Sqlite
        | ConnectionKind::Postgres
        | ConnectionKind::Sqlserver
        | ConnectionKind::Clickhouse
        | ConnectionKind::Oracle => Ok(()),
        other => Err(OxiError::Validation(format!(
            "源连接类型 {other:?} 不支持关系型流式读取，无法作为数据传输源端"
        ))),
    }
}

/// 校验目标端是否支持批量事务写入与指定写入模式。
pub(crate) fn ensure_supported_target_kind(
    kind: ConnectionKind,
    mode: TransferMode,
) -> OxiResult<()> {
    match kind {
        ConnectionKind::Mysql
        | ConnectionKind::Mariadb
        | ConnectionKind::Sqlite
        | ConnectionKind::Postgres
        | ConnectionKind::Sqlserver
        | ConnectionKind::Clickhouse
        | ConnectionKind::Oracle => {}
        other => {
            return Err(OxiError::Validation(format!(
                "目标连接类型 {other:?} 不支持批量事务写入"
            )));
        }
    }
    if mode == TransferMode::Upsert
        && !matches!(
            kind,
            ConnectionKind::Mysql
                | ConnectionKind::Mariadb
                | ConnectionKind::Sqlite
                | ConnectionKind::Postgres
        )
    {
        return Err(OxiError::Validation(format!(
            "Upsert 模式仅支持 MySQL / MariaDB / PostgreSQL / SQLite，当前目标引擎为 {kind:?}；请改用 append 或 replace，或先在目标库手动处理冲突"
        )));
    }
    Ok(())
}

/// 按目标字段类型与方言把 JSON 单元格值格式化为安全 SQL 字面量（与 `data_import` 共用同一真相）。
///
/// 遇到二进制/高精度占位文本（`<BINARY N bytes>` 等）直接拒绝，避免把占位文本写入目标库。
#[cfg(test)]
pub(crate) fn format_value_literal(
    kind: ConnectionKind,
    value: &serde_json::Value,
    col_meta: Option<&DbColumnMeta>,
) -> OxiResult<String> {
    oxihelm_db::data_io_ext::value_literal::format_value_literal(kind, value, col_meta)
}

/// 传输保真路径单元格格式化：原始字节按目标方言输出十六进制字面量，其余值沿用占位文本守卫。
fn format_export_cell_literal(
    kind: ConnectionKind,
    cell: &oxihelm_db::query_export::ExportCell,
    col_meta: Option<&DbColumnMeta>,
) -> OxiResult<String> {
    oxihelm_db::data_io_ext::value_literal::format_export_cell_literal(kind, cell, col_meta)
}

/// 源列 → 目标列的显式映射（规划阶段解析一次；执行阶段按 `source_index` 从 SELECT 结果行取值）。
#[derive(Debug, Clone)]
pub(crate) struct ColumnMapping {
    /// 源 `SELECT *` 结果行中的列下标（与 `source_name` 对应）。
    pub(crate) source_index: usize,
    pub(crate) source_name: String,
    pub(crate) target_name: String,
    pub(crate) target_meta: DbColumnMeta,
}

/// 将源查询列映射到目标表的实际列名与列元数据（精确匹配优先，其次忽略大小写）。
/// 源列在目标表中不存在时返回明确校验错误；同一目标列被多个源列映射时也会拒绝。
pub(crate) fn resolve_column_mapping(
    source_columns: &[String],
    target_columns: &[DbColumnMeta],
) -> OxiResult<Vec<ColumnMapping>> {
    if source_columns.is_empty() {
        return Err(OxiError::Validation("源表没有可写入的列".into()));
    }
    let mut mappings = Vec::with_capacity(source_columns.len());
    let mut missing = Vec::new();
    for (source_index, src) in source_columns.iter().enumerate() {
        let exact = target_columns.iter().find(|c| c.name == *src);
        let matched = exact.or_else(|| {
            target_columns
                .iter()
                .find(|c| c.name.eq_ignore_ascii_case(src))
        });
        match matched {
            Some(meta) => mappings.push(ColumnMapping {
                source_index,
                source_name: src.clone(),
                target_name: meta.name.clone(),
                target_meta: meta.clone(),
            }),
            None => missing.push(src.clone()),
        }
    }
    if !missing.is_empty() {
        return Err(OxiError::Validation(format!(
            "源列在目标表中不存在：{}（请先在目标表补齐列，或关闭自动建表并手动建表后重试）",
            missing.join(", ")
        )));
    }
    for idx in 0..mappings.len() {
        if let Some(dup) = mappings[..idx].iter().find(|prev| {
            prev.target_name
                .eq_ignore_ascii_case(&mappings[idx].target_name)
        }) {
            return Err(OxiError::Validation(format!(
                "源列 {} 与 {} 同时映射到目标列 {}（大小写不敏感重名），请修正列名后重试",
                dup.source_name, mappings[idx].source_name, mappings[idx].target_name
            )));
        }
    }
    Ok(mappings)
}

/// 将源查询列映射到目标表的实际列名与列元数据（`resolve_column_mapping` 的姓名/元数据视图）。
#[cfg(test)]
pub(crate) fn resolve_target_columns(
    source_columns: &[String],
    target_columns: &[DbColumnMeta],
) -> OxiResult<(Vec<String>, Vec<DbColumnMeta>)> {
    let mappings = resolve_column_mapping(source_columns, target_columns)?;
    let names = mappings.iter().map(|m| m.target_name.clone()).collect();
    let metas = mappings.into_iter().map(|m| m.target_meta).collect();
    Ok((names, metas))
}

fn upsert_suffix(
    kind: ConnectionKind,
    target_cols: &[String],
    pk_cols: &[String],
) -> OxiResult<String> {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let update_cols: Vec<String> = target_cols
                .iter()
                .filter(|c| !pk_cols.iter().any(|pk| pk.eq_ignore_ascii_case(c)))
                .map(|c| {
                    let q = quote_ident(kind, c);
                    format!("{q} = VALUES({q})")
                })
                .collect();
            if update_cols.is_empty() {
                let pk = pk_cols
                    .first()
                    .ok_or_else(|| OxiError::Validation("Upsert 需要目标表具有主键".into()))?;
                let q = quote_ident(kind, pk);
                Ok(format!(" ON DUPLICATE KEY UPDATE {q} = {q}"))
            } else {
                Ok(format!(
                    " ON DUPLICATE KEY UPDATE {}",
                    update_cols.join(", ")
                ))
            }
        }
        ConnectionKind::Sqlite | ConnectionKind::Postgres => {
            // ON CONFLICT (主键) DO UPDATE SET 非主键列 = EXCLUDED.列
            let pk_sql = pk_cols
                .iter()
                .map(|c| quote_ident(kind, c))
                .collect::<Vec<_>>()
                .join(", ");
            let update_cols: Vec<String> = target_cols
                .iter()
                .filter(|c| !pk_cols.iter().any(|pk| pk.eq_ignore_ascii_case(c)))
                .map(|c| {
                    let q = quote_ident(kind, c);
                    format!("{q} = EXCLUDED.{q}")
                })
                .collect();
            if update_cols.is_empty() {
                Ok(format!(" ON CONFLICT ({pk_sql}) DO NOTHING"))
            } else {
                Ok(format!(
                    " ON CONFLICT ({pk_sql}) DO UPDATE SET {}",
                    update_cols.join(", ")
                ))
            }
        }
        other => Err(OxiError::Validation(format!(
            "Upsert 模式不支持目标引擎 {other:?}"
        ))),
    }
}

/// 校验 Upsert 所需的主键元数据：MySQL 允许无主键但语义退化，因此统一要求目标表存在主键列。
pub(crate) fn collect_primary_keys(target_columns: &[DbColumnMeta]) -> Vec<String> {
    target_columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| c.name.clone())
        .collect()
}

/// 构造一批多行 INSERT 所需的上下文（避免多参数函数，便于流式写入复用）。
#[derive(Clone, Copy)]
pub(crate) struct InsertSqlSpec<'a> {
    pub(crate) kind: ConnectionKind,
    pub(crate) database: Option<&'a str>,
    pub(crate) table: &'a str,
    pub(crate) target_cols: &'a [String],
    pub(crate) target_metas: &'a [DbColumnMeta],
    pub(crate) pk_cols: &'a [String],
    pub(crate) mode: TransferMode,
}

/// 单测兼容入口：把 JSON 行包装为保真单元格后委托同一构造器。
#[cfg(test)]
pub(crate) fn build_batch_insert_sql(
    spec: &InsertSqlSpec<'_>,
    rows: &[Vec<serde_json::Value>],
) -> OxiResult<String> {
    let cells: Vec<Vec<oxihelm_db::query_export::ExportCell>> = rows
        .iter()
        .map(|row| {
            row.iter()
                .cloned()
                .map(oxihelm_db::query_export::ExportCell::Json)
                .collect()
        })
        .collect();
    build_batch_insert_cells_sql(spec, &cells)
}

/// 校验并构造 INSERT 语句的固定前缀与后缀（列清单 / Upsert 子句）。
fn insert_statement_parts(spec: &InsertSqlSpec<'_>) -> OxiResult<(String, String)> {
    let InsertSqlSpec {
        kind,
        database,
        table,
        target_cols,
        pk_cols,
        mode,
        ..
    } = *spec;
    if target_cols.is_empty() {
        return Err(OxiError::Validation("目标表列不能为空".into()));
    }
    if pk_cols.is_empty() && mode == TransferMode::Upsert {
        return Err(OxiError::Validation(
            "Upsert 模式需要目标表具有主键（当前未识别到主键列），请改用 append/replace 或补充主键"
                .into(),
        ));
    }
    let q_table = quote_table(kind, database, table);
    let cols_sql = target_cols
        .iter()
        .map(|c| quote_ident(kind, c))
        .collect::<Vec<_>>()
        .join(", ");
    let prefix = format!("INSERT INTO {q_table} ({cols_sql}) VALUES ");
    let suffix = if mode == TransferMode::Upsert {
        upsert_suffix(kind, target_cols, pk_cols)?
    } else {
        String::new()
    };
    Ok((prefix, suffix))
}

/// 格式化单行为多行 INSERT 的元组字面量（`(...)`）。
fn format_insert_tuple(
    spec: &InsertSqlSpec<'_>,
    row: &[ExportCell],
    row_idx: usize,
) -> OxiResult<String> {
    if row.len() != spec.target_cols.len() {
        return Err(OxiError::Validation(format!(
            "源数据第 {} 行列数 {} 与目标列数 {} 不一致",
            row_idx + 1,
            row.len(),
            spec.target_cols.len()
        )));
    }
    let mut formatted = Vec::with_capacity(row.len());
    for (idx, value) in row.iter().enumerate() {
        formatted.push(format_export_cell_literal(
            spec.kind,
            value,
            spec.target_metas.get(idx),
        )?);
    }
    Ok(format!("({})", formatted.join(", ")))
}

/// 构造一批行的多行 INSERT（含 append/replace/upsert 方言差异与二进制十六进制字面量）。
pub(crate) fn build_batch_insert_cells_sql(
    spec: &InsertSqlSpec<'_>,
    rows: &[Vec<ExportCell>],
) -> OxiResult<String> {
    if rows.is_empty() {
        return Err(OxiError::Validation("没有可写入的数据行".into()));
    }
    let (prefix, suffix) = insert_statement_parts(spec)?;
    let mut tuples = Vec::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        tuples.push(format_insert_tuple(spec, row, row_idx)?);
    }
    Ok(format!("{prefix}{}{suffix};", tuples.join(", ")))
}

/// Oracle 目标端批量写入：逐行生成单条 `INSERT ... VALUES (...);` 语句列表。
///
/// Oracle 11g–21c 不支持多行 `VALUES (...), (...)`（23ai 才支持），因此批量写入由
/// `execute_sql_batch_tx` 在同一连接/事务内顺序执行全部单行语句并统一 `COMMIT`。
pub(crate) fn build_single_row_insert_cells_sql(
    spec: &InsertSqlSpec<'_>,
    rows: &[Vec<ExportCell>],
) -> OxiResult<Vec<String>> {
    if rows.is_empty() {
        return Err(OxiError::Validation("没有可写入的数据行".into()));
    }
    let (prefix, suffix) = insert_statement_parts(spec)?;
    let mut statements = Vec::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        let tuple = format_insert_tuple(spec, row, row_idx)?;
        statements.push(format!("{prefix}{tuple}{suffix};"));
    }
    Ok(statements)
}

/// MySQL/MariaDB 单趟按字节上限切批：逐行格式化一次并累加已序列化字节，超限前落盘当前批，
/// 避免“先拼整条超限 SQL 再二分重算”造成的 O(N log N) 重复格式化与瞬时内存翻倍。
pub(crate) fn build_mysql_insert_chunks(
    spec: &InsertSqlSpec<'_>,
    rows: &[Vec<ExportCell>],
    max_bytes: usize,
) -> OxiResult<Vec<(String, usize)>> {
    if rows.is_empty() {
        return Err(OxiError::Validation("没有可写入的数据行".into()));
    }
    let (prefix, suffix) = insert_statement_parts(spec)?;
    // 固定开销：前缀 + 后缀 + 末尾分号
    let overhead = prefix.len() + suffix.len() + 1;
    let mut chunks: Vec<(String, usize)> = Vec::new();
    let mut tuples: Vec<String> = Vec::new();
    let mut chunk_len = overhead;
    let mut chunk_rows = 0usize;
    for (row_idx, row) in rows.iter().enumerate() {
        let tuple = format_insert_tuple(spec, row, row_idx)?;
        // 元组间以 ", " 分隔（2 字节）；单行自身超限时仍独立成批（无法再拆）
        let added = tuple.len() + usize::from(!tuples.is_empty()) * 2;
        if !tuples.is_empty() && chunk_len + added > max_bytes {
            chunks.push((
                format!("{prefix}{}{suffix};", tuples.join(", ")),
                chunk_rows,
            ));
            tuples.clear();
            chunk_len = overhead;
            chunk_rows = 0;
        }
        chunk_len += tuple.len() + usize::from(!tuples.is_empty()) * 2;
        tuples.push(tuple);
        chunk_rows += 1;
    }
    if !tuples.is_empty() {
        chunks.push((
            format!("{prefix}{}{suffix};", tuples.join(", ")),
            chunk_rows,
        ));
    }
    Ok(chunks)
}

/// 引擎默认批大小（未显式传入 `batchSize` 时）：PostgreSQL COPY / MySQL 字节自适应批可承受更大批次。
pub(crate) fn default_batch_size_for(kind: ConnectionKind) -> usize {
    match kind {
        ConnectionKind::Postgres | ConnectionKind::Mysql | ConnectionKind::Mariadb => 1000,
        _ => 200,
    }
}

/// 构造 PostgreSQL `COPY ... FROM STDIN` 文本格式语句（列清单显式引用，避免依赖表列顺序）。
pub(crate) fn build_pg_copy_sql(
    database: Option<&str>,
    table: &str,
    target_cols: &[String],
) -> OxiResult<String> {
    if target_cols.is_empty() {
        return Err(OxiError::Validation("目标表列不能为空".into()));
    }
    let q_table = quote_table(ConnectionKind::Postgres, database, table);
    let cols = target_cols
        .iter()
        .map(|c| quote_ident(ConnectionKind::Postgres, c))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!("COPY {q_table} ({cols}) FROM STDIN"))
}

/// 将一批保真单元格编码为 PostgreSQL COPY 文本载荷（每行以 `\n` 结束，字段以 `\t` 分隔）。
pub(crate) fn encode_pg_copy_batch(
    rows: &[Vec<ExportCell>],
    target_metas: &[DbColumnMeta],
) -> OxiResult<String> {
    let mut payload = String::new();
    for row in rows {
        if row.len() != target_metas.len() {
            return Err(OxiError::Validation(format!(
                "源数据行列数 {} 与目标列数 {} 不一致",
                row.len(),
                target_metas.len()
            )));
        }
        for (idx, cell) in row.iter().enumerate() {
            if idx > 0 {
                payload.push('\t');
            }
            payload.push_str(
                &oxihelm_db::data_io_ext::value_literal::format_pg_copy_cell(
                    cell,
                    target_metas.get(idx),
                )?,
            );
        }
        payload.push('\n');
    }
    Ok(payload)
}

/// 目标表清空语句（SQLite 不支持 TRUNCATE，统一降级为无 WHERE 的 DELETE）。
pub(crate) fn build_clear_target_sql(
    kind: ConnectionKind,
    database: Option<&str>,
    table: &str,
) -> String {
    let q = quote_table(kind, database, table);
    if kind == ConnectionKind::Sqlite {
        format!("DELETE FROM {q};")
    } else {
        format!("TRUNCATE TABLE {q};")
    }
}

/// 构造代表性风控命令所需的上下文（避免多参数函数）。
#[derive(Clone, Copy)]
pub(crate) struct RiskCommandSpec<'a> {
    pub(crate) kind: ConnectionKind,
    pub(crate) database: Option<&'a str>,
    pub(crate) table: &'a str,
    pub(crate) insert_cols: &'a [String],
    pub(crate) pk_cols: &'a [String],
    pub(crate) mode: TransferMode,
    pub(crate) will_clear: bool,
    pub(crate) create_sql: Option<&'a str>,
}

/// 为服务端风控评估构造代表性命令文本（覆盖自动建表、前置清空与写入语义）。
pub(crate) fn build_risk_command(spec: &RiskCommandSpec<'_>) -> OxiResult<String> {
    let RiskCommandSpec {
        kind,
        database,
        table,
        insert_cols,
        pk_cols,
        mode,
        will_clear,
        create_sql,
    } = *spec;
    let mut parts: Vec<String> = Vec::new();
    if let Some(create) = create_sql {
        parts.push(create.to_string());
    }
    if will_clear {
        parts.push(build_clear_target_sql(kind, database, table));
    }
    let q_table = quote_table(kind, database, table);
    let cols_sql = if insert_cols.is_empty() {
        String::new()
    } else {
        format!(
            " ({})",
            insert_cols
                .iter()
                .map(|c| quote_ident(kind, c))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let placeholders = if insert_cols.is_empty() {
        "NULL".to_string()
    } else {
        vec!["NULL"; insert_cols.len()].join(", ")
    };
    let suffix = if mode == TransferMode::Upsert {
        if pk_cols.is_empty() {
            // 交由后续校验给出明确错误；此处仅用于代表性风控文本
            String::new()
        } else {
            upsert_suffix(kind, insert_cols, pk_cols)?
        }
    } else {
        String::new()
    };
    parts.push(format!(
        "INSERT INTO {q_table}{cols_sql} VALUES ({placeholders}){suffix};"
    ));
    Ok(parts.join("\n"))
}

#[cfg(test)]
#[path = "sql_build_tests.rs"]
mod tests;
