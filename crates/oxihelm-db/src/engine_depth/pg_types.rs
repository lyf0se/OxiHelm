//! PostgreSQL 二进制协议扩展类型解码（迭代 C P1-7）。
//!
//! `tokio-postgres` 0.7 对 `TIMETZ`、`INTERVAL`、数组、`INET`/`CIDR` 等类型没有原生映射，
//! 这里全部按 PostgreSQL 二进制协议手写纯函数解码，供 `pg_cell_to_json` 在回落原始字节前调用。

use chrono::{Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use serde_json::{Number, Value as JsonValue};

/// JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1）。
const MAX_JS_SAFE_INT: i64 = 9_007_199_254_740_991;
/// 一毫秒的微秒数。
const MICROS_PER_SEC: i64 = 1_000_000;
/// 一天的微秒数。
const MICROS_PER_DAY: i64 = 86_400 * MICROS_PER_SEC;

fn pg_epoch_date() -> NaiveDate {
    NaiveDate::from_ymd_opt(2000, 1, 1).unwrap_or(NaiveDate::MIN)
}

fn read_i32(raw: &[u8], off: usize) -> Option<i32> {
    let bytes = raw.get(off..off + 4)?;
    Some(i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn read_u32(raw: &[u8], off: usize) -> Option<u32> {
    let bytes = raw.get(off..off + 4)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn read_i64(raw: &[u8], off: usize) -> Option<i64> {
    let bytes = raw.get(off..off + 8)?;
    Some(i64::from_be_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]))
}

fn safe_i64_to_json(n: i64) -> JsonValue {
    if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(&n) {
        JsonValue::from(n)
    } else {
        JsonValue::String(n.to_string())
    }
}

fn float_json_f64(f: f64) -> JsonValue {
    Number::from_f64(f)
        .map(JsonValue::Number)
        .unwrap_or_else(|| JsonValue::String(f.to_string()))
}

fn float_json_f32(f: f32) -> JsonValue {
    Number::from_f64(f as f64)
        .map(JsonValue::Number)
        .unwrap_or_else(|| JsonValue::String(f.to_string()))
}

/// 格式化一天内的微秒数为 `HH:MM:SS[.ffffff]`（允许 PostgreSQL 的 `24:00:00` 边界）。
fn format_time_of_day(micros: i64) -> Option<String> {
    if !(0..=MICROS_PER_DAY).contains(&micros) {
        return None;
    }
    if micros == MICROS_PER_DAY {
        return Some("24:00:00".to_string());
    }
    let secs = (micros / MICROS_PER_SEC) as u32;
    let nanos = ((micros % MICROS_PER_SEC) * 1000) as u32;
    let time = NaiveTime::from_num_seconds_from_midnight_opt(secs, nanos)?;
    Some(time.format("%H:%M:%S%.f").to_string())
}

fn format_date_days(days: i32) -> Option<String> {
    let date = pg_epoch_date().checked_add_signed(Duration::days(i64::from(days)))?;
    Some(date.format("%Y-%m-%d").to_string())
}

fn timestamp_naive(micros: i64) -> Option<NaiveDateTime> {
    let epoch = pg_epoch_date().and_hms_opt(0, 0, 0)?;
    epoch.checked_add_signed(Duration::microseconds(micros))
}

fn format_uuid(raw: &[u8]) -> Option<String> {
    if raw.len() != 16 {
        return None;
    }
    let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

/// 解码 PostgreSQL `TIMETZ` 二进制：`i64` 当日微秒 + `i32` 时区秒（UTC 以西为正）。
pub fn decode_timetz(raw: &[u8]) -> Option<String> {
    if raw.len() != 12 {
        return None;
    }
    let micros = read_i64(raw, 0)?;
    let zone_west = read_i32(raw, 8)?;
    let time = format_time_of_day(micros)?;
    // PostgreSQL 内部以“UTC 以西为正”保存时区偏移，展示时转换为 ISO 风格的东正西负偏移
    let east = -i64::from(zone_west);
    if east.abs() >= 24 * 3600 {
        return None;
    }
    let sign = if east >= 0 { '+' } else { '-' };
    let abs = east.abs();
    let hours = abs / 3600;
    let minutes = (abs % 3600) / 60;
    let seconds = abs % 60;
    let offset = if seconds > 0 {
        format!("{sign}{hours:02}:{minutes:02}:{seconds:02}")
    } else {
        format!("{sign}{hours:02}:{minutes:02}")
    };
    Some(format!("{time}{offset}"))
}

fn format_interval_part(value: i64, unit: &str) -> Option<String> {
    if value == 0 {
        return None;
    }
    let suffix = if value == 1 {
        unit.to_string()
    } else {
        format!("{unit}s")
    };
    Some(format!("{value} {suffix}"))
}

/// 解码 PostgreSQL `INTERVAL` 二进制：`i64` 微秒 + `i32` 天 + `i32` 月（按 PostgreSQL 文本风格输出）。
pub fn decode_interval(raw: &[u8]) -> Option<String> {
    if raw.len() != 16 {
        return None;
    }
    let micros = read_i64(raw, 0)?;
    let days = read_i32(raw, 8)?;
    let months = read_i32(raw, 12)?;

    let mut parts: Vec<String> = Vec::new();
    let years = months / 12;
    let mons = months % 12;
    if let Some(part) = format_interval_part(i64::from(years), "year") {
        parts.push(part);
    }
    if let Some(part) = format_interval_part(i64::from(mons), "mon") {
        parts.push(part);
    }
    if let Some(part) = format_interval_part(i64::from(days), "day") {
        parts.push(part);
    }
    if micros != 0 {
        let sign = if micros < 0 { "-" } else { "" };
        let abs = micros.unsigned_abs();
        let hours = abs / (3600 * MICROS_PER_SEC as u64);
        let minutes = (abs % (3600 * MICROS_PER_SEC as u64)) / (60 * MICROS_PER_SEC as u64);
        let seconds = (abs % (60 * MICROS_PER_SEC as u64)) / MICROS_PER_SEC as u64;
        let fraction = abs % MICROS_PER_SEC as u64;
        let frac = if fraction > 0 {
            let text = format!("{fraction:06}");
            format!(".{}", text.trim_end_matches('0'))
        } else {
            String::new()
        };
        parts.push(format!("{sign}{hours:02}:{minutes:02}:{seconds:02}{frac}"));
    }
    if parts.is_empty() {
        return Some("00:00:00".to_string());
    }
    Some(parts.join(" "))
}

fn format_ipv6(addr: &[u8]) -> Option<String> {
    if addr.len() != 16 {
        return None;
    }
    let mut groups = [0u16; 8];
    for (i, slot) in groups.iter_mut().enumerate() {
        *slot = u16::from_be_bytes([addr[i * 2], addr[i * 2 + 1]]);
    }
    // RFC 5952：压缩最长（长度 >= 2）的连续零组，等长取最左侧
    let mut best_start: Option<usize> = None;
    let mut best_len = 0usize;
    let mut i = 0usize;
    while i < 8 {
        if groups[i] == 0 {
            let start = i;
            while i < 8 && groups[i] == 0 {
                i += 1;
            }
            let len = i - start;
            if len > best_len {
                best_len = len;
                best_start = Some(start);
            }
        } else {
            i += 1;
        }
    }
    if best_len < 2 {
        best_start = None;
    }
    let mut out = String::new();
    let mut idx = 0usize;
    while idx < 8 {
        if best_start == Some(idx) {
            out.push_str("::");
            idx += best_len;
            continue;
        }
        if !out.is_empty() && !out.ends_with(':') {
            out.push(':');
        }
        out.push_str(&format!("{:x}", groups[idx]));
        idx += 1;
    }
    Some(out)
}

/// 解码 PostgreSQL `INET` / `CIDR` 二进制：family + bits + is_cidr + 地址字节。
pub fn decode_inet(raw: &[u8], is_cidr_type: bool) -> Option<String> {
    if raw.len() < 4 {
        return None;
    }
    let family = raw[0];
    let bits = raw[1];
    let is_cidr = is_cidr_type || raw[2] != 0;
    let nb = raw[3] as usize;
    if raw.len() != 4 + nb {
        return None;
    }
    let addr = &raw[4..];
    let (ip, max_bits) = match family {
        2 => {
            if nb != 4 || bits > 32 {
                return None;
            }
            (
                format!("{}.{}.{}.{}", addr[0], addr[1], addr[2], addr[3]),
                32u8,
            )
        }
        3 => {
            if nb != 16 || bits > 128 {
                return None;
            }
            (format_ipv6(addr)?, 128u8)
        }
        _ => return None,
    };
    if is_cidr || bits != max_bits {
        Some(format!("{ip}/{bits}"))
    } else {
        Some(ip)
    }
}

/// 按元素 OID 解码单个 PostgreSQL 二进制值（用于数组元素；未知类型返回 `None` 触发整体回落）。
pub fn decode_scalar(oid: u32, raw: &[u8]) -> Option<JsonValue> {
    match oid {
        16 => {
            if raw.len() != 1 {
                return None;
            }
            Some(JsonValue::Bool(raw[0] != 0))
        }
        17 => Some(JsonValue::String(format!("<BINARY {} bytes>", raw.len()))),
        18 => {
            if raw.len() != 1 {
                return None;
            }
            Some(JsonValue::String((raw[0] as char).to_string()))
        }
        19 | 25 | 1042 | 1043 | 705 => {
            Some(JsonValue::String(String::from_utf8(raw.to_vec()).ok()?))
        }
        20 => {
            if raw.len() != 8 {
                return None;
            }
            Some(safe_i64_to_json(read_i64(raw, 0)?))
        }
        21 => {
            if raw.len() != 2 {
                return None;
            }
            Some(JsonValue::from(i16::from_be_bytes([raw[0], raw[1]])))
        }
        23 => Some(JsonValue::from(read_i32(raw, 0)?)),
        26 => Some(JsonValue::from(read_u32(raw, 0)?)),
        700 => {
            if raw.len() != 4 {
                return None;
            }
            Some(float_json_f32(f32::from_be_bytes([
                raw[0], raw[1], raw[2], raw[3],
            ])))
        }
        701 => {
            if raw.len() != 8 {
                return None;
            }
            let bytes = raw.get(0..8)?;
            Some(float_json_f64(f64::from_be_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ])))
        }
        114 => serde_json::from_slice::<JsonValue>(raw).ok(),
        3802 => {
            // JSONB 二进制首字节为版本号 1，其后为 UTF-8 JSON 文本
            if raw.first() != Some(&1) {
                return None;
            }
            serde_json::from_slice::<JsonValue>(&raw[1..]).ok()
        }
        1082 => Some(JsonValue::String(format_date_days(read_i32(raw, 0)?)?)),
        1083 => Some(JsonValue::String(format_time_of_day(read_i64(raw, 0)?)?)),
        1114 => {
            let naive = timestamp_naive(read_i64(raw, 0)?)?;
            Some(JsonValue::String(
                naive.format("%Y-%m-%d %H:%M:%S%.f").to_string(),
            ))
        }
        1184 => {
            let naive = timestamp_naive(read_i64(raw, 0)?)?;
            Some(JsonValue::String(
                Utc.from_utc_datetime(&naive).to_rfc3339(),
            ))
        }
        1186 => Some(JsonValue::String(decode_interval(raw)?)),
        1266 => Some(JsonValue::String(decode_timetz(raw)?)),
        1700 => Some(JsonValue::String(decode_pg_numeric(raw))),
        2950 => Some(JsonValue::String(format_uuid(raw)?)),
        869 => Some(JsonValue::String(decode_inet(raw, false)?)),
        650 => Some(JsonValue::String(decode_inet(raw, true)?)),
        _ => None,
    }
}

fn build_nested_array(
    elements: &mut std::slice::Iter<'_, Option<JsonValue>>,
    dims: &[usize],
) -> JsonValue {
    let count = dims.first().copied().unwrap_or(0);
    if dims.len() <= 1 {
        let items = (0..count)
            .map(|_| {
                elements
                    .next()
                    .and_then(|item| item.clone())
                    .unwrap_or(JsonValue::Null)
            })
            .collect();
        return JsonValue::Array(items);
    }
    let items = (0..count)
        .map(|_| build_nested_array(elements, &dims[1..]))
        .collect();
    JsonValue::Array(items)
}

/// 解码 PostgreSQL 任意数组二进制格式（多维、可含 NULL），元素按 OID 逐个解码。
pub fn decode_array(raw: &[u8], fallback_elem_oid: u32) -> Option<JsonValue> {
    let ndim = read_i32(raw, 0)?;
    let _has_null = read_i32(raw, 4)?;
    let header_elem_oid = read_u32(raw, 8)?;
    if !(0..=6).contains(&ndim) {
        return None;
    }
    if ndim == 0 {
        return Some(JsonValue::Array(Vec::new()));
    }
    let mut off = 12usize;
    let mut dims = Vec::with_capacity(ndim as usize);
    for _ in 0..ndim {
        let len = read_i32(raw, off)?;
        let _lower_bound = read_i32(raw, off + 4)?;
        if len < 0 {
            return None;
        }
        dims.push(len as usize);
        off += 8;
    }
    let total = dims
        .iter()
        .try_fold(1usize, |acc, &dim| acc.checked_mul(dim))?;
    if total > 1_000_000 {
        return None;
    }
    let elem_oid = if header_elem_oid != 0 {
        header_elem_oid
    } else {
        fallback_elem_oid
    };
    let mut elements: Vec<Option<JsonValue>> = Vec::with_capacity(total);
    for _ in 0..total {
        let len = read_i32(raw, off)?;
        off += 4;
        if len == -1 {
            elements.push(None);
            continue;
        }
        if len < 0 {
            return None;
        }
        let len = len as usize;
        let slice = raw.get(off..off + len)?;
        let decoded = decode_scalar(elem_oid, slice)?;
        elements.push(Some(decoded));
        off += len;
    }
    if off != raw.len() {
        return None;
    }
    let mut iter = elements.iter();
    Some(build_nested_array(&mut iter, &dims))
}

/// 纯 Rust 解码 PostgreSQL 二进制 `NUMERIC` 格式（base-10000 分组），零精度损失保留符号与尾部 0。
pub(crate) fn decode_pg_numeric(raw: &[u8]) -> String {
    if raw.len() < 8 {
        return String::from_utf8(raw.to_vec())
            .unwrap_or_else(|_| format!("<NUMERIC {} bytes>", raw.len()));
    }
    let ndigits = u16::from_be_bytes([raw[0], raw[1]]) as usize;
    let weight = i16::from_be_bytes([raw[2], raw[3]]) as i32;
    let sign = u16::from_be_bytes([raw[4], raw[5]]);
    let dscale = u16::from_be_bytes([raw[6], raw[7]]) as usize;

    match sign {
        0xC000 => return "NaN".to_string(),
        0xD000 => return "Infinity".to_string(),
        0xF000 => return "-Infinity".to_string(),
        _ => {}
    }

    if raw.len() < 8 + ndigits * 2 {
        return format!("<NUMERIC {} bytes>", raw.len());
    }

    let mut digits = Vec::with_capacity(ndigits);
    for i in 0..ndigits {
        let off = 8 + i * 2;
        digits.push(i16::from_be_bytes([raw[off], raw[off + 1]]));
    }

    let mut int_part = String::new();
    let int_groups = if weight >= 0 { weight + 1 } else { 0 };
    if int_groups == 0 || ndigits == 0 {
        int_part.push('0');
    } else {
        for g in 0..int_groups {
            let d = if (g as usize) < digits.len() {
                digits[g as usize].max(0)
            } else {
                0
            };
            if g == 0 {
                int_part.push_str(&d.to_string());
            } else {
                int_part.push_str(&format!("{d:04}"));
            }
        }
    }

    let mut frac_part = String::new();
    if dscale > 0 {
        let mut produced = 0usize;
        let first_frac_group = weight + 1;
        let needed_groups = dscale.div_ceil(4);
        for offset in 0..needed_groups {
            let g = first_frac_group + offset as i32;
            let d = if g >= 0 && (g as usize) < digits.len() {
                digits[g as usize].max(0)
            } else {
                0
            };
            let chunk = format!("{d:04}");
            let take = (dscale - produced).min(4);
            frac_part.push_str(&chunk[..take]);
            produced += take;
        }
    }

    let prefix = if sign == 0x4000 { "-" } else { "" };
    if frac_part.is_empty() {
        format!("{prefix}{int_part}")
    } else {
        format!("{prefix}{int_part}.{frac_part}")
    }
}

#[cfg(test)]
#[path = "../tests/engine_depth_pg_tests.rs"]
mod tests;
