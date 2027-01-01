//! MCP 数据库只读 / 受控读写工具（表结构、对象元数据、EXPLAIN、数据库文档、字段血缘与 SQL 查询）。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, DbDatabaseDocsInput, DbExplainInput, DbFieldLineageInput, DbQueryInput,
};
use serde_json::{json, Value};

use super::tools_common::{
    effective_db, err_text, ok_text, opt_str, parse_history_sql, req_str, require_scope,
    resolve_connection,
};
use crate::policy::{ConfirmRequest, McpPolicy};
use crate::sql_scope_guard::{validate_scoped_sql, validate_scoped_table_name};

/// 返回 7 个数据库工具定义（JSON Schema 与 annotations）。
pub(crate) fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "oxihelm_db_schema",
            "description": "读取指定关系型数据库的 Schema 对象树（表/视图/估算行数/注释）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "database": { "type": "string", "description": "可选：仅返回指定库节点（受 --scope 库路径限制时始终只返回允许库）" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_query",
            "description": "在指定数据库执行 SQL（支持 MySQL/MariaDB/PostgreSQL/SQLite/ClickHouse/SQL Server/Oracle）；默认只读模式仅放行 L0 只读查询，变更/破坏需以 --allow-write 启动并传确认参数",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "sql": { "type": "string", "description": "待执行的 SQL 语句" },
                    "database": { "type": "string", "description": "可选覆盖默认库名" },
                    "confirmed": { "type": "boolean", "default": false, "description": "L1/L2 确认标记" },
                    "confirmPhrase": { "type": "string", "description": "L2 高危确认口令" }
                },
                "required": ["target", "sql"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true }
        }),
        json!({
            "name": "oxihelm_db_table_structure",
            "description": "只读读取指定表或视图的字段、索引、外键与 DDL 定义",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "table": { "type": "string", "description": "表或视图名称（可含 schema.）" },
                    "database": { "type": "string", "description": "可选覆盖默认库名" }
                },
                "required": ["target", "table"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_objects",
            "description": "只读按库读取表/视图清单与例程/触发器/序列/事件对象元数据（含定义文本）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "database": { "type": "string", "description": "目标库名（缺省取连接默认库，SQLite 为 main）" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_explain",
            "description": "只读分析单条 SELECT 查询的 EXPLAIN 执行计划（MySQL/PostgreSQL/SQLite/ClickHouse）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "sql": { "type": "string", "description": "待分析的只读 SELECT 查询" },
                    "database": { "type": "string", "description": "可选覆盖默认库名" }
                },
                "required": ["target", "sql"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_docs",
            "description": "只读生成结构化数据库文档数据：表/视图结构（列/索引/外键/DDL）与例程/触发器/序列/事件对象元数据",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "database": { "type": "string", "description": "可选覆盖默认库名" },
                    "includeObjects": { "type": "boolean", "default": true, "description": "是否包含例程/触发器/序列/事件对象" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_field_lineage",
            "description": "只读分析字段血缘与表依赖：区分确定外键(foreignKey)、视图定义 AST(viewAst)、本地查询历史推测(historyHint)与同名推测(sameName)",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" },
                    "database": { "type": "string", "description": "可选覆盖默认库名" },
                    "historySql": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "可选本地 SELECT 查询历史（用于提取 a.col = b.col 跨表等值推测，最多 200 条）"
                    }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
    ]
}

/// 分发数据库类工具调用；未命中返回 `None`。
pub(crate) async fn dispatch(
    core: &OxiHelmCore,
    name: &str,
    args: &Value,
    policy: &McpPolicy,
) -> Option<Value> {
    match name {
        "oxihelm_db_schema" => Some(handle_db_schema(core, args, policy).await),
        "oxihelm_db_query" => Some(handle_db_query(core, args, policy).await),
        "oxihelm_db_table_structure" => Some(handle_table_structure(core, args, policy).await),
        "oxihelm_db_objects" => Some(handle_db_objects(core, args, policy).await),
        "oxihelm_db_explain" => Some(handle_db_explain(core, args, policy).await),
        "oxihelm_db_docs" => Some(handle_db_docs(core, args, policy).await),
        "oxihelm_field_lineage" => Some(handle_field_lineage(core, args, policy).await),
        _ => None,
    }
}

async fn handle_db_schema(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let requested_db = opt_str(args, "database");
    let db = effective_db(&conn, requested_db.as_deref());
    if let Err(denied) = require_scope(policy, &conn, db.as_deref()) {
        return denied;
    }
    match core.db_schema_tree(&conn.id).await {
        Ok(mut tree) => {
            // 库路径作用域下仅返回允许访问的库节点，避免通过全量 Schema 树越界枚举其他库；
            // 显式传入 database 时始终只返回该库节点。
            let allowed: std::collections::BTreeSet<String> = policy
                .filter_database_names(&conn, tree.databases.iter().map(|n| n.name.clone()))
                .into_iter()
                .collect();
            tree.databases.retain(|node| {
                if let Some(filter) = requested_db.as_deref() {
                    if !node.name.eq_ignore_ascii_case(filter) {
                        return false;
                    }
                }
                allowed.contains(&node.name)
            });
            ok_text(&serde_json::to_value(tree).unwrap_or(Value::Null))
        }
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_db_query(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let sql = match req_str(args, "sql") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = opt_str(args, "database");
    let db_for_scope = effective_db(&conn, database.as_deref());
    if let Err(denied) = require_scope(policy, &conn, db_for_scope.as_deref()) {
        return denied;
    }
    if !oxihelm_types::supports_sql(conn.kind) {
        return err_text(format!("连接 `{}` 不支持 SQL 查询接口", conn.name));
    }
    // 库路径作用域守卫：防止 ATTACH / db.table / 三段式名等跨库访问绕过入口 database 校验
    if let Err(denied) = validate_scoped_sql(policy, &conn, db_for_scope.as_deref(), sql) {
        return denied;
    }
    let confirmed = args
        .get("confirmed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm_phrase = opt_str(args, "confirmPhrase");
    let (effective_confirmed, effective_phrase) = match policy.enforce_confirmation(
        core,
        ConfirmRequest {
            domain: ActionDomain::Sql,
            command: sql,
            env: conn.env,
            target_name: &conn.name,
            connection_kind: Some(conn.kind),
            confirmed,
            confirm_phrase,
        },
    ) {
        Ok(values) => values,
        Err(blocked) => return blocked,
    };
    match core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id,
            database,
            sql: sql.to_string(),
            confirmed: effective_confirmed,
            confirm_phrase: effective_phrase,
        })
        .await
    {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_table_structure(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let table = match req_str(args, "table") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = opt_str(args, "database");
    let db_eff = effective_db(&conn, database.as_deref());
    if let Err(denied) = require_scope(policy, &conn, db_eff.as_deref()) {
        return denied;
    }
    if let Err(denied) = validate_scoped_table_name(policy, &conn, table) {
        return denied;
    }
    match core
        .db_table_structure(&conn.id, db_eff.as_deref(), table)
        .await
    {
        Ok(structure) => ok_text(&serde_json::to_value(structure).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_db_objects(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = match effective_db(&conn, opt_str(args, "database").as_deref()) {
        Some(db) => db,
        None => return err_text("缺少参数 `database`（连接未配置默认库）"),
    };
    if let Err(denied) = require_scope(policy, &conn, Some(&database)) {
        return denied;
    }
    match core.db_list_database_objects(&conn.id, &database).await {
        Ok(node) => ok_text(&serde_json::to_value(node).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_db_explain(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let sql = match req_str(args, "sql") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = effective_db(&conn, opt_str(args, "database").as_deref());
    if let Err(denied) = require_scope(policy, &conn, database.as_deref()) {
        return denied;
    }
    if let Err(denied) = validate_scoped_sql(policy, &conn, database.as_deref(), sql) {
        return denied;
    }
    if !oxihelm_types::supports_explain(conn.kind) {
        return err_text(format!(
            "连接 `{}`（{:?}）的引擎不支持 EXPLAIN 执行计划分析",
            conn.name, conn.kind
        ));
    }
    match core
        .db_explain_query(DbExplainInput {
            connection_id: conn.id,
            database,
            sql: sql.to_string(),
        })
        .await
    {
        Ok(result) => ok_text(&serde_json::to_value(result).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_db_docs(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = match effective_db(&conn, opt_str(args, "database").as_deref()) {
        Some(db) => db,
        None => return err_text("缺少参数 `database`（连接未配置默认库）"),
    };
    if let Err(denied) = require_scope(policy, &conn, Some(&database)) {
        return denied;
    }
    let include_objects = args
        .get("includeObjects")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    match core
        .db_database_docs(DbDatabaseDocsInput {
            connection_id: conn.id,
            database: Some(database),
            include_objects,
        })
        .await
    {
        Ok(result) => ok_text(&serde_json::to_value(result).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_field_lineage(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let database = effective_db(&conn, opt_str(args, "database").as_deref());
    if let Err(denied) = require_scope(policy, &conn, database.as_deref()) {
        return denied;
    }
    match core
        .db_field_lineage(DbFieldLineageInput {
            connection_id: conn.id,
            database,
            history_sql: parse_history_sql(args),
        })
        .await
    {
        Ok(result) => ok_text(&serde_json::to_value(result).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}
