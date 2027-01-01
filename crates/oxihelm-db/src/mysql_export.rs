//! MySQL 流式导出单元格转换（自 `mysql.rs` 拆出，保持驱动主文件只缩不增）。

use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::Value as MysqlValue;

use crate::mysql::mysql_val_to_json;
use crate::query_export::ExportCell;

/// 二进制列判定：BLOB 家族、几何类型，以及带 `BINARY_FLAG` 的字符串列（BINARY/VARBINARY 等）。
fn mysql_column_is_binary(col_type: ColumnType, col_flags: ColumnFlags) -> bool {
    matches!(
        col_type,
        ColumnType::MYSQL_TYPE_TINY_BLOB
            | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
            | ColumnType::MYSQL_TYPE_LONG_BLOB
            | ColumnType::MYSQL_TYPE_BLOB
            | ColumnType::MYSQL_TYPE_GEOMETRY
    ) || (matches!(
        col_type,
        ColumnType::MYSQL_TYPE_STRING
            | ColumnType::MYSQL_TYPE_VAR_STRING
            | ColumnType::MYSQL_TYPE_VARCHAR
    ) && col_flags.contains(ColumnFlags::BINARY_FLAG))
}

/// 流式导出通道专用：二进制列保留原始字节（避免文本/占位失真），其余列沿用展示语义。
pub(crate) fn mysql_val_to_export_cell(
    v: MysqlValue,
    col_type: ColumnType,
    col_flags: ColumnFlags,
) -> ExportCell {
    if mysql_column_is_binary(col_type, col_flags) {
        return match v {
            MysqlValue::Bytes(bytes) => ExportCell::Bytes(bytes),
            other => ExportCell::Json(mysql_val_to_json(other, col_type, col_flags)),
        };
    }
    ExportCell::Json(mysql_val_to_json(v, col_type, col_flags))
}
