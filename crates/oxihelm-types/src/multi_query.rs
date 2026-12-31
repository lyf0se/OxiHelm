//! 原生多结果集与手动事务会话类型。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbResultSetItem {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub affected_rows: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMultiQueryInput {
    pub connection_id: String,
    pub database: Option<String>,
    pub sql: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMultiQueryResult {
    pub results: Vec<DbResultSetItem>,
    pub elapsed_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTxSessionInfo {
    pub tx_id: String,
    pub connection_id: String,
    pub database: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTxExecuteInput {
    pub tx_id: String,
    /// 事务会话所属连接 ID（前端必须透传当前连接；服务端校验与 tx 绑定关系，防止跨连接误执行）。
    pub connection_id: String,
    pub sql: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTxActionResult {
    pub tx_id: String,
    pub action: String,
    pub message: String,
}
