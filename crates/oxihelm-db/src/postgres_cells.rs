//! PostgreSQL 单元格类型无损解码（`tokio-postgres` 行 → `serde_json::Value`）。
//!
//! 从 `postgres.rs` 拆分：覆盖 BOOL / 整数安全范围 / 浮点 / JSON / UUID / 时间 / NUMERIC /
//! BYTEA / TIMETZ / INTERVAL / INET / 数组等类型；无法识别类型回落为原始字节展示占位。

use std::error::Error;

use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use serde_json::Value as JsonValue;
use tokio_postgres::types::{FromSql, Kind, Type};
use tokio_postgres::Row;
use uuid::Uuid;

use crate::engine_depth::pg_types::decode_pg_numeric;

/// JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1），超出范围的 64 位整数保留字符串避免前端丢精度。
const MAX_JS_SAFE_INT: i64 = 9_007_199_254_740_991;

/// 通用原始二进制/文本列接收器，避免遇到自定义枚举或扩展类型时反序列化报错。
struct PgRawBytes(Vec<u8>);

impl<'a> FromSql<'a> for PgRawBytes {
    fn from_sql(_ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn Error + Sync + Send>> {
        Ok(Self(raw.to_vec()))
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }
}

pub(crate) fn safe_i64_to_json(i: i64) -> JsonValue {
    if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(&i) {
        JsonValue::from(i)
    } else {
        JsonValue::String(i.to_string())
    }
}

/// 依据 PostgreSQL 列 `Type` 将单格数据转换为无精度损失的 JSON 值。
pub(crate) fn pg_cell_to_json(row: &Row, idx: usize, ty: &Type) -> JsonValue {
    match *ty {
        Type::BOOL => match row.try_get::<_, Option<bool>>(idx) {
            Ok(Some(b)) => JsonValue::Bool(b),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT2 => match row.try_get::<_, Option<i16>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT4 => match row.try_get::<_, Option<i32>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::OID => match row.try_get::<_, Option<u32>>(idx) {
            Ok(Some(n)) => JsonValue::from(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::INT8 => match row.try_get::<_, Option<i64>>(idx) {
            Ok(Some(n)) => safe_i64_to_json(n),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::FLOAT4 => match row.try_get::<_, Option<f32>>(idx) {
            Ok(Some(f)) => serde_json::Number::from_f64(f as f64)
                .map(JsonValue::Number)
                .unwrap_or_else(|| JsonValue::String(f.to_string())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::FLOAT8 => match row.try_get::<_, Option<f64>>(idx) {
            Ok(Some(f)) => serde_json::Number::from_f64(f)
                .map(JsonValue::Number)
                .unwrap_or_else(|| JsonValue::String(f.to_string())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::JSON | Type::JSONB => match row.try_get::<_, Option<JsonValue>>(idx) {
            Ok(Some(v)) => v,
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::UUID => match row.try_get::<_, Option<Uuid>>(idx) {
            Ok(Some(u)) => JsonValue::String(u.to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIMESTAMP => match row.try_get::<_, Option<NaiveDateTime>>(idx) {
            Ok(Some(dt)) => JsonValue::String(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIMESTAMPTZ => match row.try_get::<_, Option<DateTime<Utc>>>(idx) {
            Ok(Some(dt)) => JsonValue::String(dt.to_rfc3339()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::DATE => match row.try_get::<_, Option<NaiveDate>>(idx) {
            Ok(Some(d)) => JsonValue::String(d.format("%Y-%m-%d").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TIME => match row.try_get::<_, Option<NaiveTime>>(idx) {
            Ok(Some(t)) => JsonValue::String(t.format("%H:%M:%S%.f").to_string()),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::NUMERIC => match row.try_get::<_, Option<PgRawBytes>>(idx) {
            Ok(Some(raw)) => JsonValue::String(decode_pg_numeric(&raw.0)),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::BYTEA => match row.try_get::<_, Option<Vec<u8>>>(idx) {
            Ok(Some(bytes)) => JsonValue::String(format!("<BINARY {} bytes>", bytes.len())),
            Ok(None) => JsonValue::Null,
            Err(_) => fallback_raw(row, idx),
        },
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME => {
            match row.try_get::<_, Option<String>>(idx) {
                Ok(Some(s)) => JsonValue::String(s),
                Ok(None) => JsonValue::Null,
                Err(_) => fallback_raw(row, idx),
            }
        }
        Type::TIMETZ => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_timetz(raw).map(JsonValue::String)
        }),
        Type::INTERVAL => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_interval(raw).map(JsonValue::String)
        }),
        Type::INET => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_inet(raw, false).map(JsonValue::String)
        }),
        Type::CIDR => decode_raw_cell(row, idx, |raw| {
            crate::engine_depth::pg_types::decode_inet(raw, true).map(JsonValue::String)
        }),
        _ => {
            // 数组（含多维 / NULL 元素）按元素类型 OID 统一解码；失败回落到原始字节
            if let Kind::Array(elem) = ty.kind() {
                return decode_raw_cell(row, idx, |raw| {
                    crate::engine_depth::pg_types::decode_array(raw, elem.oid())
                });
            }
            fallback_raw(row, idx)
        }
    }
}

fn raw_bytes_to_json(raw: &[u8]) -> JsonValue {
    match String::from_utf8(raw.to_vec()) {
        Ok(s) => JsonValue::String(s),
        Err(e) => JsonValue::String(format!("<BINARY {} bytes>", e.into_bytes().len())),
    }
}

/// 流式导出通道专用：`BYTEA` 列保留原始字节（展示层仍使用 `<BINARY N bytes>` 占位），其余列沿用展示语义。
pub(crate) fn pg_cell_to_export_cell(
    row: &Row,
    idx: usize,
    ty: &Type,
) -> crate::query_export::ExportCell {
    if *ty == Type::BYTEA {
        return match row.try_get::<_, Option<Vec<u8>>>(idx) {
            Ok(Some(bytes)) => crate::query_export::ExportCell::Bytes(bytes),
            Ok(None) => crate::query_export::ExportCell::Json(JsonValue::Null),
            Err(_) => crate::query_export::ExportCell::Json(fallback_raw(row, idx)),
        };
    }
    crate::query_export::ExportCell::Json(pg_cell_to_json(row, idx, ty))
}

fn decode_raw_cell(
    row: &Row,
    idx: usize,
    decode: impl FnOnce(&[u8]) -> Option<JsonValue>,
) -> JsonValue {
    match row.try_get::<_, Option<PgRawBytes>>(idx) {
        Ok(Some(raw)) => decode(&raw.0).unwrap_or_else(|| raw_bytes_to_json(&raw.0)),
        Ok(None) => JsonValue::Null,
        Err(_) => JsonValue::Null,
    }
}

fn fallback_raw(row: &Row, idx: usize) -> JsonValue {
    match row.try_get::<_, Option<PgRawBytes>>(idx) {
        Ok(Some(raw)) => raw_bytes_to_json(&raw.0),
        Ok(None) => JsonValue::Null,
        Err(_) => JsonValue::Null,
    }
}
