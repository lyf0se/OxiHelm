//! 数据库表触发器元数据（表设计器「触发器」页签使用）。

use serde::{Deserialize, Serialize};

/// 单张表上的触发器元数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DbTriggerMeta {
    /// 触发器名称。
    pub name: String,
    /// 触发时机：`BEFORE` / `AFTER` / `INSTEAD OF`。
    pub timing: String,
    /// 触发事件：`INSERT` / `UPDATE` / `DELETE` / `TRUNCATE`（多事件以 ` OR ` 连接）。
    pub event: String,
    /// 所属表名。
    pub table: String,
    /// 触发器定义 / 合成 DDL 文本。
    pub definition: String,
}
