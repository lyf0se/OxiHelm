//! MongoDB 异步原生驱动（基于官方纯 Rust `mongodb` 3.x + `rustls`）。
//!
//! 特性：
//! - 零 OpenSSL / CMake 依赖，自动支持 `DbSslMode` 与 SSH 隧道转发；
//! - 支持数据库/集合对象树（含估算文档数）、采样推断字段结构 + 真实索引列表；
//! - 支持 Filter / Sort / Projection JSON 分页查询，智能兼容 Extended JSON (`{"$oid": "..."}`) 与 24 位 Hex `ObjectId`；
//! - 完整支持文档新增、编辑替换/`$set` 更新、删除，配合上层风控引擎实现 L1/L2 安全闭环。

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use futures_util::TryStreamExt;
use mongodb::bson::{doc, oid::ObjectId, Bson, Document};
use mongodb::options::{ClientOptions, Tls, TlsOptions};
use mongodb::Client;
use oxihelm_types::{
    ConnectionSummary, DbColumnMeta, DbDatabaseNode, DbIndexMeta, DbSchemaTree, DbSslMode,
    DbTableNode, DbTableStructure, DbTestResult, MongoDeleteDocInput, MongoInsertDocInput,
    MongoMutationResult, MongoQueryInput, MongoQueryResult, MongoUpdateDocInput, OxiError,
    OxiResult,
};
use serde_json::Value as JsonValue;

/// 默认建连与选主超时时间。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 对象树自动展开集合的非系统库上限。
const MAX_SCHEMA_DBS: usize = 8;
/// 默认分页大小与上限。
const DEFAULT_PAGE_SIZE: u64 = 25;
const MAX_PAGE_SIZE: u64 = 200;

/// 构造 MongoDB 连接 URI（安全编码用户名/密码并兼容自定义 `mongodb://` / `mongodb+srv://`）。
pub fn build_mongo_uri(conn_info: &ConnectionSummary, password: Option<&str>) -> OxiResult<String> {
    let host = conn_info.host.trim();
    if host.is_empty() {
        return Err(OxiError::Validation("MongoDB 主机地址不能为空".to_string()));
    }
    if host.starts_with("mongodb://") || host.starts_with("mongodb+srv://") {
        return Ok(host.to_string());
    }

    let port = if conn_info.port == 0 {
        27017
    } else {
        conn_info.port
    };
    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let db = conn_info
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let auth_part = match user {
        Some(u) => {
            let enc_u: String = url::form_urlencoded::byte_serialize(u.as_bytes()).collect();
            let enc_p: String =
                url::form_urlencoded::byte_serialize(password.unwrap_or("").as_bytes()).collect();
            format!("{enc_u}:{enc_p}@")
        }
        None => String::new(),
    };

    let db_path = db.unwrap_or("");
    let query = if user.is_some() && db.is_none() {
        "?authSource=admin"
    } else {
        ""
    };

    Ok(format!(
        "mongodb://{auth_part}{host}:{port}/{db_path}{query}"
    ))
}

pub(crate) async fn open_fresh(c: &ConnectionSummary, p: Option<&str>) -> OxiResult<Client> {
    let uri = build_mongo_uri(c, p)?;
    let mut opts = ClientOptions::parse(&uri)
        .await
        .map_err(|e| OxiError::Execution(format!("解析 MongoDB 连接配置失败: {e}")))?;
    opts.connect_timeout = Some(CONNECT_TIMEOUT);
    opts.server_selection_timeout = Some(CONNECT_TIMEOUT);
    opts.app_name = Some("OxiHelm".to_string());

    // 若经本地回环或单节点直连，强制 direct_connection 可避免容器副本集内网主机名不可达
    let is_loopback =
        c.host.trim() == "127.0.0.1" || c.host.trim().eq_ignore_ascii_case("localhost");
    if is_loopback && opts.direct_connection.is_none() && !uri.starts_with("mongodb+srv://") {
        opts.direct_connection = Some(true);
    }

    match c.ssl_mode.unwrap_or(DbSslMode::Disabled) {
        DbSslMode::Disabled => {
            if !uri.starts_with("mongodb+srv://") {
                opts.tls = Some(Tls::Disabled);
            }
        }
        DbSslMode::Preferred => {}
        DbSslMode::Required => {
            opts.tls = Some(Tls::Enabled(
                TlsOptions::builder()
                    .allow_invalid_certificates(Some(true))
                    .build(),
            ));
        }
        DbSslMode::VerifyCa => {
            opts.tls = Some(Tls::Enabled(TlsOptions::default()));
        }
    }

    Client::with_options(opts)
        .map_err(|e| OxiError::Execution(format!("初始化 MongoDB 客户端失败: {e}")))
}

/// 将 JSON 字符串解析为 BSON `Document`（支持 Extended JSON 及自动识别 `_id` 24 位 Hex `ObjectId`）。
pub fn parse_json_to_bson_doc(raw: &str, auto_coerce_id: bool) -> OxiResult<Document> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Document::new());
    }
    let val: JsonValue = serde_json::from_str(trimmed)
        .map_err(|e| OxiError::Validation(format!("JSON 格式无效: {e}")))?;
    let mut bson_val: Bson = serde_json::from_value(val)
        .map_err(|e| OxiError::Validation(format!("转换为 BSON 失败: {e}")))?;

    if let Bson::Document(ref mut doc_map) = bson_val {
        if auto_coerce_id {
            coerce_object_id_in_filter(doc_map);
        }
        return Ok(doc_map.clone());
    }
    Err(OxiError::Validation(
        "MongoDB 查询或文档内容必须为 JSON 对象（例如 `{}`）".to_string(),
    ))
}

/// 若筛选条件中的 `_id` 为 24 位十六进制字符串，则自动转换为 BSON `ObjectId` 以匹配默认主键。
fn coerce_object_id_in_filter(doc_map: &mut Document) {
    if let Some(Bson::String(id_str)) = doc_map.get("_id") {
        if id_str.len() == 24 && id_str.chars().all(|c| c.is_ascii_hexdigit()) {
            if let Ok(oid) = ObjectId::parse_str(id_str) {
                doc_map.insert("_id", Bson::ObjectId(oid));
            }
        }
    }
}

/// 将 BSON `Document` 转换为易读且可无损回传的 JSON（保留 `$oid` / ISO 时间等标准扩展格式）。
pub fn bson_doc_to_json(doc_val: &Document) -> JsonValue {
    let b = Bson::Document(doc_val.clone());
    b.into_relaxed_extjson()
}

/// 推断 BSON 值的可读类型名。
fn bson_type_label(b: &Bson) -> &'static str {
    match b {
        Bson::Double(_) => "Double",
        Bson::String(_) => "String",
        Bson::Array(_) => "Array",
        Bson::Document(_) => "Object",
        Bson::Boolean(_) => "Boolean",
        Bson::Null => "Null",
        Bson::Int32(_) => "Int32",
        Bson::Int64(_) => "Int64",
        Bson::DateTime(_) => "Date",
        Bson::ObjectId(_) => "ObjectId",
        Bson::Binary(_) => "Binary",
        Bson::Decimal128(_) => "Decimal128",
        Bson::Timestamp(_) => "Timestamp",
        Bson::RegularExpression(_) => "Regex",
        _ => "Bson",
    }
}

/// 构造与前端一致的 MongoDB 写操作风控伪 SQL 命令，确保统一经 `oxihelm-ai` L1/L2 风控复核。
pub fn build_mongo_risk_command(
    op: &str,
    database: &str,
    collection: &str,
    filter_json: Option<&str>,
) -> String {
    let target = format!("{}.{}", database.trim(), collection.trim());
    match op {
        "insert" => format!("INSERT INTO {target} (doc) VALUES ('mongo_document')"),
        "update" => {
            let has_filter = filter_json
                .and_then(|s| serde_json::from_str::<JsonValue>(s).ok())
                .and_then(|v| v.as_object().map(|m| !m.is_empty()))
                .unwrap_or(false);
            if has_filter {
                format!("UPDATE {target} SET doc = 'mongo_doc' WHERE _id = 'filter'")
            } else {
                // 无条件更新自动触发 L2 高危风控
                format!("UPDATE {target} SET doc = 'mongo_doc'")
            }
        }
        "delete" => {
            let has_filter = filter_json
                .and_then(|s| serde_json::from_str::<JsonValue>(s).ok())
                .and_then(|v| v.as_object().map(|m| !m.is_empty()))
                .unwrap_or(false);
            if has_filter {
                format!("DELETE FROM {target} WHERE _id = 'filter'")
            } else {
                // 无条件删除自动触发 L2 高危风控
                format!("DELETE FROM {target}")
            }
        }
        _ => format!("UPDATE {target} SET op = '{op}'"),
    }
}

/// 测试 MongoDB 连通性并返回服务端真实版本号。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let auth_db = conn_info
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("admin");

    let info = client
        .database(auth_db)
        .run_command(doc! { "buildInfo": 1 })
        .await
        .or(client
            .database("admin")
            .run_command(doc! { "ping": 1 })
            .await)
        .map_err(|e| OxiError::Execution(format!("MongoDB 连通性探测失败: {e}")))?;

    let version = info
        .get_str("version")
        .map(str::to_string)
        .unwrap_or_else(|_| "connected".to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;

    Ok(DbTestResult {
        ok: true,
        server_version: format!("MongoDB {version}"),
        elapsed_ms,
        message: format!("连接成功，MongoDB 版本 {version}"),
    })
}

/// 读取 MongoDB 数据库列表及集合对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let mut db_names = match client.list_database_names().await {
        Ok(names) => names,
        Err(_) => conn_info
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|d| vec![d.to_string()])
            .unwrap_or_else(|| vec!["test".to_string()]),
    };
    db_names.sort();

    let mut databases = Vec::with_capacity(db_names.len());
    let mut expanded_count = 0usize;

    for db_name in db_names {
        let is_system = matches!(db_name.as_str(), "admin" | "local" | "config");
        let tables = if !is_system && expanded_count < MAX_SCHEMA_DBS {
            expanded_count += 1;
            list_collections_with_client(&client, &db_name)
                .await
                .unwrap_or_default()
        } else {
            vec![]
        };
        databases.push(DbDatabaseNode {
            name: db_name,
            tables,
            objects: vec![],
        });
    }

    Ok(DbSchemaTree { databases })
}

/// 按库懒加载 MongoDB 集合列表（暂无额外对象元数据）。
pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let tables = list_database_tables(conn_info, password, database).await?;
    Ok(DbDatabaseNode {
        name: database.trim().into(),
        tables,
        objects: vec![],
    })
}

/// 按库懒加载 MongoDB 集合列表（作为对象树节点展示）。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    list_collections_with_client(&client, database).await
}

async fn list_collections_with_client(
    client: &Client,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    let db = client.database(database.trim());
    let mut names = db
        .list_collection_names()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MongoDB 集合列表失败: {e}")))?;
    names.sort();

    let mut nodes = Vec::with_capacity(names.len());
    for name in names {
        let count = db
            .collection::<Document>(&name)
            .estimated_document_count()
            .await
            .ok();
        nodes.push(DbTableNode {
            name,
            table_type: "COLLECTION".to_string(),
            row_estimate: count,
            comment: None,
        });
    }
    Ok(nodes)
}

/// 采样前 20 条文档推断集合字段结构，并读取真实集合索引列表。
pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: Option<&str>,
    collection: &str,
) -> OxiResult<DbTableStructure> {
    let db_name = database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("test");

    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(db_name).collection::<Document>(collection);

    // 1. 采样前 20 条文档推断字段类型与出现频次
    let mut cursor = coll
        .find(doc! {})
        .limit(20)
        .await
        .map_err(|e| OxiError::Execution(format!("采样 MongoDB 集合文档失败: {e}")))?;

    let mut sample_count = 0usize;
    let mut field_types: BTreeMap<String, BTreeSet<&'static str>> = BTreeMap::new();
    let mut field_counts: BTreeMap<String, usize> = BTreeMap::new();

    while let Some(doc_item) = cursor
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取采样文档失败: {e}")))?
    {
        sample_count += 1;
        for (k, v) in doc_item.iter() {
            field_types
                .entry(k.clone())
                .or_default()
                .insert(bson_type_label(v));
            *field_counts.entry(k.clone()).or_insert(0) += 1;
        }
    }

    let mut columns = Vec::with_capacity(field_types.len());
    // `_id` 置顶
    let mut ordered_keys: Vec<String> = field_types.keys().cloned().collect();
    if let Some(pos) = ordered_keys.iter().position(|k| k == "_id") {
        let id_key = ordered_keys.remove(pos);
        ordered_keys.insert(0, id_key);
    }

    for k in ordered_keys {
        let types = field_types.get(&k).cloned().unwrap_or_default();
        let type_str = types.into_iter().collect::<Vec<_>>().join(" | ");
        let seen = field_counts.get(&k).copied().unwrap_or(0);
        let is_pk = k == "_id";
        columns.push(DbColumnMeta {
            name: k,
            data_type: if type_str.is_empty() {
                "Mixed".to_string()
            } else {
                type_str
            },
            nullable: !is_pk && seen < sample_count,
            is_primary_key: is_pk,
            default_value: None,
            extra: Some(format!("采样覆盖 {seen}/{sample_count}")),
            comment: None,
        });
    }

    // 2. 读取真实集合索引
    let mut indexes = Vec::new();
    if let Ok(mut idx_cursor) = coll.list_indexes().await {
        while let Ok(Some(idx_model)) = idx_cursor.try_next().await {
            let cols: Vec<String> = idx_model
                .keys
                .iter()
                .map(|(k, v)| format!("{k} ({v})"))
                .collect();
            let opts = idx_model.options.as_ref();
            let name = opts
                .and_then(|o| o.name.clone())
                .unwrap_or_else(|| cols.join("_"));
            let is_primary = name == "_id_";
            let is_unique = is_primary || opts.and_then(|o| o.unique).unwrap_or(false);
            indexes.push(DbIndexMeta {
                name,
                columns: cols,
                is_unique,
                is_primary,
                index_type: Some("MongoDB".to_string()),
            });
        }
    }

    let summary_ddl = serde_json::to_string_pretty(&serde_json::json!({
        "database": db_name,
        "collection": collection,
        "sampledDocuments": sample_count,
        "fields": columns.iter().map(|c| (&c.name, &c.data_type)).collect::<Vec<_>>(),
        "indexes": indexes.iter().map(|i| (&i.name, &i.columns)).collect::<Vec<_>>(),
    }))
    .ok();

    Ok(DbTableStructure {
        database: db_name.to_string(),
        table: collection.to_string(),
        columns,
        indexes,
        foreign_keys: vec![],
        ddl: summary_ddl,
    })
}

/// 分页查询 MongoDB 集合文档（支持 Filter / Sort / Projection JSON）。
pub async fn query_documents(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    input: &MongoQueryInput,
) -> OxiResult<MongoQueryResult> {
    let db_name = input.database.trim();
    let coll_name = input.collection.trim();
    if db_name.is_empty() || coll_name.is_empty() {
        return Err(OxiError::Validation(
            "MongoDB 数据库名与集合名不能为空".to_string(),
        ));
    }

    let filter = parse_json_to_bson_doc(input.filter_json.as_deref().unwrap_or("{}"), true)?;
    let sort_doc = match input.sort_json.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() && s != "{}" => Some(parse_json_to_bson_doc(s, false)?),
        _ => None,
    };
    let proj_doc = match input.projection_json.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() && s != "{}" => Some(parse_json_to_bson_doc(s, false)?),
        _ => None,
    };

    let page = input.page.unwrap_or(1).max(1);
    let page_size = input
        .page_size
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let skip = (page - 1).saturating_mul(page_size);

    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(db_name).collection::<Document>(coll_name);

    let total_count = if filter.is_empty() {
        coll.estimated_document_count()
            .await
            .or(coll.count_documents(doc! {}).await)
            .unwrap_or(0)
    } else {
        coll.count_documents(filter.clone()).await.unwrap_or(0)
    };

    let mut action = coll.find(filter).skip(skip).limit(page_size as i64);
    if let Some(s) = sort_doc {
        action = action.sort(s);
    }
    if let Some(p) = proj_doc {
        action = action.projection(p);
    }

    let mut cursor = action
        .await
        .map_err(|e| OxiError::Execution(format!("查询 MongoDB 文档失败: {e}")))?;

    let mut documents = Vec::new();
    let mut fields_set: BTreeSet<String> = BTreeSet::new();

    while let Some(d) = cursor
        .try_next()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 MongoDB 文档流失败: {e}")))?
    {
        for k in d.keys() {
            fields_set.insert(k.clone());
        }
        documents.push(bson_doc_to_json(&d));
    }

    let mut inferred_fields: Vec<String> = fields_set.into_iter().collect();
    if let Some(pos) = inferred_fields.iter().position(|f| f == "_id") {
        let id = inferred_fields.remove(pos);
        inferred_fields.insert(0, id);
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let count = documents.len();
    Ok(MongoQueryResult {
        database: db_name.to_string(),
        collection: coll_name.to_string(),
        documents,
        inferred_fields,
        total_count,
        page,
        page_size,
        elapsed_ms,
        message: format!("第 {page} 页返回 {count} 条文档（共 {total_count} 条）"),
    })
}

/// 插入单条 MongoDB 文档（调用方须先完成风控确认）。
pub async fn insert_document(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    input: &MongoInsertDocInput,
) -> OxiResult<MongoMutationResult> {
    let doc_to_insert = parse_json_to_bson_doc(&input.document_json, true)?;
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client
        .database(input.database.trim())
        .collection::<Document>(input.collection.trim());

    let res = coll
        .insert_one(doc_to_insert)
        .await
        .map_err(|e| OxiError::Execution(format!("MongoDB 插入文档失败: {e}")))?;

    let inserted_id = Some(res.inserted_id.to_string());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoMutationResult {
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        inserted_id: inserted_id.clone(),
        elapsed_ms,
        message: format!(
            "插入文档成功（_id: {}）",
            inserted_id.as_deref().unwrap_or("-")
        ),
    })
}

/// 更新单条 MongoDB 文档（支持 `$set` 等操作符或整文档替换，自动保护 `_id`）。
pub async fn update_document(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    input: &MongoUpdateDocInput,
) -> OxiResult<MongoMutationResult> {
    let filter = parse_json_to_bson_doc(&input.filter_json, true)?;
    if filter.is_empty() {
        return Err(OxiError::Validation(
            "更新文档必须提供非空的定位条件（如 `{\"_id\": ...}`）".to_string(),
        ));
    }
    let mut payload = parse_json_to_bson_doc(&input.update_json, false)?;
    let has_operator = payload.keys().any(|k| k.starts_with('$'));

    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client
        .database(input.database.trim())
        .collection::<Document>(input.collection.trim());

    let (matched, modified) = if has_operator {
        let res = coll
            .update_one(filter, payload)
            .await
            .map_err(|e| OxiError::Execution(format!("MongoDB 更新文档失败: {e}")))?;
        (res.matched_count, res.modified_count)
    } else {
        payload.remove("_id");
        let res = coll
            .replace_one(filter, payload)
            .await
            .map_err(|e| OxiError::Execution(format!("MongoDB 替换文档失败: {e}")))?;
        (res.matched_count, res.modified_count)
    };

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoMutationResult {
        matched_count: matched,
        modified_count: modified,
        deleted_count: 0,
        inserted_id: None,
        elapsed_ms,
        message: format!("更新完成：匹配 {matched} 条，修改 {modified} 条"),
    })
}

/// 删除单条 MongoDB 文档（调用方须先完成风控确认）。
pub async fn delete_document(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    input: &MongoDeleteDocInput,
) -> OxiResult<MongoMutationResult> {
    let filter = parse_json_to_bson_doc(&input.filter_json, true)?;
    if filter.is_empty() {
        return Err(OxiError::Validation(
            "为防止误删整个集合，删除文档必须指定非空的筛选条件（如 `_id`）".to_string(),
        ));
    }
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client
        .database(input.database.trim())
        .collection::<Document>(input.collection.trim());

    let res = coll
        .delete_one(filter)
        .await
        .map_err(|e| OxiError::Execution(format!("MongoDB 删除文档失败: {e}")))?;

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoMutationResult {
        matched_count: res.deleted_count,
        modified_count: 0,
        deleted_count: res.deleted_count,
        inserted_id: None,
        elapsed_ms,
        message: format!("已删除 {} 条文档", res.deleted_count),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    #[test]
    fn test_build_mongo_uri_and_encoding() {
        let conn = ConnectionSummary {
            id: "mg-1".to_string(),
            name: "local_mongo".to_string(),
            kind: ConnectionKind::Mongodb,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: 27017,
            username: Some("admin".to_string()),
            database: None,
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: true,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let uri = build_mongo_uri(&conn, Some("p@ss/123")).unwrap();
        assert_eq!(
            uri,
            "mongodb://admin:p%40ss%2F123@127.0.0.1:27017/?authSource=admin"
        );

        let mut srv = conn.clone();
        srv.host = "mongodb+srv://cluster.example.net/shop".to_string();
        assert_eq!(
            build_mongo_uri(&srv, None).unwrap(),
            "mongodb+srv://cluster.example.net/shop"
        );
    }

    #[test]
    fn test_parse_json_to_bson_object_id_and_risk_cmd() {
        let oid_hex = "507f1f77bcf86cd799439011";
        let d = parse_json_to_bson_doc(&format!(r#"{{"_id": "{oid_hex}"}}"#), true).unwrap();
        assert!(matches!(d.get("_id"), Some(Bson::ObjectId(_))));

        let ext = parse_json_to_bson_doc(&format!(r#"{{"_id": {{"$oid": "{oid_hex}"}}}}"#), true)
            .unwrap();
        assert!(matches!(ext.get("_id"), Some(Bson::ObjectId(_))));

        let j = bson_doc_to_json(&d);
        assert_eq!(j["_id"]["$oid"], serde_json::json!(oid_hex));

        // 有条件更新/删除走带 WHERE 的风控命令，无条件自动升级无 WHERE 高危命令
        let del_safe = build_mongo_risk_command("delete", "shop", "orders", Some(r#"{"_id": 1}"#));
        assert!(del_safe.contains("WHERE"));
        let del_all = build_mongo_risk_command("delete", "shop", "orders", Some("{}"));
        assert!(!del_all.contains("WHERE"));
    }
}
