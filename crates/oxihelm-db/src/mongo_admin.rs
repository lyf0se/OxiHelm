//! MongoDB 聚合管道与索引管理扩展。

use mongodb::bson::{Bson, Document};
use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use super::mongodb_driver::build_mongo_uri;
use mongodb::options::{ClientOptions, Tls, TlsOptions};
use mongodb::Client;
use oxihelm_types::DbSslMode;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

async fn open_client(conn_info: &ConnectionSummary, password: Option<&str>) -> OxiResult<Client> {
    let uri = build_mongo_uri(conn_info, password)?;
    let mut opts = ClientOptions::parse(&uri)
        .await
        .map_err(|e| OxiError::Execution(format!("解析 MongoDB URI 失败: {e}")))?;
    opts.connect_timeout = Some(CONNECT_TIMEOUT);
    opts.server_selection_timeout = Some(CONNECT_TIMEOUT);
    if matches!(
        conn_info.ssl_mode,
        Some(DbSslMode::Required | DbSslMode::VerifyCa)
    ) {
        let mut tls = TlsOptions::builder().build();
        if matches!(conn_info.ssl_mode, Some(DbSslMode::Required)) {
            tls.allow_invalid_certificates = Some(true);
        }
        opts.tls = Some(Tls::Enabled(tls));
    }
    Client::with_options(opts)
        .map_err(|e| OxiError::Execution(format!("初始化 MongoDB 客户端失败: {e}")))
}
use futures_util::TryStreamExt;

/// 校验聚合管道 JSON（必须为数组且拒绝 `$out` / `$merge` 等写阶段）。
pub fn validate_aggregate_pipeline(pipeline_json: &str) -> OxiResult<Vec<Document>> {
    let value: JsonValue = serde_json::from_str(pipeline_json.trim())
        .map_err(|e| OxiError::Validation(format!("聚合管道必须是合法 JSON 数组: {e}")))?;
    let arr = value.as_array().ok_or_else(|| {
        OxiError::Validation("聚合管道必须是 JSON 数组（如 `[{\"$match\": ...}]`）".into())
    })?;
    if arr.len() > 50 {
        return Err(OxiError::Validation("聚合管道最多支持 50 个阶段".into()));
    }
    let mut stages = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let obj = item.as_object().ok_or_else(|| {
            OxiError::Validation(format!("第 {} 个管道阶段必须是 JSON 对象", idx + 1))
        })?;
        for key in obj.keys() {
            if matches!(key.as_str(), "$out" | "$merge") {
                return Err(OxiError::Validation(format!(
                    "只读聚合工作台禁止写阶段 `{key}`，请改用只读阶段（$match/$group/$sort/$limit 等）"
                )));
            }
        }
        let bson_val = mongodb::bson::to_bson(item)
            .map_err(|e| OxiError::Validation(format!("管道阶段转换 BSON 失败: {e}")))?;
        let doc = bson_val.as_document().cloned().ok_or_else(|| {
            OxiError::Validation(format!("第 {} 个管道阶段不是合法文档", idx + 1))
        })?;
        stages.push(doc);
    }
    Ok(stages)
}

/// 校验索引键 JSON（值仅允许 ±1 或合法特殊索引类型）。
pub fn validate_index_keys(keys_json: &str) -> OxiResult<Document> {
    let value: JsonValue = serde_json::from_str(keys_json.trim())
        .map_err(|e| OxiError::Validation(format!("索引键 JSON 解析失败: {e}")))?;
    let obj = value.as_object().filter(|m| !m.is_empty()).ok_or_else(|| {
        OxiError::Validation("索引键必须是非空 JSON 对象（如 `{\"email\": 1}`）".into())
    })?;
    for (k, v) in obj {
        if k.trim().is_empty() || k.starts_with('$') {
            return Err(OxiError::Validation(format!("非法索引字段名 `{k}`")));
        }
        let ok = match v {
            JsonValue::Number(n) => n.as_i64() == Some(1) || n.as_i64() == Some(-1),
            JsonValue::String(s) => {
                matches!(s.as_str(), "text" | "2d" | "2dsphere" | "hashed")
            }
            _ => false,
        };
        if !ok {
            return Err(OxiError::Validation(format!(
                "字段 `{k}` 的索引类型无效：仅支持 1 / -1 / text / 2d / 2dsphere / hashed"
            )));
        }
    }
    mongodb::bson::to_bson(&value)
        .map_err(|e| OxiError::Validation(format!("索引键转换 BSON 失败: {e}")))?
        .as_document()
        .cloned()
        .ok_or_else(|| OxiError::Validation("索引键不是合法文档".into()))
}

/// 校验索引名（禁止删除 `_id_` 与特殊字符）。
fn validate_index_name(name: &str) -> OxiResult<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "_id_"
        || trimmed
            .chars()
            .any(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '.' && c != '-')
    {
        return Err(OxiError::Validation(
            "非法索引名称（不能为空、不能删除 `_id_` 主键索引，且仅允许字母数字/._-）".into(),
        ));
    }
    Ok(trimmed)
}

fn bson_value_to_json(v: &Bson) -> JsonValue {
    serde_json::to_value(v).unwrap_or(JsonValue::Null)
}

/// 执行只读聚合管道（上限 1000 条）。
pub async fn mongo_aggregate(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    pipeline_json: &str,
    limit: Option<u64>,
) -> OxiResult<JsonValue> {
    let stages = validate_aggregate_pipeline(pipeline_json)?;
    let cap = limit.unwrap_or(200).clamp(1, 1000);
    let client = open_client(conn_info, password).await?;
    let coll = client
        .database(database.trim())
        .collection::<Document>(collection.trim());
    let mut cursor = coll
        .aggregate(stages)
        .await
        .map_err(|e| OxiError::Execution(format!("MongoDB 聚合执行失败: {e}")))?;
    let mut out = Vec::new();
    while let Some(doc) = cursor
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取聚合结果失败: {e}")))?
    {
        if out.len() as u64 >= cap {
            break;
        }
        out.push(bson_value_to_json(&Bson::Document(doc)));
    }
    let total = out.len();
    Ok(serde_json::json!({ "documents": out, "count": total, "limit": cap }))
}

/// 列出集合索引（只读）。
pub async fn mongo_list_indexes(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
) -> OxiResult<JsonValue> {
    let client = open_client(conn_info, password).await?;
    let coll = client
        .database(database.trim())
        .collection::<Document>(collection.trim());
    let mut cursor = coll
        .list_indexes()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MongoDB 索引失败: {e}")))?;
    let mut out = Vec::new();
    while let Some(model) = cursor
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MongoDB 索引流失败: {e}")))?
    {
        out.push(serde_json::json!({
            "name": model.options.as_ref().and_then(|o| o.name.clone()).unwrap_or_default(),
            "keys": bson_value_to_json(&Bson::Document(model.keys)),
            "unique": model.options.as_ref().and_then(|o| o.unique).unwrap_or(false),
        }));
    }
    Ok(serde_json::json!(out))
}

/// 新增集合索引（调用方须先完成 L1/L2 风控确认）。
pub async fn mongo_create_index(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    keys_json: &str,
    unique: bool,
    index_name: Option<&str>,
) -> OxiResult<JsonValue> {
    let keys = validate_index_keys(keys_json)?;
    let mut options = mongodb::options::IndexOptions::builder()
        .unique(unique)
        .build();
    if let Some(name) = index_name.map(str::trim).filter(|s| !s.is_empty()) {
        options.name = Some(validate_index_name(name)?.to_string());
    }
    let model = mongodb::IndexModel::builder()
        .keys(keys)
        .options(options)
        .build();
    let client = open_client(conn_info, password).await?;
    let coll = client
        .database(database.trim())
        .collection::<Document>(collection.trim());
    let res = coll
        .create_indexes([model])
        .await
        .map_err(|e| OxiError::Execution(format!("创建 MongoDB 索引失败: {e}")))?;
    Ok(serde_json::json!({ "indexesCreated": res.index_names }))
}

/// 删除集合索引（调用方须先完成 L2 风控确认）。
pub async fn mongo_drop_index(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    index_name: &str,
) -> OxiResult<JsonValue> {
    let name = validate_index_name(index_name)?;
    let client = open_client(conn_info, password).await?;
    let coll = client
        .database(database.trim())
        .collection::<Document>(collection.trim());
    coll.drop_index(name)
        .await
        .map_err(|e| OxiError::Execution(format!("删除 MongoDB 索引失败: {e}")))?;
    Ok(serde_json::json!({ "dropped": name }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_aggregate_pipeline_rejects_write_stages_and_non_array() {
        assert!(validate_aggregate_pipeline(r#"[{"$match":{"a":1}},{"$limit":5}]"#).is_ok());
        assert!(validate_aggregate_pipeline(r#"{"$match":{}}"#).is_err());
        assert!(validate_aggregate_pipeline(r#"[{"$out":"evil"}]"#).is_err());
        assert!(validate_aggregate_pipeline(r#"[{"$merge":{"into":"evil"}}]"#).is_err());
        assert!(validate_aggregate_pipeline("not-json").is_err());
    }

    #[test]
    fn test_validate_index_keys_and_name() {
        assert!(validate_index_keys(r#"{"email":1}"#).is_ok());
        assert!(validate_index_keys(r#"{"loc":"2dsphere"}"#).is_ok());
        assert!(validate_index_keys("{}").is_err());
        assert!(validate_index_keys(r#"{"a":2}"#).is_err());
        assert!(validate_index_keys(r#"{"$bad":1}"#).is_err());
        assert!(validate_index_name("_id_").is_err());
        assert!(validate_index_name("bad;DROP").is_err());
        assert!(validate_index_name("email_1").is_ok());
    }
}
