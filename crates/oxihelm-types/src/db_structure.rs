//! 数据库表结构元数据（索引 / 外键 / 表结构详情）。
//!
//! 自 `db.rs` 拆出，避免单一类型文件持续膨胀；公开路径仍由 `oxihelm_types::*` 统一重导出。

use serde::{Deserialize, Serialize};

use crate::DbColumnMeta;

/// 数据库表的索引元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbIndexMeta {
    /// 索引名称。
    pub name: String,
    /// 索引包含的有序列名列表。
    pub columns: Vec<String>,
    /// 是否唯一索引。
    pub is_unique: bool,
    /// 是否为主键索引。
    pub is_primary: bool,
    /// 索引类型（如 `BTREE`、`HASH`、`GIN` 等，可选）。
    pub index_type: Option<String>,
    /// 覆盖索引的包含列（`INCLUDE (...)`，PostgreSQL / SQL Server 支持；其余引擎为空）。
    #[serde(default)]
    pub include_columns: Vec<String>,
    /// 部分/过滤索引的 `WHERE` 谓词（PostgreSQL / SQLite / SQL Server 支持，可选）。
    #[serde(default)]
    pub filter: Option<String>,
}

/// 数据库表的外键约束元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbForeignKeyMeta {
    /// 外键约束名称。
    pub name: String,
    /// 本表外键列名列表。
    pub columns: Vec<String>,
    /// 引用的目标表名。
    pub referenced_table: String,
    /// 引用的目标列名列表。
    pub referenced_columns: Vec<String>,
    /// 更新级联规则（如 `CASCADE`、`RESTRICT`、`SET NULL`）。
    pub on_update: Option<String>,
    /// 删除级联规则（如 `CASCADE`、`RESTRICT`、`SET NULL`）。
    pub on_delete: Option<String>,
}
/// 数据库表结构与建表 DDL 详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableStructure {
    /// 所属数据库名（SQLite 固定为 `main`）。
    pub database: String,
    /// 表或视图名称。
    pub table: String,
    /// 字段元数据列表。
    pub columns: Vec<DbColumnMeta>,
    /// 索引元数据列表（按需填充，向后兼容默认空）。
    #[serde(default)]
    pub indexes: Vec<DbIndexMeta>,
    /// 外键约束元数据列表（按需填充，向后兼容默认空）。
    #[serde(default)]
    pub foreign_keys: Vec<DbForeignKeyMeta>,
    /// 建表或建视图 DDL 文本（可选）。
    pub ddl: Option<String>,
}
