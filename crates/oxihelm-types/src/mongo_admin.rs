//! MongoDB 聚合与索引管理输入类型。

use serde::{Deserialize, Serialize};

/// MongoDB 只读聚合管道输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoAggregateInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub pipeline_json: String,
    pub limit: Option<u64>,
}

/// MongoDB 创建索引输入（走 L1 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCreateIndexInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub keys_json: String,
    pub unique: bool,
    pub index_name: Option<String>,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// MongoDB 删除索引输入（走 L2 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoDropIndexInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub index_name: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}
