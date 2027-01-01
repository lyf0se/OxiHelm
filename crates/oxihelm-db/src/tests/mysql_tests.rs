//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;
use serde_json::json;

#[test]
fn test_mysql_val_to_json_integers_and_safe_bigint() {
    let empty = ColumnFlags::empty();
    let unsigned = ColumnFlags::UNSIGNED_FLAG;

    // 普通有符号/无符号整型 -> 原生 JSON Number
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"42".to_vec()),
            ColumnType::MYSQL_TYPE_LONG,
            empty
        ),
        json!(42)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"-7".to_vec()),
            ColumnType::MYSQL_TYPE_TINY,
            empty
        ),
        json!(-7)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"65535".to_vec()),
            ColumnType::MYSQL_TYPE_SHORT,
            unsigned
        ),
        json!(65535)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"2026".to_vec()),
            ColumnType::MYSQL_TYPE_YEAR,
            empty
        ),
        json!(2026)
    );

    // 安全边界内 64 位整数仍转数字；超出 2^53 - 1 的雪花 ID 保留字符串防 JS 精度丢失
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"9007199254740991".to_vec()),
            ColumnType::MYSQL_TYPE_LONGLONG,
            empty
        ),
        json!(9_007_199_254_740_991_i64)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"1864293847261923456".to_vec()),
            ColumnType::MYSQL_TYPE_LONGLONG,
            empty
        ),
        json!("1864293847261923456")
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"-9007199254740992".to_vec()),
            ColumnType::MYSQL_TYPE_LONGLONG,
            empty
        ),
        json!("-9007199254740992")
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"18446744073709551615".to_vec()),
            ColumnType::MYSQL_TYPE_LONGLONG,
            unsigned
        ),
        json!("18446744073709551615")
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Int(1864293847261923456),
            ColumnType::MYSQL_TYPE_LONGLONG,
            empty
        ),
        json!("1864293847261923456")
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::UInt(u64::MAX),
            ColumnType::MYSQL_TYPE_LONGLONG,
            unsigned
        ),
        json!(u64::MAX.to_string())
    );
}

#[test]
fn test_mysql_val_to_json_float_decimal_json_bit_and_strings() {
    let empty = ColumnFlags::empty();

    // FLOAT / DOUBLE -> 原生 JSON Number
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"98.5".to_vec()),
            ColumnType::MYSQL_TYPE_DOUBLE,
            empty
        ),
        json!(98.5)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"3.25".to_vec()),
            ColumnType::MYSQL_TYPE_FLOAT,
            empty
        ),
        json!(3.25)
    );

    // DECIMAL / NEWDECIMAL -> 保留精确字符串与尾部 0
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"12345.60".to_vec()),
            ColumnType::MYSQL_TYPE_NEWDECIMAL,
            empty
        ),
        json!("12345.60")
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"99.00".to_vec()),
            ColumnType::MYSQL_TYPE_DECIMAL,
            empty
        ),
        json!("99.00")
    );

    // MYSQL_TYPE_JSON -> 原生 JSON 对象
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(br#"{"env":"dev","ok":true}"#.to_vec()),
            ColumnType::MYSQL_TYPE_JSON,
            empty
        ),
        json!({"env": "dev", "ok": true})
    );

    // MYSQL_TYPE_BIT -> 原生 JSON 整数
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(vec![1]),
            ColumnType::MYSQL_TYPE_BIT,
            empty
        ),
        json!(1)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(vec![0]),
            ColumnType::MYSQL_TYPE_BIT,
            empty
        ),
        json!(0)
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(vec![0x01, 0x02]),
            ColumnType::MYSQL_TYPE_BIT,
            empty
        ),
        json!(258)
    );

    // VARCHAR 中的纯数字绝不误转
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(b"42".to_vec()),
            ColumnType::MYSQL_TYPE_VAR_STRING,
            empty
        ),
        json!("42")
    );

    // NULL 与非法 UTF-8 二进制
    assert_eq!(
        mysql_val_to_json(MysqlValue::NULL, ColumnType::MYSQL_TYPE_NULL, empty),
        JsonValue::Null
    );
    assert_eq!(
        mysql_val_to_json(
            MysqlValue::Bytes(vec![0xff, 0xfe, 0x01]),
            ColumnType::MYSQL_TYPE_BLOB,
            empty
        ),
        json!("<BINARY 3 bytes>")
    );
}
