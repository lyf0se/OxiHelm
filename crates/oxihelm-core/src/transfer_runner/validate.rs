//! 树木传输的参数归一化与错误文案辅助（纯函数，无 I/O）。

use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError, OxiResult};

pub(super) fn cancelled_error(
    completed_tables: usize,
    total_tables: usize,
    rows_written: u64,
) -> OxiError {
    OxiError::Execution(format!(
        "数据传输已取消：已完成 {completed_tables}/{total_tables} 张表，已提交 {rows_written} 行；未提交批次事务已回滚，已提交批次保持写入"
    ))
}

/// 计算指定连接的有效数据库名（SQLite 固定 `main`，其余回退连接默认库）。
pub(super) fn effective_database(
    conn: &ConnectionSummary,
    requested: Option<&str>,
) -> Option<String> {
    if let Some(db) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(db.to_string());
    }
    if conn.kind == ConnectionKind::Sqlite {
        return Some("main".to_string());
    }
    conn.database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(super) fn normalize_source_tables(raw: &[String]) -> OxiResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    if out.is_empty() {
        return Err(OxiError::Validation(
            "请至少选择一个源表（sourceTables 不能为空）".into(),
        ));
    }
    Ok(out)
}

pub(super) fn resolve_target_tables(
    input: &[String],
    source_tables: &[String],
) -> OxiResult<Vec<String>> {
    let targets: Vec<String> = if input.iter().all(|t| t.trim().is_empty()) {
        source_tables.to_vec()
    } else {
        input.iter().map(|t| t.trim().to_string()).collect()
    };
    if targets.len() != source_tables.len() {
        return Err(OxiError::Validation(format!(
            "目标表映射数量（{}）必须与源表数量（{}）一致；同名传输可留空目标表列表",
            targets.len(),
            source_tables.len()
        )));
    }
    if targets.iter().any(|t| t.is_empty()) {
        return Err(OxiError::Validation(
            "目标表名不能为空（请为每张源表指定同名的目标表或显式映射）".into(),
        ));
    }
    for (idx, name) in targets.iter().enumerate() {
        if targets[..idx]
            .iter()
            .any(|prev| prev.eq_ignore_ascii_case(name))
        {
            return Err(OxiError::Validation(format!(
                "目标表不能重复映射同一张表：{name}"
            )));
        }
    }
    Ok(targets)
}
