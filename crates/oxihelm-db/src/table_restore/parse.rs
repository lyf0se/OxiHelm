//! 按表恢复的标识符/表引用解析与暂存表命名计划（table_restore 子模块）。

use oxihelm_types::{OxiError, OxiResult};

/// MySQL 暂存表命名后缀前缀。
pub const STAGING_SUFFIX_PREFIX: &str = "__oxi_restore_";

/// 解析后的所选表（`qualifier`/`original_name` 保留原始大小写，`name` 为小写匹配键）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedTable {
    pub display: String,
    pub qualifier: Option<String>,
    pub original_name: String,
    pub name: String,
}

/// MySQL/MariaDB 暂存表恢复计划：所选表 → 暂存表 / 旧表备份名（与所选表一一对应）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagingTable {
    pub display: String,
    pub qualifier: Option<String>,
    pub original_name: String,
    pub staging_name: String,
    pub backup_name: String,
}

pub(super) struct IdentSeg<'a> {
    pub(super) value: String,
    pub(super) raw: &'a str,
    pub(super) rest: &'a str,
}

pub(super) fn skip_ws(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim_start();
        if let Some(rest) = trimmed.strip_prefix("--") {
            if let Some(idx) = rest.find('\n') {
                s = &rest[idx + 1..];
                continue;
            }
            return "";
        }
        return trimmed;
    }
}

pub(super) fn take_word(s: &str) -> Option<(String, &str)> {
    let s = skip_ws(s);
    let end = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    Some((s[..end].to_ascii_uppercase(), &s[end..]))
}

pub(super) fn take_ident_segment<'a>(s: &'a str) -> Option<IdentSeg<'a>> {
    let start = skip_ws(s);
    let first = start.chars().next()?;
    match first {
        '"' | '`' => {
            let quote = first;
            let mut value = String::new();
            let mut i = quote.len_utf8();
            while i < start.len() {
                let ch = start[i..].chars().next()?;
                if ch == quote {
                    let next = i + ch.len_utf8();
                    if start[next..].starts_with(quote) {
                        value.push(quote);
                        i = next + quote.len_utf8();
                        continue;
                    }
                    return Some(IdentSeg {
                        value,
                        raw: &start[..next],
                        rest: &start[next..],
                    });
                }
                value.push(ch);
                i += ch.len_utf8();
            }
            None
        }
        '[' => {
            let mut value = String::new();
            let mut i = 1;
            while i < start.len() {
                let ch = start[i..].chars().next()?;
                if ch == ']' {
                    let next = i + 1;
                    if start[next..].starts_with(']') {
                        value.push(']');
                        i = next + 1;
                        continue;
                    }
                    return Some(IdentSeg {
                        value,
                        raw: &start[..next],
                        rest: &start[next..],
                    });
                }
                value.push(ch);
                i += ch.len_utf8();
            }
            None
        }
        _ => {
            let end = start
                .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
                .unwrap_or(start.len());
            if end == 0 {
                return None;
            }
            Some(IdentSeg {
                value: start[..end].to_string(),
                raw: &start[..end],
                rest: &start[end..],
            })
        }
    }
}

/// 限定标识符（支持多段），保留原始文本切片。
pub(super) struct TableRef<'a> {
    pub(super) qualifier: Option<String>,
    pub(super) name: String,
    pub(super) raw: &'a str,
    pub(super) raw_prefix: &'a str,
    pub(super) raw_name: &'a str,
    pub(super) rest: &'a str,
}

pub(super) fn take_table_ref<'a>(s: &'a str) -> Option<TableRef<'a>> {
    let first = take_ident_segment(s)?;
    let start_ptr = first.raw.as_ptr() as usize;
    let mut parts = vec![first.value];
    let mut last_raw = first.raw;
    let mut rest = first.rest;
    loop {
        let trimmed = skip_ws(rest);
        if let Some(after_dot) = trimmed.strip_prefix('.') {
            let seg = take_ident_segment(after_dot)?;
            parts.push(seg.value);
            last_raw = seg.raw;
            rest = seg.rest;
        } else {
            rest = trimmed;
            break;
        }
    }
    let base = skip_ws(s);
    let raw_start = start_ptr - base.as_ptr() as usize;
    let raw_end = last_raw.as_ptr() as usize + last_raw.len() - start_ptr;
    let raw = &base[raw_start..raw_start + raw_end];
    let prefix_len = last_raw.as_ptr() as usize - start_ptr;
    let name = parts.last()?.to_ascii_lowercase();
    let qualifier = if parts.len() >= 2 {
        Some(parts[parts.len() - 2].to_ascii_lowercase())
    } else {
        None
    };
    Some(TableRef {
        qualifier,
        name,
        raw,
        raw_prefix: &raw[..prefix_len],
        raw_name: last_raw,
        rest,
    })
}

pub(super) fn strip_optional_word<'a>(s: &'a str, expected: &str) -> &'a str {
    match take_word(s) {
        Some((word, rest)) if word == expected => rest,
        _ => s,
    }
}

/// 仅当整段短语完全匹配时才剥离（避免 `IF` 单独被吃掉导致后续解析错位）。
pub(super) fn strip_phrase<'a>(s: &'a str, words: &[&str]) -> &'a str {
    let mut cursor = s;
    for expected in words {
        match take_word(cursor) {
            Some((word, rest)) if word == *expected => cursor = rest,
            _ => return s,
        }
    }
    cursor
}

/// 用输入目标的原始引号风格改写标识符最后一段的值（用于暂存表改名）。
pub(super) fn requote_like(raw_seg: &str, new_name: &str) -> String {
    match raw_seg.chars().next() {
        Some('`') => format!("`{}`", new_name.replace('`', "``")),
        Some('"') => format!("\"{}\"", new_name.replace('"', "\"\"")),
        Some('[') => format!("[{}]", new_name.replace(']', "]]")),
        _ => new_name.to_string(),
    }
}

pub(super) fn offset_in(base: &str, sub: &str) -> usize {
    sub.as_ptr() as usize - base.as_ptr() as usize
}

pub(super) fn ref_span(base: &str, tref: &TableRef<'_>) -> (usize, usize) {
    let start = offset_in(base, tref.raw);
    (start, start + tref.raw.len())
}

fn take_table_ref_parts(s: &str) -> Option<(Vec<String>, &str)> {
    let first = take_ident_segment(s)?;
    let mut parts = vec![first.value];
    let mut rest = first.rest;
    loop {
        let trimmed = skip_ws(rest);
        if let Some(after_dot) = trimmed.strip_prefix('.') {
            let seg = take_ident_segment(after_dot)?;
            parts.push(seg.value);
            rest = seg.rest;
        } else {
            rest = trimmed;
            break;
        }
    }
    Some((parts, rest))
}

/// 解析用户传入的所选表列表（`表名` 或 `schema.表名`，支持 `` ` ``/`"`/`[]` 引号），去重保序。
pub fn parse_selected_tables(tables: &[String]) -> OxiResult<Vec<SelectedTable>> {
    let mut selected: Vec<SelectedTable> = Vec::new();
    let mut any = false;
    for raw in tables {
        let display = raw.trim();
        if display.is_empty() {
            continue;
        }
        any = true;
        let Some((parts, rest)) = take_table_ref_parts(display) else {
            return Err(OxiError::Validation(format!(
                "表名不合法：{display}（请使用 表名 或 schema.表名）"
            )));
        };
        if !rest.trim().is_empty() {
            return Err(OxiError::Validation(format!(
                "表名不合法：{display}（请使用 表名 或 schema.表名）"
            )));
        }
        let original_name = parts.last().cloned().unwrap_or_default();
        let name = original_name.to_ascii_lowercase();
        let qualifier = if parts.len() >= 2 {
            Some(parts[parts.len() - 2].clone())
        } else {
            None
        };
        let q_lower = qualifier.as_deref().map(str::to_ascii_lowercase);
        if !selected.iter().any(|s| {
            s.name == name && s.qualifier.as_deref().map(str::to_ascii_lowercase) == q_lower
        }) {
            selected.push(SelectedTable {
                display: display.to_string(),
                qualifier,
                original_name,
                name,
            });
        }
    }
    if !any || selected.is_empty() {
        return Err(OxiError::Validation("请至少选择一张待恢复的表".into()));
    }
    Ok(selected)
}

/// 生成 MySQL/MariaDB 暂存表恢复计划（与 `parse_selected_tables` 一一对应）。
pub fn plan_mysql_staging_tables(tables: &[String], token: &str) -> OxiResult<Vec<StagingTable>> {
    let selected = parse_selected_tables(tables)?;
    let clean_token: String = token
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if clean_token.len() < 4 {
        return Err(OxiError::Validation(
            "暂存表令牌非法：至少需要 4 位字母数字".into(),
        ));
    }
    let mut out = Vec::with_capacity(selected.len());
    for sel in selected {
        let suffix = format!("{STAGING_SUFFIX_PREFIX}{clean_token}");
        let max_base = 64usize.saturating_sub(suffix.len());
        let base: String = sel.name.chars().take(max_base).collect();
        let staging_name = format!("{base}{suffix}");
        let backup_name = format!("{base}__oxi_old_{clean_token}");
        out.push(StagingTable {
            display: sel.display,
            qualifier: sel.qualifier,
            original_name: sel.original_name,
            staging_name,
            backup_name,
        });
    }
    Ok(out)
}
