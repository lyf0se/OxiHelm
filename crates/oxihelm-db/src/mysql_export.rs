//! MySQL 流式导出单元格转换（自 `mysql.rs` 拆出，保持驱动主文件只缩不增）。

use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::Value as MysqlValue;

use crate::mysql::mysql_val_to_json;
use crate::query_export::ExportCell;

/// MySQL 二进制字符集编号（`binary`/`MYSQL_BINARY_CHARSET`，与 `sql_dump_conn.rs` 单一真值一致）。
pub(crate) const MYSQL_BINARY_CHARSET: u16 = 63;

/// 二进制列判定：仅 GEOMETRY 或字符集为 binary(63) 的 BLOB / STRING / VAR_STRING / VARCHAR 家族。
///
/// MySQL 线协议把 `TINYTEXT`/`TEXT`/`MEDIUMTEXT`/`LONGTEXT` 与 `TINYBLOB`/`BLOB`/... 同样上报为
/// `MYSQL_TYPE_*BLOB`，唯一可靠区分是 `character_set() == 63`；`VARCHAR ... COLLATE utf8mb4_bin`
/// 虽带 `BINARY_FLAG` 但字符集并非 63，仍属文本列。
pub(crate) fn mysql_column_is_binary(col_type: ColumnType, charset: u16) -> bool {
    match col_type {
        ColumnType::MYSQL_TYPE_GEOMETRY => true,
        ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_STRING
        | ColumnType::MYSQL_TYPE_VAR_STRING
        | ColumnType::MYSQL_TYPE_VARCHAR => charset == MYSQL_BINARY_CHARSET,
        _ => false,
    }
}

/// 流式导出通道专用：二进制列保留原始字节（避免文本/占位失真），其余列沿用展示语义。
pub(crate) fn mysql_val_to_export_cell(
    v: MysqlValue,
    col_type: ColumnType,
    col_flags: ColumnFlags,
    charset: u16,
) -> ExportCell {
    if mysql_column_is_binary(col_type, charset) {
        return match v {
            MysqlValue::Bytes(bytes) => ExportCell::Bytes(bytes),
            other => ExportCell::Json(mysql_val_to_json(other, col_type, col_flags)),
        };
    }
    ExportCell::Json(mysql_val_to_json(v, col_type, col_flags))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn text_columns_are_not_treated_as_binary_even_when_reported_as_blob_or_bin_collation() {
        let utf8mb4_general = 45;
        let utf8mb4_bin_flag = ColumnFlags::BINARY_FLAG;
        // TEXT / LONGTEXT 在协议层上报为 *_BLOB，但字符集为 utf8mb4 时必须按文本处理
        for col_type in [
            ColumnType::MYSQL_TYPE_TINY_BLOB,
            ColumnType::MYSQL_TYPE_BLOB,
            ColumnType::MYSQL_TYPE_MEDIUM_BLOB,
            ColumnType::MYSQL_TYPE_LONG_BLOB,
        ] {
            assert!(!mysql_column_is_binary(col_type, utf8mb4_general));
            assert_eq!(
                mysql_val_to_export_cell(
                    MysqlValue::Bytes(b"hello text".to_vec()),
                    col_type,
                    ColumnFlags::empty(),
                    utf8mb4_general
                ),
                ExportCell::Json(json!("hello text")),
                "{col_type:?}"
            );
            // 相同协议类型但字符集为 binary(63)（真 BLOB/TEXT BINARY）才保留字节
            assert!(mysql_column_is_binary(col_type, MYSQL_BINARY_CHARSET));
            assert_eq!(
                mysql_val_to_export_cell(
                    MysqlValue::Bytes(vec![0x00, 0xff, 0x10]),
                    col_type,
                    ColumnFlags::empty(),
                    MYSQL_BINARY_CHARSET
                ),
                ExportCell::Bytes(vec![0x00, 0xff, 0x10])
            );
        }
        // VARCHAR ... COLLATE utf8mb4_bin 带 BINARY_FLAG，但字符集不是 63 → 仍是文本
        assert!(!mysql_column_is_binary(
            ColumnType::MYSQL_TYPE_VAR_STRING,
            utf8mb4_general
        ));
        assert_eq!(
            mysql_val_to_export_cell(
                MysqlValue::Bytes(b"MixedCase".to_vec()),
                ColumnType::MYSQL_TYPE_VAR_STRING,
                utf8mb4_bin_flag,
                utf8mb4_general
            ),
            ExportCell::Json(json!("MixedCase"))
        );
        // VARBINARY / BINARY 字符集为 63 → 保留字节
        for col_type in [
            ColumnType::MYSQL_TYPE_VAR_STRING,
            ColumnType::MYSQL_TYPE_STRING,
            ColumnType::MYSQL_TYPE_VARCHAR,
        ] {
            assert!(mysql_column_is_binary(col_type, MYSQL_BINARY_CHARSET));
            assert_eq!(
                mysql_val_to_export_cell(
                    MysqlValue::Bytes(vec![0xde, 0xad]),
                    col_type,
                    utf8mb4_bin_flag,
                    MYSQL_BINARY_CHARSET
                ),
                ExportCell::Bytes(vec![0xde, 0xad])
            );
        }
        // GEOMETRY 恒为二进制；NULL 保持 Json(Null)
        assert!(mysql_column_is_binary(
            ColumnType::MYSQL_TYPE_GEOMETRY,
            utf8mb4_general
        ));
        assert_eq!(
            mysql_val_to_export_cell(
                MysqlValue::NULL,
                ColumnType::MYSQL_TYPE_BLOB,
                ColumnFlags::empty(),
                MYSQL_BINARY_CHARSET
            ),
            ExportCell::Json(json!(null))
        );
    }
}
