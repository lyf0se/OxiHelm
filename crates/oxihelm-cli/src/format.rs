//! CLI 输出格式化与通用参数解析辅助模块。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{ConnectionSummary, HttpHeader, OxiError, OxiResult, RiskLevel};
use serde::Serialize;
use serde_json::Value;

/// 以格式化 JSON 输出到标准输出。
pub fn print_json<T: Serialize>(value: &T) -> Result<(), (i32, String)> {
    let text =
        serde_json::to_string_pretty(value).map_err(|e| (1, format!("JSON 序列化失败: {e}")))?;
    println!("{text}");
    Ok(())
}

/// 将 JSON 单元格值格式化为适合表格展示的单行文本。
pub fn format_json_cell(value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.replace(['\r', '\n', '\t'], " "),
        other => other.to_string(),
    }
}

/// 计算字符在等宽终端中的近似显示宽度（中文等全角字符按 2 列计算）。
fn char_display_width(ch: char) -> usize {
    if ch.is_ascii() {
        1
    } else if matches!(
        ch as u32,
        0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x20000..=0x2FFFD
            | 0x30000..=0x3FFFD
    ) {
        2
    } else {
        1
    }
}

/// 计算字符串近似终端显示宽度。
fn str_display_width(s: &str) -> usize {
    s.chars().map(char_display_width).sum()
}

/// 将字符串右填充空格至指定显示宽度。
fn pad_right(s: &str, target_width: usize) -> String {
    let width = str_display_width(s);
    if width >= target_width {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(target_width - width))
    }
}

/// 打印对齐的纯文本表格（兼容中文全角列宽）。
pub fn print_table(headers: &[&str], rows: &[Vec<String>]) {
    if headers.is_empty() {
        return;
    }
    if rows.is_empty() {
        println!("（无记录）");
        return;
    }

    let mut widths: Vec<usize> = headers.iter().map(|h| str_display_width(h)).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate() {
            if let Some(w) = widths.get_mut(i) {
                *w = (*w).max(str_display_width(cell));
            }
        }
    }

    let header_line = headers
        .iter()
        .enumerate()
        .map(|(i, h)| pad_right(h, widths[i]))
        .collect::<Vec<_>>()
        .join("  ");
    println!("{header_line}");

    let sep_line = widths
        .iter()
        .map(|w| "-".repeat(*w))
        .collect::<Vec<_>>()
        .join("  ");
    println!("{sep_line}");

    for row in rows {
        let line = widths
            .iter()
            .enumerate()
            .map(|(i, w)| {
                let cell = row.get(i).map(String::as_str).unwrap_or("");
                pad_right(cell, *w)
            })
            .collect::<Vec<_>>()
            .join("  ");
        println!("{line}");
    }
}

/// 按连接 ID 或名称解析保险库中的连接（优先精确 ID，其次精确名称，再忽略大小写匹配名称）。
pub fn resolve_connection(core: &OxiHelmCore, id_or_name: &str) -> OxiResult<ConnectionSummary> {
    let target = id_or_name.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("连接 ID 或名称不能为空".to_string()));
    }

    let all = core.list_connections()?;
    if let Some(conn) = all.iter().find(|c| c.id == target) {
        return Ok(conn.clone());
    }

    let exact_names: Vec<&ConnectionSummary> = all.iter().filter(|c| c.name == target).collect();
    if exact_names.len() == 1 {
        return Ok(exact_names[0].clone());
    }
    if exact_names.len() > 1 {
        let hints = exact_names
            .iter()
            .map(|c| format!("{}({})", c.name, &c.id[..c.id.len().min(8)]))
            .collect::<Vec<_>>()
            .join("、");
        return Err(OxiError::Validation(format!(
            "存在多个同名连接 [{hints}]，请改用完整连接 ID 指定"
        )));
    }

    let target_lower = target.to_lowercase();
    let ci_matches: Vec<&ConnectionSummary> = all
        .iter()
        .filter(|c| c.name.to_lowercase() == target_lower)
        .collect();
    match ci_matches.len() {
        1 => Ok(ci_matches[0].clone()),
        0 => Err(OxiError::NotFound(format!("未找到匹配 `{target}` 的连接"))),
        _ => {
            let hints = ci_matches
                .iter()
                .map(|c| format!("{}({})", c.name, &c.id[..c.id.len().min(8)]))
                .collect::<Vec<_>>()
                .join("、");
            Err(OxiError::Validation(format!(
                "匹配到多个连接 [{hints}]，请改用完整连接 ID 指定"
            )))
        }
    }
}

/// 解析 `-H "Key: Value"` 命令行请求头参数。
pub fn parse_header_kv(raw: &str) -> Result<HttpHeader, String> {
    let Some((key, value)) = raw.split_once(':') else {
        return Err(format!("请求头格式无效 `{raw}`，期望格式为 `Key: Value`"));
    };
    let key = key.trim();
    if key.is_empty() {
        return Err("请求头名称不能为空".to_string());
    }
    Ok(HttpHeader {
        key: key.to_string(),
        value: value.trim().to_string(),
        enabled: true,
    })
}

/// 返回风险等级的中文展示名称。
pub fn format_risk_level_cn(level: RiskLevel) -> &'static str {
    match level {
        RiskLevel::L0ReadOnly => "L0 只读安全",
        RiskLevel::L1WriteChange => "L1 常规变更（需 -y 确认）",
        RiskLevel::L2Destructive => "L2 高危红线（需 -y 与 --confirm-phrase 口令）",
    }
}

/// 将字节大小格式化为易读的单位字符串。
pub fn format_bytes(bytes: i64) -> String {
    if bytes < 0 {
        return "—".to_string();
    }
    let b = bytes as f64;
    if b < 1024.0 {
        format!("{bytes} B")
    } else if b < 1024.0 * 1024.0 {
        format!("{:.1} KB", b / 1024.0)
    } else if b < 1024.0 * 1024.0 * 1024.0 {
        format!("{:.1} MB", b / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", b / (1024.0 * 1024.0 * 1024.0))
    }
}
