//! Parquet 单元格精确格式化（迭代 C P1-5）：`DECIMAL` 按未缩放整数与 scale 精确输出十进制字符串，
//! 绝不经过 `f64` 丢失大数精度；其余物理类型统一映射到 SQLite 值。

use parquet::data_type::Decimal;
use parquet::record::Field as ParquetField;
use rusqlite::types::Value as SqliteValue;

/// 将 Parquet `DECIMAL`（二补码大端未缩放字节 + scale）精确格式化为十进制字符串。
pub(crate) fn format_parquet_decimal(decimal: &Decimal) -> String {
    let scale = decimal.scale().max(0) as usize;
    let raw = decimal.data();
    if raw.is_empty() {
        return render_decimal("0", false, scale);
    }
    let negative = raw[0] & 0x80 != 0;
    let payload: Vec<u8> = if negative {
        // 二补码取绝对值：按位取反后加一
        let mut inverted: Vec<u8> = raw.iter().map(|b| !b).collect();
        let mut carry = 1u16;
        for byte in inverted.iter_mut().rev() {
            let sum = u16::from(*byte) + carry;
            *byte = sum as u8;
            carry = sum >> 8;
        }
        inverted
    } else {
        raw.to_vec()
    };
    let first_nonzero = payload
        .iter()
        .position(|&b| b != 0)
        .unwrap_or(payload.len());
    let mut magnitude = payload[first_nonzero..].to_vec();
    let mut digits_reversed: Vec<u8> = Vec::new();
    // 大端字节数组反复除以 10 取余，得到任意精度的十进制数字
    while !magnitude.is_empty() {
        let mut remainder = 0u32;
        for byte in magnitude.iter_mut() {
            let current = (remainder << 8) | u32::from(*byte);
            *byte = (current / 10) as u8;
            remainder = current % 10;
        }
        digits_reversed.push(b'0' + remainder as u8);
        let zeros = magnitude
            .iter()
            .position(|&b| b != 0)
            .unwrap_or(magnitude.len());
        magnitude.drain(..zeros);
    }
    if digits_reversed.is_empty() {
        digits_reversed.push(b'0');
    }
    let digits: String = digits_reversed.into_iter().rev().map(char::from).collect();
    render_decimal(&digits, negative, scale)
}

fn render_decimal(digits: &str, negative: bool, scale: usize) -> String {
    let mut number = digits.to_string();
    if scale > 0 {
        if number.len() <= scale {
            let pad = scale - number.len() + 1;
            number = format!("{}{}", "0".repeat(pad), number);
        }
        let point = number.len() - scale;
        number.insert(point, '.');
    }
    let all_zero = number.chars().all(|c| c == '0' || c == '.');
    if negative && !all_zero {
        format!("-{number}")
    } else {
        number
    }
}

/// 将 Parquet 列 schema 映射为 SQLite 内存表的声明类型。
///
/// Parquet `DECIMAL` 逻辑类型（物理 INT32 / INT64 / FLBA / BYTE_ARRAY）统一声明为 `TEXT`：
/// 若声明成 `INTEGER`/`REAL`/`NUMERIC` 等带数值亲和力的类型，SQLite 会把精确十进制文本在绑定时
/// 强制转换为浮点/整数（如 `90071992547409.93` 变成 `90071992547409.938`），造成静默精度损坏。
pub(crate) fn parquet_column_sqlite_type(field: &parquet::schema::types::Type) -> &'static str {
    if !field.is_primitive() {
        return "TEXT";
    }
    let basic = field.get_basic_info();
    let is_decimal = matches!(
        basic.logical_type_ref(),
        Some(parquet::basic::LogicalType::Decimal(_))
    ) || basic.converted_type() == parquet::basic::ConvertedType::DECIMAL;
    if is_decimal {
        return "TEXT";
    }
    match field.get_physical_type() {
        parquet::basic::Type::BOOLEAN
        | parquet::basic::Type::INT32
        | parquet::basic::Type::INT64 => "INTEGER",
        parquet::basic::Type::FLOAT | parquet::basic::Type::DOUBLE => "REAL",
        _ => "TEXT",
    }
}

/// 将 Parquet 行记录字段映射为 SQLite 内存表值（Decimal 走精确字符串路径）。
pub(crate) fn parquet_field_to_sqlite(field: &ParquetField) -> SqliteValue {
    match field {
        ParquetField::Null => SqliteValue::Null,
        ParquetField::Bool(b) => SqliteValue::Integer(if *b { 1 } else { 0 }),
        ParquetField::Byte(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Short(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Int(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Long(v) => SqliteValue::Integer(*v),
        ParquetField::UByte(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::UShort(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::UInt(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::ULong(v) => match i64::try_from(*v) {
            Ok(i) => SqliteValue::Integer(i),
            Err(_) => SqliteValue::Text(v.to_string()),
        },
        ParquetField::Float(v) => SqliteValue::Real(f64::from(*v)),
        ParquetField::Double(v) => SqliteValue::Real(*v),
        ParquetField::Str(s) => SqliteValue::Text(s.clone()),
        ParquetField::Bytes(b) => match std::str::from_utf8(b.data()) {
            Ok(s) => SqliteValue::Text(s.to_string()),
            Err(_) => SqliteValue::Blob(b.data().to_vec()),
        },
        ParquetField::Decimal(d) => SqliteValue::Text(format_parquet_decimal(d)),
        ParquetField::Date(days) => {
            let base = chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()
                + chrono::Duration::days(i64::from(*days));
            SqliteValue::Text(base.format("%Y-%m-%d").to_string())
        }
        ParquetField::TimestampMillis(ms) => {
            if let Some(dt) = chrono::DateTime::from_timestamp_millis(*ms) {
                SqliteValue::Text(dt.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
            } else {
                SqliteValue::Integer(*ms)
            }
        }
        ParquetField::TimestampMicros(us) => {
            if let Some(dt) = chrono::DateTime::from_timestamp_micros(*us) {
                SqliteValue::Text(dt.format("%Y-%m-%d %H:%M:%S%.6f").to_string())
            } else {
                SqliteValue::Integer(*us)
            }
        }
        other => SqliteValue::Text(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parquet::data_type::ByteArray;

    #[test]
    fn formats_decimal_exact_without_float_rounding() {
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i64(12345, 10, 2)),
            "123.45"
        );
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i64(-12345, 10, 2)),
            "-123.45"
        );
        assert_eq!(format_parquet_decimal(&Decimal::from_i64(5, 5, 3)), "0.005");
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i64(-5, 5, 3)),
            "-0.005"
        );
        assert_eq!(format_parquet_decimal(&Decimal::from_i64(0, 5, 0)), "0");
        assert_eq!(format_parquet_decimal(&Decimal::from_i64(0, 5, 2)), "0.00");
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i32(1200, 10, 0)),
            "1200"
        );
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i64(i64::MIN, 20, 0)),
            "-9223372036854775808"
        );
        assert_eq!(
            format_parquet_decimal(&Decimal::from_i64(i64::MAX, 20, 0)),
            "9223372036854775807"
        );
    }

    #[test]
    fn formats_decimal_larger_than_i64_precisely() {
        // 2^64 = 18446744073709551616（超出 i64/u64 精度安全区，经 f64 会失真）
        let bytes = [0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        let value = Decimal::from_bytes(ByteArray::from(bytes.to_vec()), 30, 2);
        assert_eq!(format_parquet_decimal(&value), "184467440737095516.16");

        // 负的大数：-2^64 = 0xFF 00 00 00 00 00 00 00 00（9 字节二补码）
        let neg_bytes = [0xFF, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        let neg = Decimal::from_bytes(ByteArray::from(neg_bytes.to_vec()), 30, 0);
        assert_eq!(format_parquet_decimal(&neg), "-18446744073709551616");

        // 超出 u64 的 26 位十进制大数：99999999999999999999999999 = 0x52B7D2DCC80CD2E3FFFFFF
        let big = vec![
            0x52, 0xb7, 0xd2, 0xdc, 0xc8, 0x0c, 0xd2, 0xe3, 0xff, 0xff, 0xff,
        ];
        assert_eq!(
            format_parquet_decimal(&Decimal::from_bytes(ByteArray::from(big), 30, 0)),
            "99999999999999999999999999"
        );
    }

    #[test]
    fn field_decimal_maps_to_exact_text_sqlite_value() {
        let field = ParquetField::Decimal(Decimal::from_i64(9007199254740993, 20, 2));
        assert_eq!(
            parquet_field_to_sqlite(&field),
            SqliteValue::Text("90071992547409.93".into())
        );
    }
}
