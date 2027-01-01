//! MongoDB 集合管理、批量文档 CRUD 与流式 BSON 恢复。
//!
//! - 集合管理：新建 / 删除 / 重命名（`renameCollection` + `dropTarget`）；
//! - 批量 CRUD：`insert_many` / `update_many` / `delete_many`，批量更新与删除强制要求非空筛选条件；
//! - 流式 BSON 恢复：逐文档读取 `.bson`（或 `.bson.gz`）连续 BSON 流，按批 `insert_many`，
//!   全程常数内存、支持进度回调与取消标志。

use std::time::Instant;

use mongodb::bson::{doc, Document};
use oxihelm_types::{ConnectionSummary, MongoBulkMutationResult, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use crate::mongodb_driver::parse_json_to_bson_doc;

/// 批量插入文档数量上限。
const MAX_BULK_INSERT_DOCS: usize = 5000;

/// 校验 MongoDB 数据库名（非空、长度受限，禁止 NUL 与路径/通配符等非法字符）。
pub fn validate_db_name(raw: &str) -> OxiResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("MongoDB 数据库名不能为空".into()));
    }
    if trimmed.chars().count() > 100 {
        return Err(OxiError::Validation(
            "MongoDB 数据库名过长（最多 100 字符）".into(),
        ));
    }
    if trimmed.chars().any(|c| {
        c == '\0'
            || c == '/'
            || c == '\\'
            || c == '.'
            || c == ' '
            || c == '"'
            || c == '$'
            || c == '*'
    }) {
        return Err(OxiError::Validation(format!(
            "非法的 MongoDB 数据库名 `{trimmed}`：不能包含空格或 / \\ . \" $ * 等字符"
        )));
    }
    Ok(trimmed.to_owned())
}

/// 校验 MongoDB 集合名（非空、禁止 `$`/NUL 与 `system.` 系统集合前缀）。
pub fn validate_collection_name(raw: &str) -> OxiResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("MongoDB 集合名不能为空".into()));
    }
    if trimmed.chars().count() > 200 {
        return Err(OxiError::Validation(
            "MongoDB 集合名过长（最多 200 字符）".into(),
        ));
    }
    if trimmed.contains('\0') || trimmed.contains('$') {
        return Err(OxiError::Validation(format!(
            "非法的 MongoDB 集合名 `{trimmed}`：不能包含 NUL 或 `$`"
        )));
    }
    if trimmed.to_ascii_lowercase().starts_with("system.") {
        return Err(OxiError::Validation(
            "禁止操作 MongoDB 系统集合（system.*）".into(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// 将 JSON 数组字符串解析为待插入的 BSON 文档列表（支持 Extended JSON 与 24 位 Hex `_id`）。
pub fn parse_json_array_to_bson_docs(raw: &str) -> OxiResult<Vec<Document>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation(
            "批量文档 JSON 不能为空（需 JSON 数组，如 `[{\"a\": 1}]`）".into(),
        ));
    }
    let value: JsonValue = serde_json::from_str(trimmed)
        .map_err(|e| OxiError::Validation(format!("批量文档 JSON 格式无效: {e}")))?;
    let arr = value.as_array().ok_or_else(|| {
        OxiError::Validation("批量文档必须是 JSON 数组（例如 `[{\"name\":\"a\"}]`）".into())
    })?;
    if arr.is_empty() {
        return Err(OxiError::Validation("批量文档 JSON 数组不能为空".into()));
    }
    if arr.len() > MAX_BULK_INSERT_DOCS {
        return Err(OxiError::Validation(format!(
            "单次批量插入最多 {MAX_BULK_INSERT_DOCS} 条文档，当前 {} 条，请分批提交",
            arr.len()
        )));
    }
    let mut docs = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        if !item.is_object() {
            return Err(OxiError::Validation(format!(
                "批量文档第 {} 项必须是 JSON 对象",
                idx + 1
            )));
        }
        let item_text = serde_json::to_string(item)
            .map_err(|e| OxiError::Validation(format!("序列化第 {} 项失败: {e}", idx + 1)))?;
        let parsed = parse_json_to_bson_doc(&item_text, true)
            .map_err(|e| OxiError::Validation(format!("批量文档第 {} 项无效：{e}", idx + 1)))?;
        docs.push(parsed);
    }
    Ok(docs)
}

/// 批量更新 / 删除的筛选条件校验：必须是 JSON 对象且不能为空对象。
pub fn parse_non_empty_filter(raw: &str) -> OxiResult<Document> {
    let filter = parse_json_to_bson_doc(raw, true)?;
    if filter.is_empty() {
        return Err(OxiError::Validation(
            "批量更新/删除必须提供非空的筛选条件（禁止全集合无条件操作）".into(),
        ));
    }
    Ok(filter)
}

/// 新建集合。
pub async fn create_collection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    client
        .database(&db_name)
        .create_collection(&coll_name)
        .await
        .map_err(|e| {
            OxiError::Execution(format!("新建 MongoDB 集合 {db_name}.{coll_name} 失败: {e}"))
        })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: 0,
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        elapsed_ms,
        message: format!("已新建集合 {db_name}.{coll_name}（{elapsed_ms} ms）"),
    })
}

/// 删除集合。
pub async fn drop_collection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    client
        .database(&db_name)
        .collection::<Document>(&coll_name)
        .drop()
        .await
        .map_err(|e| {
            OxiError::Execution(format!("删除 MongoDB 集合 {db_name}.{coll_name} 失败: {e}"))
        })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: 0,
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        elapsed_ms,
        message: format!("已删除集合 {db_name}.{coll_name}（{elapsed_ms} ms）"),
    })
}

/// 重命名集合（`drop_target=true` 时覆盖删除同名目标集合）。
pub async fn rename_collection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    new_name: &str,
    drop_target: bool,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let old_name = validate_collection_name(collection)?;
    let next_name = validate_collection_name(new_name)?;
    if old_name == next_name {
        return Err(OxiError::Validation("新集合名不能与原集合名相同".into()));
    }
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    client
        .database("admin")
        .run_command(doc! {
            "renameCollection": format!("{db_name}.{old_name}"),
            "to": format!("{db_name}.{next_name}"),
            "dropTarget": drop_target,
        })
        .await
        .map_err(|e| {
            OxiError::Execution(format!(
                "重命名 MongoDB 集合 {old_name} → {next_name} 失败: {e}"
            ))
        })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: 0,
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        elapsed_ms,
        message: format!("已将集合 {old_name} 重命名为 {next_name}（{elapsed_ms} ms）"),
    })
}

/// 批量插入文档（`insert_many`）。
pub async fn bulk_insert_documents(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    documents_json: &str,
    ordered: bool,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let docs = parse_json_array_to_bson_docs(documents_json)?;
    let total = docs.len() as u64;
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(&db_name).collection::<Document>(&coll_name);
    let res = coll
        .insert_many(docs)
        .ordered(ordered)
        .await
        .map_err(|e| OxiError::Execution(format!("批量插入 MongoDB 文档失败: {e}")))?;
    let inserted = res.inserted_ids.len() as u64;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: inserted,
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        elapsed_ms,
        message: format!("批量插入完成：成功 {inserted}/{total} 条文档（{elapsed_ms} ms）"),
    })
}

/// 批量更新文档（`update_many`，仅接受 `$set`/`$inc` 等更新操作符文档）。
pub async fn bulk_update_documents(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    filter_json: &str,
    update_json: &str,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let filter = parse_non_empty_filter(filter_json)?;
    let payload = parse_json_to_bson_doc(update_json, false)?;
    if payload.is_empty() || !payload.keys().any(|k| k.starts_with('$')) {
        return Err(OxiError::Validation(
            "批量更新必须使用更新操作符（如 `{\"$set\": {\"status\": \"done\"}}`）；整文档替换不支持批量执行"
                .into(),
        ));
    }
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(&db_name).collection::<Document>(&coll_name);
    let res = coll
        .update_many(filter, payload)
        .await
        .map_err(|e| OxiError::Execution(format!("批量更新 MongoDB 文档失败: {e}")))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: 0,
        matched_count: res.matched_count,
        modified_count: res.modified_count,
        deleted_count: 0,
        elapsed_ms,
        message: format!(
            "批量更新完成：匹配 {} 条，修改 {} 条（{elapsed_ms} ms）",
            res.matched_count, res.modified_count
        ),
    })
}

/// 批量删除文档（`delete_many`，强制要求非空筛选条件）。
pub async fn bulk_delete_documents(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    filter_json: &str,
) -> OxiResult<MongoBulkMutationResult> {
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let filter = parse_non_empty_filter(filter_json)?;
    let start = Instant::now();
    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(&db_name).collection::<Document>(&coll_name);
    let res = coll
        .delete_many(filter)
        .await
        .map_err(|e| OxiError::Execution(format!("批量删除 MongoDB 文档失败: {e}")))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(MongoBulkMutationResult {
        inserted_count: 0,
        matched_count: res.deleted_count,
        modified_count: 0,
        deleted_count: res.deleted_count,
        elapsed_ms,
        message: format!(
            "批量删除完成：删除 {} 条文档（{elapsed_ms} ms）",
            res.deleted_count
        ),
    })
}

// 流式 BSON 恢复已拆分至 `mongo_restore.rs`（避免本模块超过 600 行门禁）。
pub use crate::mongo_restore::restore_bson_file;

#[cfg(test)]
#[path = "tests/mongo_crud_tests.rs"]
mod tests;
