//! MCP 工具公共辅助函数：连接解析、响应封装、参数解析与作用域校验。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, EnvironmentTag, HttpHeader, OxiError, OxiResult,
};
use serde_json::{json, Value};

use crate::policy::McpPolicy;

/// 按连接 ID 或名称解析连接（优先精确 ID、其次精确名称、最后忽略大小写）。
pub(crate) fn resolve_connection(core: &OxiHelmCore, target: &str) -> OxiResult<ConnectionSummary> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("连接 ID 或名称不能为空".to_string()));
    }
    let all = core.list_connections()?;
    if let Some(c) = all.iter().find(|c| c.id == trimmed) {
        return Ok(c.clone());
    }
    let exact: Vec<&ConnectionSummary> = all.iter().filter(|c| c.name == trimmed).collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }
    if exact.len() > 1 {
        return Err(OxiError::Validation(format!(
            "存在多个同名连接 `{trimmed}`，请改用完整连接 ID"
        )));
    }
    let lower = trimmed.to_lowercase();
    let ci: Vec<&ConnectionSummary> = all
        .iter()
        .filter(|c| c.name.to_lowercase() == lower)
        .collect();
    match ci.len() {
        1 => Ok(ci[0].clone()),
        0 => Err(OxiError::NotFound(format!("未找到匹配 `{trimmed}` 的连接"))),
        _ => Err(OxiError::Validation(format!(
            "匹配到多个连接 `{trimmed}`，请改用完整连接 ID"
        ))),
    }
}

/// 构造 MCP 工具成功文本响应。
pub(crate) fn ok_text(value: &Value) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

/// 构造 MCP 工具错误文本响应（`isError: true`）。
pub(crate) fn err_text(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true
    })
}

/// 构造携带结构化详情的错误响应。
pub(crate) fn err_json(value: &Value) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true
    })
}

/// 必填字符串参数（去首尾空白后非空）。
pub(crate) fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_text(format!("缺少必填字符串参数 `{key}`")))
}

/// 可选字符串参数（去首尾空白后非空才返回）。
pub(crate) fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 解析历史 SQL 数组参数（最多 200 条）。
pub(crate) fn parse_history_sql(args: &Value) -> Vec<String> {
    args.get("historySql")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(200)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 解析领域枚举字符串。
pub(crate) fn parse_domain(raw: &str) -> Result<ActionDomain, String> {
    match raw.trim().to_lowercase().as_str() {
        "sql" => Ok(ActionDomain::Sql),
        "shell" => Ok(ActionDomain::Shell),
        "redis" => Ok(ActionDomain::Redis),
        "http" => Ok(ActionDomain::Http),
        other => Err(format!(
            "未知领域 `{other}`，仅支持 sql / shell / redis / http"
        )),
    }
}

/// 解析环境标签字符串（默认 dev）。
pub(crate) fn parse_env(raw: Option<&str>) -> EnvironmentTag {
    match raw.unwrap_or("dev").trim().to_lowercase().as_str() {
        "test" => EnvironmentTag::Test,
        "staging" => EnvironmentTag::Staging,
        "prod" => EnvironmentTag::Prod,
        _ => EnvironmentTag::Dev,
    }
}

/// 解析 HTTP 请求头数组参数。
pub(crate) fn parse_headers(value: Option<&Value>) -> Vec<HttpHeader> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let key = item.get("key").and_then(Value::as_str)?.trim();
            if key.is_empty() {
                return None;
            }
            let val = item
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            Some(HttpHeader {
                key: key.to_string(),
                value: val,
                enabled,
            })
        })
        .collect()
}

/// 计算本次调用实际生效的数据库名：显式参数 > 连接默认库 > SQLite `main`。
pub(crate) fn effective_db(conn: &ConnectionSummary, explicit: Option<&str>) -> Option<String> {
    if let Some(db) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(db.to_string());
    }
    if let Some(db) = conn
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(db.to_string());
    }
    (conn.kind == ConnectionKind::Sqlite).then(|| "main".to_string())
}

/// 作用域守卫：连接或库路径不在 `--scope` 允许范围内时返回结构化拒绝响应。
pub(crate) fn require_scope(
    policy: &McpPolicy,
    conn: &ConnectionSummary,
    db: Option<&str>,
) -> Result<(), Value> {
    if policy.scope_allows(conn, db) {
        Ok(())
    } else {
        Err(policy.scope_denied_response(conn, db))
    }
}
