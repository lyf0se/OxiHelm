//! MongoDB 集合管理、聚合、索引与批量文档 CRUD / BSON 恢复输入类型。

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

/// MongoDB 新建集合输入（走 L1 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCreateCollectionInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 删除集合输入（走 L2 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoDropCollectionInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 重命名集合输入（`drop_target=true` 会先删除同名目标集合，按 L2 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoRenameCollectionInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub new_name: String,
    #[serde(default)]
    pub drop_target: bool,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 批量插入文档输入（JSON 数组，走 L1 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoBulkInsertInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    /// 文档 JSON 数组字符串（支持 Extended JSON 与 24 位 Hex `_id` 自动转 ObjectId）。
    pub documents_json: String,
    #[serde(default)]
    pub ordered: bool,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 批量更新（`update_many`）输入：必须提供非空筛选条件与更新操作符（如 `$set`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoBulkUpdateInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub filter_json: String,
    pub update_json: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 批量删除（`delete_many`）输入：必须提供非空筛选条件（走 L1/L2 风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoBulkDeleteInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub filter_json: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 流式 BSON 恢复输入（`.bson` / `.bson.gz` 连续 BSON 文档流）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoRestoreBsonInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub file_path: String,
    /// 导入前是否先删除目标集合（按 L2 风控确认）。
    #[serde(default)]
    pub drop_before: bool,
    /// 每批 `insert_many` 文档数（默认 500，上限 5000）。
    #[serde(default)]
    pub batch_size: Option<usize>,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// MongoDB 集合管理 / 批量 CRUD / BSON 恢复统一结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoBulkMutationResult {
    pub inserted_count: u64,
    pub matched_count: u64,
    pub modified_count: u64,
    pub deleted_count: u64,
    pub elapsed_ms: u64,
    pub message: String,
}
