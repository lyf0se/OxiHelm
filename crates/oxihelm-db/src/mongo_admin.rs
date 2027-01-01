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
/// 聚合管道未显式指定上限时的默认 `$limit`，防止无界返回拖垮桌面端。
pub const DEFAULT_AGGREGATE_LIMIT: u64 = 200;
/// 聚合返回条数上限（输入 `limit` 超出时收敛到该值）。
pub const MAX_AGGREGATE_LIMIT: u64 = 1000;
/// 只读聚合禁止的写阶段。
const FORBIDDEN_WRITE_STAGES: [&str; 2] = ["$out", "$merge"];
/// 只读聚合禁止的服务端 JavaScript 操作符（递归匹配任意嵌套层级）。
const FORBIDDEN_JS_OPERATORS: [&str; 5] = [
    "$function",
    "$accumulator",
    "$where",
    "mapReduce",
    "$mapReduce",
];

fn path_label(path: &[String]) -> String {
    path.join(" → ")
}

/// 递归扫描聚合管道 JSON，返回首个命中的禁用键及其路径。
fn find_forbidden_aggregate_key(
    value: &JsonValue,
    path: &mut Vec<String>,
) -> Option<(String, String)> {
    match value {
        JsonValue::Object(map) => {
            for (key, child) in map {
                if FORBIDDEN_WRITE_STAGES.contains(&key.as_str())
                    || FORBIDDEN_JS_OPERATORS.contains(&key.as_str())
                {
                    return Some((key.clone(), path_label(path)));
                }
                path.push(key.clone());
                if let Some(found) = find_forbidden_aggregate_key(child, path) {
                    return Some(found);
                }
                path.pop();
            }
            None
        }
        JsonValue::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                path.push(format!("[{}]", idx));
                if let Some(found) = find_forbidden_aggregate_key(item, path) {
                    return Some(found);
                }
                path.pop();
            }
            None
        }
        _ => None,
    }
}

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

/// 校验聚合管道 JSON：必须为数组，递归拒绝 `$out` / `$merge` 等写阶段与
/// `$function` / `$accumulator` / `$where` 等服务端 JavaScript 操作符（含 `$facet` / `$lookup` 嵌套）。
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
        if !item.is_object() {
            return Err(OxiError::Validation(format!(
                "第 {} 个管道阶段必须是 JSON 对象",
                idx + 1
            )));
        }
        let mut path = vec![format!("第 {} 个阶段", idx + 1)];
        if let Some((key, located)) = find_forbidden_aggregate_key(item, &mut path) {
            if FORBIDDEN_WRITE_STAGES.contains(&key.as_str()) {
                return Err(OxiError::Validation(format!(
                    "只读聚合工作台禁止写阶段 `{key}`（位于 {located}），请改用只读阶段（$match/$group/$sort/$limit 等）"
                )));
            }
            return Err(OxiError::Validation(format!(
                "只读聚合工作台禁止服务端 JavaScript 操作符 `{key}`（位于 {located}）：存在脚本注入与性能风险，请改用 $group/$expr 等声明式阶段"
            )));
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

/// 计算实际生效的聚合上限（默认 200，范围 1–1000）。
pub fn effective_aggregate_limit(limit: Option<u64>) -> u64 {
    limit
        .unwrap_or(DEFAULT_AGGREGATE_LIMIT)
        .clamp(1, MAX_AGGREGATE_LIMIT)
}

/// 管道顶层是否已有 `$limit` 阶段（嵌套在 `$facet` 内的 `$limit` 不约束顶层输出）。
pub fn pipeline_has_top_level_limit(stages: &[Document]) -> bool {
    stages
        .iter()
        .any(|stage| stage.keys().any(|key| key == "$limit"))
}

/// 在缺少顶层 `$limit` 时追加默认 `$limit` 阶段，返回 `(新阶段列表, 生效上限)`。
pub fn prepare_aggregate_stages(
    mut stages: Vec<Document>,
    limit: Option<u64>,
) -> (Vec<Document>, u64) {
    let cap = effective_aggregate_limit(limit);
    if !pipeline_has_top_level_limit(&stages) {
        let mut limit_stage = Document::new();
        limit_stage.insert("$limit", Bson::Int64(cap as i64));
        stages.push(limit_stage);
    }
    (stages, cap)
}

/// 把已校验的索引键文档展开为保序 `(字段名, 方向/类型)` 列表（`1→ASC`、`-1→DESC`、字符串类型原样）。
pub fn index_key_directions(keys: &Document) -> Vec<(String, String)> {
    keys.iter()
        .map(|(field, value)| {
            let direction = match value {
                Bson::Int32(1) | Bson::Int64(1) => "ASC".to_string(),
                Bson::Int32(-1) | Bson::Int64(-1) => "DESC".to_string(),
                Bson::Double(d) if *d == 1.0 => "ASC".to_string(),
                Bson::Double(d) if *d == -1.0 => "DESC".to_string(),
                Bson::String(s) => s.trim().to_string(),
                _ => "ASC".to_string(),
            };
            (field.clone(), direction)
        })
        .collect()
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
    let (stages, cap) =
        prepare_aggregate_stages(validate_aggregate_pipeline(pipeline_json)?, limit);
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

    #[test]
    fn test_aggregate_pipeline_rejects_server_side_js_everywhere() {
        let cases = [
            // 顶层 $function / $accumulator
            r#"[{"$addFields":{"x":{"$function":{"body":"function(){return 1}","args":[],"lang":"js"}}}}]"#,
            r#"[{"$group":{"_id":null,"v":{"$accumulator":{"init":"function(){return 0}","accumulate":"function(a){return a}","accumulateArgs":[],"merge":"function(a){return a}","lang":"js"}}}}]"#,
            // $match 内嵌 $where
            r#"[{"$match":{"$where":"this.age > 18"}}]"#,
            // $facet 嵌套 $function
            r#"[{"$facet":{"a":[{"$addFields":{"x":{"$function":{"body":"function(){return 1}","args":[],"lang":"js"}}}}]}}]"#,
            // $lookup.pipeline 嵌套 $accumulator
            r#"[{"$lookup":{"from":"t","pipeline":[{"$group":{"_id":null,"x":{"$accumulator":{"init":"function(){}"}}}}],"as":"out"}}]"#,
            // mapReduce 服务端 JS 键
            r#"[{"$addFields":{"x":{"mapReduce":"function(){ emit(1,1) }"}}}]"#,
        ];
        for case in cases {
            let err = validate_aggregate_pipeline(case).unwrap_err().to_string();
            assert!(
                err.contains("JavaScript") || err.contains("写阶段"),
                "未拦截服务端 JS 管道: {case} -> {err}"
            );
        }
        let err = validate_aggregate_pipeline(
            r#"[{"$facet":{"a":[{"$addFields":{"x":{"$function":{"body":"f"}}}}]}}]"#,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("$function"), "错误信息应指明操作符: {err}");
        assert!(err.contains("$facet"), "错误信息应指明嵌套路径: {err}");
        let write_err = validate_aggregate_pipeline(r#"[{"$facet":{"a":[{"$out":"evil"}]}}]"#)
            .unwrap_err()
            .to_string();
        assert!(
            write_err.contains("写阶段"),
            "嵌套写阶段也要拦截: {write_err}"
        );
        // 正常只读管道（含嵌套 $facet）不误伤
        assert!(validate_aggregate_pipeline(
            r#"[{"$match":{"a":1}},{"$facet":{"x":[{"$group":{"_id":"$a"}}]}}]"#
        )
        .is_ok());
    }

    #[test]
    fn test_prepare_aggregate_stages_applies_default_limit_only_when_missing() {
        let stages = validate_aggregate_pipeline(r#"[{"$match":{"a":1}}]"#).unwrap();
        let (prepared, cap) = prepare_aggregate_stages(stages, None);
        assert_eq!(cap, DEFAULT_AGGREGATE_LIMIT);
        assert_eq!(prepared.len(), 2);
        assert!(pipeline_has_top_level_limit(&prepared));
        assert_eq!(prepared[1].get_i64("$limit").unwrap(), 200);

        // 显式 limit 覆盖默认值并收敛到上限
        let stages = validate_aggregate_pipeline(r#"[{"$match":{}}]"#).unwrap();
        let (prepared, cap) = prepare_aggregate_stages(stages, Some(5_000));
        assert_eq!(cap, MAX_AGGREGATE_LIMIT);
        assert_eq!(prepared[1].get_i64("$limit").unwrap(), 1000);
        let (_, cap) = prepare_aggregate_stages(
            validate_aggregate_pipeline(r#"[{"$match":{}}]"#).unwrap(),
            Some(0),
        );
        assert_eq!(cap, 1);

        // 已有顶层 $limit 不重复追加
        let stages = validate_aggregate_pipeline(r#"[{"$sort":{"a":1}},{"$limit":7}]"#).unwrap();
        let (prepared, cap) = prepare_aggregate_stages(stages, Some(50));
        assert_eq!(cap, 50);
        assert_eq!(prepared.len(), 2);
        assert_eq!(prepared[1].get_i64("$limit").unwrap(), 7);

        // 仅 $facet 内嵌 $limit 不视为顶层已限制
        let stages = validate_aggregate_pipeline(r#"[{"$facet":{"a":[{"$limit":3}]}}]"#).unwrap();
        let (prepared, _) = prepare_aggregate_stages(stages, None);
        assert_eq!(prepared.len(), 2);
        assert_eq!(prepared[1].get_i64("$limit").unwrap(), 200);

        // 错误路径：未解析的非法管道仍拒绝
        assert!(validate_aggregate_pipeline(r#"[1,2]"#).is_err());
    }

    #[test]
    fn test_index_key_directions_maps_compound_keys_and_types() {
        // 工作区 serde_json 保留输入键顺序：复合索引方向按用户输入顺序输出
        let keys = validate_index_keys(r#"{"email":1,"createdAt":-1,"loc":"2dsphere"}"#).unwrap();
        let dirs = index_key_directions(&keys);
        assert_eq!(
            dirs,
            vec![
                ("email".to_string(), "ASC".to_string()),
                ("createdAt".to_string(), "DESC".to_string()),
                ("loc".to_string(), "2dsphere".to_string()),
            ]
        );
        // 越界/异常 Bson 值不会 panic，回落 ASC
        let mut odd = Document::new();
        odd.insert("x", Bson::Double(1.0));
        odd.insert("y", Bson::Boolean(true));
        assert_eq!(
            index_key_directions(&odd),
            vec![
                ("x".to_string(), "ASC".to_string()),
                ("y".to_string(), "ASC".to_string()),
            ]
        );
    }
}
