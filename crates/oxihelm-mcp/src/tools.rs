//! OxiHelm MCP Server 工具清单、调用分发与只读资源入口。
//!
//! 模块划分（保持单文件精简，遵循 anti-god-file 纪律）：
//! - [`tools_common`]：连接解析、响应封装、参数解析与作用域校验；
//! - [`tools_db`]：数据库只读 / 受控读写工具（表结构、对象元数据、EXPLAIN、文档、血缘、SQL 查询）；
//! - [`tools_rest`]：概览、风控预检、连接列表、Redis、SSH、HTTP、测试套件、Docker、运行环境；
//! - 本文件：汇总工具定义、按名称分发与 MCP Resource 读取。
//!
//! 安全原则：
//! - 绝不暴露任何读取明文密码、SSH 私钥、API Key、TOTP 密钥/口令或 `.oxhvault` 明文的工具或资源；
//! - 默认只读模式下，任何 L1/L2 操作均被策略守卫直接拦截，并返回中文原因与 `RiskAssessment`；
//! - `--scope` 可按连接分组 / 库路径限权；即使以 `--allow-write` 启动，仍须经过 `OxiHelmCore`
//!   服务端 `enforce_risk_guard` 的二次校验。

#[path = "tools_common.rs"]
mod tools_common;
#[path = "tools_db.rs"]
mod tools_db;
#[path = "tools_defs.rs"]
mod tools_defs;
#[path = "tools_rest.rs"]
mod tools_rest;

use oxihelm_core::OxiHelmCore;
use serde_json::{json, Value};

use crate::policy::McpPolicy;

/// 返回全部内置 MCP 工具定义（12 个非数据库工具 + 7 个数据库工具，含 JSON Schema 与 `annotations`）。
pub fn list_tools() -> Vec<Value> {
    let mut tools = tools_defs::tool_definitions();
    tools.extend(tools_db::tool_definitions());
    tools
}

/// 分发执行指定 MCP 工具调用（先做作用域与确认策略校验，再调用共享内核）。
pub async fn call_tool(core: &OxiHelmCore, name: &str, args: &Value, policy: &McpPolicy) -> Value {
    if let Some(resp) = tools_db::dispatch(core, name, args, policy).await {
        return resp;
    }
    if let Some(resp) = tools_rest::dispatch(core, name, args, policy).await {
        return resp;
    }
    tools_common::err_text(format!("未知工具：{name}"))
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

/// 读取指定 URI 的只读 MCP Resource（`oxihelm://connections` 同样受 `--scope` 作用域过滤）。
pub async fn read_resource(
    core: &OxiHelmCore,
    uri: &str,
    policy: &McpPolicy,
) -> Result<Value, (i32, String)> {
    let payload = match uri {
        "oxihelm://overview" => {
            let ov = core.overview().map_err(|e| (-32000, e.to_string()))?;
            serde_json::to_value(ov).unwrap_or(Value::Null)
        }
        "oxihelm://connections" => {
            let conns: Vec<_> = core
                .list_connections()
                .map_err(|e| (-32000, e.to_string()))?
                .into_iter()
                .filter(|c| policy.connection_allowed(c))
                .collect();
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
