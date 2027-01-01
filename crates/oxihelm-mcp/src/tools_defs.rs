//! 非数据库类 MCP 工具 JSON Schema 定义（与处理器分离，保持单文件精简）。

use serde_json::{json, Value};

/// 返回 12 个非数据库工具定义（JSON Schema 与 annotations）。
pub(crate) fn tool_definitions() -> Vec<Value> {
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
            "description": "列出保险库中已保存的连接摘要（绝不返回密码或私钥；受 --scope 作用域过滤）",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true, "destructiveHint": false }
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

