//! OxiHelm MCP Server 工具定义、资源读取与默认只读风控守卫。
//!
//! 安全原则：
//! - 绝不暴露任何读取明文密码、SSH 私钥、API Key、TOTP 密钥/口令或 `.oxhvault` 明文的工具或资源；
//! - 默认只读模式下，任何 L1/L2 操作均被 MCP 政策守卫直接拦截，并返回中文原因与 `RiskAssessment`；
//! - 即使以 `--allow-write` 启动，仍须经过 `OxiHelmCore` 服务端 `enforce_risk_guard` 的二次校验。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, DbQueryInput, DockerContainerLogsInput,
    EnvironmentTag, GenerateTestCasesInput, HttpHeader, HttpRequestInput, OxiError, OxiResult,
    RedisCommandInput, RedisScanInput, RiskAssessInput, RiskLevel, RunTestSuiteInput, SshExecInput,
};
use serde_json::{json, Value};

/// 按连接 ID 或名称解析连接（优先精确 ID、其次精确名称、最后忽略大小写）。
pub fn resolve_connection(core: &OxiHelmCore, target: &str) -> OxiResult<ConnectionSummary> {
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
fn ok_text(value: &Value) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

/// 构造 MCP 工具错误文本响应（`isError: true`）。
fn err_text(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true
    })
}

/// 构造携带结构化风控评估详情的错误响应。
fn err_json(value: &Value) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true
    })
}

/// MCP 写操作硬守卫：默认只读模式直接拦截全部 L1/L2 操作。
fn enforce_mcp_policy(
    core: &OxiHelmCore,
    domain: ActionDomain,
    command: &str,
    env: EnvironmentTag,
    target_name: &str,
    allow_write: bool,
) -> Result<(), Value> {
    let assessment = core.assess_risk(RiskAssessInput {
        domain,
        command: command.to_string(),
        env,
        target_name: target_name.to_string(),
    });
    if assessment.level == RiskLevel::L0ReadOnly {
        return Ok(());
    }
    if !allow_write {
        return Err(err_json(&json!({
            "error": "当前 MCP Server 运行于默认只读安全模式，禁止变更/破坏操作；如需放开，请由用户显式以 --allow-write 启动并确认",
            "assessment": assessment
        })));
    }
    Ok(())
}

/// 解析字符串数组参数（用于 HTTP / TestSuite 领域与环境枚举）。
fn parse_domain(raw: &str) -> Result<ActionDomain, String> {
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

fn parse_env(raw: Option<&str>) -> EnvironmentTag {
    match raw.unwrap_or("dev").trim().to_lowercase().as_str() {
        "test" => EnvironmentTag::Test,
        "staging" => EnvironmentTag::Staging,
        "prod" => EnvironmentTag::Prod,
        _ => EnvironmentTag::Dev,
    }
}

fn parse_headers(value: Option<&Value>) -> Vec<HttpHeader> {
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

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| err_text(format!("缺少必填字符串参数 `{key}`")))
}

/// 返回全部 14 个内置 MCP 工具定义（含 JSON Schema 与 `annotations`）。
pub fn list_tools() -> Vec<Value> {
    vec![
        json!({
            "name": "oxihelm_overview",
            "description": "查询 OxiHelm 版本、本地保险库状态与全部模块就绪清单",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_assess_risk",
            "description": "离线评估 SQL / Shell / Redis / HTTP 操作的三级风险等级（L0/L1/L2）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "domain": { "type": "string", "enum": ["sql", "shell", "redis", "http"], "description": "操作领域" },
                    "command": { "type": "string", "description": "待评估语句或命令" },
                    "env": { "type": "string", "enum": ["dev", "test", "staging", "prod"], "default": "dev", "description": "目标环境" },
                    "targetName": { "type": "string", "default": "", "description": "目标名称" }
                },
                "required": ["domain", "command"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_list_connections",
            "description": "列出保险库中已保存的连接摘要（绝不返回密码或私钥）",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_schema",
            "description": "读取指定关系型数据库的 Schema 对象树（表/视图/估算行数/注释）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "连接名称或 ID" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_db_query",
            "description": "在指定数据库执行 SQL；默认只读模式仅放行 L0 只读查询，变更/破坏需以 --allow-write 启动并传确认参数",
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
            "name": "oxihelm_redis_scan",
            "description": "按模式扫描 Redis 键空间元数据（键名、类型、TTL）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "Redis 连接名称或 ID" },
                    "pattern": { "type": "string", "default": "*", "description": "匹配模式" },
                    "count": { "type": "integer", "default": 50, "description": "期望返回条数（上限 200）" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_redis_exec",
            "description": "执行 Redis 原生命令；默认只读模式拦截写入与破坏命令",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "Redis 连接名称或 ID" },
                    "command": { "type": "string", "description": "Redis 原生命令" },
                    "confirmed": { "type": "boolean", "default": false },
                    "confirmPhrase": { "type": "string" }
                },
                "required": ["target", "command"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true }
        }),
        json!({
            "name": "oxihelm_ssh_metrics",
            "description": "无代理采集指定 SSH 主机的 CPU、内存、负载与磁盘指标",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "SSH 连接名称或 ID" }
                },
                "required": ["target"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_ssh_exec",
            "description": "在指定 SSH 主机执行远程 Shell 命令；默认只读模式仅放行白名单只读命令",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "SSH 连接名称或 ID" },
                    "command": { "type": "string", "description": "待执行的 Shell 命令" },
                    "confirmed": { "type": "boolean", "default": false },
                    "confirmPhrase": { "type": "string" }
                },
                "required": ["target", "command"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true }
        }),
        json!({
            "name": "oxihelm_http_request",
            "description": "发送 HTTP/HTTPS 请求（GET/HEAD/OPTIONS 且非 prod 环境默认放行）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "完整目标 URL" },
                    "method": { "type": "string", "default": "GET" },
                    "headers": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "key": { "type": "string" },
                                "value": { "type": "string" },
                                "enabled": { "type": "boolean", "default": true }
                            },
                            "required": ["key", "value"]
                        }
                    },
                    "body": { "type": "string" },
                    "env": { "type": "string", "enum": ["dev", "test", "staging", "prod"], "default": "dev" },
                    "name": { "type": "string", "default": "" },
                    "timeoutMs": { "type": "integer" },
                    "followRedirects": { "type": "boolean", "default": true },
                    "confirmed": { "type": "boolean", "default": false },
                    "confirmPhrase": { "type": "string" }
                },
                "required": ["url"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_test_run_suite",
            "description": "生成并执行接口自动化测试套件与中文 Markdown 断言报告（写入或 prod 受守卫约束）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "基准接口 URL" },
                    "method": { "type": "string", "default": "GET" },
                    "headers": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "key": { "type": "string" },
                                "value": { "type": "string" },
                                "enabled": { "type": "boolean", "default": true }
                            },
                            "required": ["key", "value"]
                        }
                    },
                    "body": { "type": "string" },
                    "env": { "type": "string", "enum": ["dev", "test", "staging", "prod"], "default": "dev" },
                    "name": { "type": "string", "default": "" },
                    "useAi": { "type": "boolean", "default": false },
                    "timeoutMs": { "type": "integer" },
                    "followRedirects": { "type": "boolean", "default": true },
                    "confirmed": { "type": "boolean", "default": false },
                    "confirmPhrase": { "type": "string" }
                },
                "required": ["url"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_docker_overview_and_ps",
            "description": "查看本地 Docker 引擎连通概览与容器列表（只读）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeAll": { "type": "boolean", "default": true },
                    "query": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_docker_logs",
            "description": "拉取指定 Docker 容器最近日志（只读）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "containerId": { "type": "string", "description": "容器 ID 或名称" },
                    "tail": { "type": "integer", "default": 100 },
                    "timestamps": { "type": "boolean", "default": false }
                },
                "required": ["containerId"]
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
        json!({
            "name": "oxihelm_runtime_environments",
            "description": "静默巡检本机 12 类常见开发运行环境与工具链版本（只读）",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
        }),
    ]
}

/// 分发执行指定 MCP 工具调用。
pub async fn call_tool(core: &OxiHelmCore, name: &str, args: &Value, allow_write: bool) -> Value {
    match name {
        "oxihelm_overview" => match core.overview() {
            Ok(ov) => ok_text(&serde_json::to_value(ov).unwrap_or(Value::Null)),
            Err(e) => err_text(e.to_string()),
        },
        "oxihelm_assess_risk" => {
            let domain_str = match req_str(args, "domain") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let command = match req_str(args, "command") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let domain = match parse_domain(domain_str) {
                Ok(d) => d,
                Err(msg) => return err_text(msg),
            };
            let env = parse_env(args.get("env").and_then(Value::as_str));
            let target_name = args
                .get("targetName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let assessment = core.assess_risk(RiskAssessInput {
                domain,
                command: command.to_string(),
                env,
                target_name,
            });
            ok_text(&serde_json::to_value(assessment).unwrap_or(Value::Null))
        }
        "oxihelm_list_connections" => match core.list_connections() {
            Ok(conns) => ok_text(&serde_json::to_value(conns).unwrap_or(Value::Null)),
            Err(e) => err_text(e.to_string()),
        },
        "oxihelm_db_schema" => {
            let target = match req_str(args, "target") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let conn = match resolve_connection(core, target) {
                Ok(c) => c,
                Err(e) => return err_text(e.to_string()),
            };
            match core.db_schema_tree(&conn.id).await {
                Ok(tree) => ok_text(&serde_json::to_value(tree).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_db_query" => {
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
            if !matches!(
                conn.kind,
                ConnectionKind::Mysql
                    | ConnectionKind::Mariadb
                    | ConnectionKind::Postgres
                    | ConnectionKind::Sqlite
                    | ConnectionKind::Clickhouse
                    | ConnectionKind::Sqlserver
            ) {
                return err_text(format!("连接 `{}` 不支持 SQL 查询接口", conn.name));
            }
            if let Err(blocked) = enforce_mcp_policy(
                core,
                ActionDomain::Sql,
                sql,
                conn.env,
                &conn.name,
                allow_write,
            ) {
                return blocked;
            }
            let database = args
                .get("database")
                .and_then(Value::as_str)
                .map(str::to_string);
            let confirmed = args
                .get("confirmed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let confirm_phrase = args
                .get("confirmPhrase")
                .and_then(Value::as_str)
                .map(str::to_string);
            match core
                .db_execute_query(DbQueryInput {
                    connection_id: conn.id,
                    database,
                    sql: sql.to_string(),
                    confirmed,
                    confirm_phrase,
                })
                .await
            {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_redis_scan" => {
            let target = match req_str(args, "target") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let conn = match resolve_connection(core, target) {
                Ok(c) => c,
                Err(e) => return err_text(e.to_string()),
            };
            let pattern = args
                .get("pattern")
                .and_then(Value::as_str)
                .unwrap_or("*")
                .to_string();
            let count = args
                .get("count")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(50)
                .min(200);
            match core
                .redis_scan_keys(RedisScanInput {
                    connection_id: conn.id,
                    pattern,
                    count,
                    db: None,
                })
                .await
            {
                Ok(entries) => ok_text(&serde_json::to_value(entries).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_redis_exec" => {
            let target = match req_str(args, "target") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let command = match req_str(args, "command") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let conn = match resolve_connection(core, target) {
                Ok(c) => c,
                Err(e) => return err_text(e.to_string()),
            };
            if let Err(blocked) = enforce_mcp_policy(
                core,
                ActionDomain::Redis,
                command,
                conn.env,
                &conn.name,
                allow_write,
            ) {
                return blocked;
            }
            let confirmed = args
                .get("confirmed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let confirm_phrase = args
                .get("confirmPhrase")
                .and_then(Value::as_str)
                .map(str::to_string);
            match core
                .redis_execute_command(RedisCommandInput {
                    connection_id: conn.id,
                    command: command.to_string(),
                    confirmed,
                    confirm_phrase,
                    db: None,
                })
                .await
            {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_ssh_metrics" => {
            let target = match req_str(args, "target") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let conn = match resolve_connection(core, target) {
                Ok(c) => c,
                Err(e) => return err_text(e.to_string()),
            };
            match core.ssh_host_metrics(&conn.id).await {
                Ok(m) => ok_text(&serde_json::to_value(m).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_ssh_exec" => {
            let target = match req_str(args, "target") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let command = match req_str(args, "command") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let conn = match resolve_connection(core, target) {
                Ok(c) => c,
                Err(e) => return err_text(e.to_string()),
            };
            if let Err(blocked) = enforce_mcp_policy(
                core,
                ActionDomain::Shell,
                command,
                conn.env,
                &conn.name,
                allow_write,
            ) {
                return blocked;
            }
            let confirmed = args
                .get("confirmed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let confirm_phrase = args
                .get("confirmPhrase")
                .and_then(Value::as_str)
                .map(str::to_string);
            match core
                .ssh_exec_command(SshExecInput {
                    connection_id: conn.id,
                    command: command.to_string(),
                    confirmed,
                    confirm_phrase,
                })
                .await
            {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_http_request" => {
            let url = match req_str(args, "url") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let method = args
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .trim()
                .to_uppercase();
            let env = parse_env(args.get("env").and_then(Value::as_str));
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let pseudo_cmd = format!("{method} {}", url.trim());
            let target_name = if name.trim().is_empty() {
                url.trim()
            } else {
                name.trim()
            };
            if let Err(blocked) = enforce_mcp_policy(
                core,
                ActionDomain::Http,
                &pseudo_cmd,
                env,
                target_name,
                allow_write,
            ) {
                return blocked;
            }
            let input = HttpRequestInput {
                id: None,
                name,
                method,
                url: url.to_string(),
                headers: parse_headers(args.get("headers")),
                body: args.get("body").and_then(Value::as_str).map(str::to_string),
                timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
                follow_redirects: args
                    .get("followRedirects")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                env,
                confirmed: args
                    .get("confirmed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                confirm_phrase: args
                    .get("confirmPhrase")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };
            match core.http_send_request(input).await {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_test_run_suite" => {
            let url = match req_str(args, "url") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let method = args
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .trim()
                .to_uppercase();
            let env = parse_env(args.get("env").and_then(Value::as_str));
            let suite_name = args
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| format!("MCP 用例套件 - {}", url.trim()));
            let use_ai = args.get("useAi").and_then(Value::as_bool).unwrap_or(false);
            let generated = match core
                .test_generate_cases(GenerateTestCasesInput {
                    name: suite_name.clone(),
                    method,
                    url: url.to_string(),
                    headers: parse_headers(args.get("headers")),
                    body: args.get("body").and_then(Value::as_str).map(str::to_string),
                    sample_response_status: None,
                    sample_response_body: None,
                    use_ai,
                })
                .await
            {
                Ok(g) => g,
                Err(e) => return err_text(e.to_string()),
            };
            let has_write = generated.cases.iter().any(|c| {
                let m = c.method.trim().to_uppercase();
                !matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS")
            });
            let mode_str = if has_write { "WRITE" } else { "READONLY" };
            let first_url = generated
                .cases
                .first()
                .map(|c| c.url.trim())
                .unwrap_or(url.trim());
            let pseudo_cmd = format!(
                "TESTSUITE {mode_str} CASES={} {first_url}",
                generated.cases.len()
            );
            if let Err(blocked) = enforce_mcp_policy(
                core,
                ActionDomain::Http,
                &pseudo_cmd,
                env,
                &suite_name,
                allow_write,
            ) {
                return blocked;
            }
            match core
                .test_run_suite(RunTestSuiteInput {
                    suite_name,
                    cases: generated.cases,
                    timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
                    follow_redirects: args
                        .get("followRedirects")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    env,
                    confirmed: args
                        .get("confirmed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    confirm_phrase: args
                        .get("confirmPhrase")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
                .await
            {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_docker_overview_and_ps" => {
            let include_all = args
                .get("includeAll")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let query = args.get("query").and_then(Value::as_str);
            let overview = match core.docker_overview().await {
                Ok(o) => o,
                Err(e) => return err_text(e.to_string()),
            };
            let containers = match core.docker_list_containers(include_all, query).await {
                Ok(list) => list,
                Err(e) => return err_text(e.to_string()),
            };
            ok_text(&json!({ "overview": overview, "containers": containers }))
        }
        "oxihelm_docker_logs" => {
            let container_id = match req_str(args, "containerId") {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let tail = args
                .get("tail")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(100);
            let timestamps = args
                .get("timestamps")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match core
                .docker_container_logs(DockerContainerLogsInput {
                    container_id: container_id.to_string(),
                    tail,
                    timestamps,
                })
                .await
            {
                Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => err_text(e.to_string()),
            }
        }
        "oxihelm_runtime_environments" => {
            let envs = core.runtime_detect_environments().await;
            ok_text(&serde_json::to_value(envs).unwrap_or(Value::Null))
        }
        unknown => err_text(format!("未知工具：{unknown}")),
    }
}

/// 返回全部 3 个只读 MCP Resource 清单。
pub fn list_resources() -> Vec<Value> {
    vec![
        json!({
            "uri": "oxihelm://overview",
            "name": "OxiHelm 全局概览",
            "description": "应用版本、本地保险库状态与 9 大模块就绪清单",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "oxihelm://connections",
            "name": "已保存连接摘要",
            "description": "保险库中的连接元信息清单（不含任何明文密码或私钥）",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "oxihelm://runtime/environments",
            "name": "本机运行环境巡检",
            "description": "12 类常见开发运行环境与工具链检测结果",
            "mimeType": "application/json"
        }),
    ]
}

/// 读取指定 URI 的只读 MCP Resource。
pub async fn read_resource(core: &OxiHelmCore, uri: &str) -> Result<Value, (i32, String)> {
    let payload = match uri {
        "oxihelm://overview" => {
            let ov = core.overview().map_err(|e| (-32000, e.to_string()))?;
            serde_json::to_value(ov).unwrap_or(Value::Null)
        }
        "oxihelm://connections" => {
            let conns = core
                .list_connections()
                .map_err(|e| (-32000, e.to_string()))?;
            serde_json::to_value(conns).unwrap_or(Value::Null)
        }
        "oxihelm://runtime/environments" => {
            let envs = core.runtime_detect_environments().await;
            serde_json::to_value(envs).unwrap_or(Value::Null)
        }
        _ => return Err((-32002, format!("未找到资源：{uri}"))),
    };
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
    Ok(json!({
        "contents": [{
            "uri": uri,
            "mimeType": "application/json",
            "text": text
        }]
    }))
}
