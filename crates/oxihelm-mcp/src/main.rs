//! OxiHelm（锈舵）内置本地 stdio MCP Server 入口。
//!
//! 严格遵循行分隔 JSON-RPC 2.0 stdio 协议：
//! - `stdout` 仅输出单行紧凑 JSON + `\n` 并立即 `flush()`，严禁混入任何日志；
//! - 所有启动说明与诊断错误均写入 `stderr`；
//! - 默认运行于只读安全模式，除非显式传入 `--allow-write`。

mod policy;
mod sql_scope_ast;
mod sql_scope_guard;
mod tools;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use oxihelm_core::OxiHelmCore;
use policy::{ConfirmPolicy, McpPolicy};
use serde_json::{json, Value};
use tokio::io::{stdin, stdout, AsyncBufReadExt, AsyncWriteExt, BufReader};

/// 支持协商的 MCP 协议版本列表（最新优先）。
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

/// OxiHelm（锈舵）内置本地 stdio MCP Server。
#[derive(Debug, Parser)]
#[command(
    name = "oxihelm-mcp",
    version,
    about = "OxiHelm（锈舵）内置本地 stdio MCP Server（默认只读安全模式）",
    long_about = "通过标准输入输出（stdio）向 Claude Desktop、Cursor、Antigravity 等外部 AI 工具提供只读优先的 OxiHelm 工具与资源访问能力，共享本地零知识加密保险库与三级风控引擎。"
)]
struct Args {
    /// 指定本地数据目录（默认优先便携模式 ./oxihelm-data，否则使用系统应用数据目录）。
    #[arg(long, env = "OXIHELM_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// 保险库主密码（推荐通过环境变量 OXIHELM_VAULT_PASSWORD 传入，避免留在命令行参数中）。
    #[arg(long, env = "OXIHELM_VAULT_PASSWORD", hide_env_values = true)]
    password: Option<String>,

    /// 显式开启写操作与变更工具放行（默认关闭；即便开启仍须通过服务端 L1/L2 风控校验）。
    #[arg(long, default_value_t = false)]
    allow_write: bool,

    /// 确认策略：high-risk（默认，L1 需 confirmed=true、L2 需 confirmed + confirmPhrase）、
    /// off（--allow-write 下 L1 自动确认，L2 仍须显式 confirmed + confirmPhrase）、
    /// full（所有非只读操作均须 confirmed=true 与非空 confirmPhrase）。
    #[arg(long = "confirm-policy", value_enum, default_value = "high-risk")]
    confirm_policy: ConfirmPolicy,

    /// 作用域限权（可重复传入多个 `--scope`，每条参数为一条规则）：`<目标匹配>[/<库名 glob>]`；
    /// 目标匹配支持 `*`、`name:<glob>`、`id:<glob>`、`kind:<k1,k2>`、`env:<e1,e2>`、`group:<g1,g2>`
    /// （group 可用 relational / embedded / analytics / cache / document / ssh / remote / sql / db / network）或精确连接名。
    /// 未指定时允许全部连接。
    #[arg(long = "scope", value_name = "SPEC")]
    scope: Vec<String>,

    /// 只读查询超时（毫秒；0 表示不设限，默认 60000；超时后向服务端发送取消请求）。
    #[arg(long = "read-timeout-ms", env = "OXIHELM_READ_TIMEOUT_MS")]
    read_timeout_ms: Option<u64>,

    /// 写操作超时（毫秒；0 表示不设限，默认 0；设限时超时仅停止等待、不取消服务端执行）。
    #[arg(long = "write-timeout-ms", env = "OXIHELM_WRITE_TIMEOUT_MS")]
    write_timeout_ms: Option<u64>,
}

/// 写入单行紧凑 JSON-RPC 2.0 响应并立即刷新。
async fn write_json_line(out: &mut tokio::io::Stdout, value: &Value) -> std::io::Result<()> {
    let encoded = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    out.write_all(encoded.as_bytes()).await?;
    out.write_all(b"\n").await?;
    out.flush().await
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn rpc_err(id: Value, code: i32, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into()
        }
    })
}

#[tokio::main]
async fn main() -> ExitCode {
    let args = Args::parse();

    if let Err(e) = oxihelm_core::statement_timeout::apply_overrides(
        args.read_timeout_ms,
        args.write_timeout_ms,
    ) {
        eprintln!("OxiHelm MCP 启动失败：{e}");
        return ExitCode::from(2);
    }

    let core = match args.data_dir.as_ref() {
        Some(dir) => OxiHelmCore::open_at(dir),
        None => OxiHelmCore::open_default(),
    };
    let core = match core {
        Ok(c) => c,
        Err(e) => {
            eprintln!("OxiHelm MCP 启动失败：无法打开内核：{e}");
            return ExitCode::from(1);
        }
    };

    // 若保险库已初始化且提供了主密码则启动时自动解锁；密码错误直接退出
    match core.vault_status() {
        Ok(status) if status.initialized => {
            if let Some(pw) = args.password.as_deref().filter(|s| !s.is_empty()) {
                if let Err(e) = core.vault_unlock(pw) {
                    eprintln!("OxiHelm MCP 启动失败：保险库解锁失败：{e}");
                    return ExitCode::from(1);
                }
            }
        }
        Ok(_) => {}
        Err(e) => {
            eprintln!("OxiHelm MCP 启动失败：无法读取保险库状态：{e}");
            return ExitCode::from(1);
        }
    }

    let policy = match McpPolicy::parse(args.allow_write, args.confirm_policy, &args.scope) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("OxiHelm MCP 启动失败：{e}");
            return ExitCode::from(1);
        }
    };

    eprintln!(
        "OxiHelm MCP Server 已就绪（模式：{}，确认策略：{}，作用域：{}）",
        if args.allow_write {
            "受控读写（仍受 L1/L2 风控校验）"
        } else {
            "默认只读安全模式"
        },
        policy.confirm_policy.as_str(),
        if policy.has_scope() {
            format!("{} 条规则", policy.scopes.len())
        } else {
            "未限制（全部连接）".to_string()
        }
    );

    let mut reader = BufReader::new(stdin()).lines();
    let mut out = stdout();

    while let Ok(Some(line)) = reader.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = rpc_err(Value::Null, -32700, format!("JSON 解析失败: {e}"));
                if write_json_line(&mut out, &err).await.is_err() {
                    break;
                }
                continue;
            }
        };

        let id = req.get("id").cloned();
        let Some(method) = req.get("method").and_then(Value::as_str) else {
            if let Some(req_id) = id {
                let err = rpc_err(req_id, -32600, "无效的 JSON-RPC 请求：缺少 method");
                if write_json_line(&mut out, &err).await.is_err() {
                    break;
                }
            }
            continue;
        };

        let params = req.get("params").unwrap_or(&Value::Null);

        // 通知类消息（无 id 或 notifications/*）绝不回包
        if id.is_none() || method.starts_with("notifications/") {
            continue;
        }
        let req_id = id.unwrap_or(Value::Null);

        let response = match method {
            "initialize" => {
                let requested = params
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let protocol_version = SUPPORTED_PROTOCOL_VERSIONS
                    .iter()
                    .copied()
                    .find(|v| *v == requested)
                    .unwrap_or("2025-03-26");
                rpc_ok(
                    req_id,
                    json!({
                        "protocolVersion": protocol_version,
                        "capabilities": {
                            "tools": { "listChanged": false },
                            "resources": { "subscribe": false, "listChanged": false }
                        },
                        "serverInfo": {
                            "name": "oxihelm-mcp",
                            "version": env!("CARGO_PKG_VERSION")
                        },
                        "instructions": "OxiHelm（锈舵）本地 MCP Server 默认运行于只读安全模式；任何变更或高危操作须由用户显式以 --allow-write 启动并附带确认参数。"
                    }),
                )
            }
            "ping" => rpc_ok(req_id, json!({})),
            "tools/list" => rpc_ok(req_id, json!({ "tools": tools::list_tools() })),
            "tools/call" => match params.get("name").and_then(Value::as_str) {
                Some(tool_name) => {
                    let tool_args = params.get("arguments").unwrap_or(&Value::Null);
                    let result = tools::call_tool(&core, tool_name, tool_args, &policy).await;
                    rpc_ok(req_id, result)
                }
                None => rpc_err(req_id, -32602, "缺少工具名称参数 `params.name`"),
            },
            "resources/list" => rpc_ok(req_id, json!({ "resources": tools::list_resources() })),
            "resources/read" => match params.get("uri").and_then(Value::as_str) {
                Some(uri) => match tools::read_resource(&core, uri, &policy).await {
                    Ok(res) => rpc_ok(req_id, res),
                    Err((code, msg)) => rpc_err(req_id, code, msg),
                },
                None => rpc_err(req_id, -32602, "缺少资源 URI 参数 `params.uri`"),
            },
            unknown => rpc_err(req_id, -32601, format!("不支持的 MCP 方法：{unknown}")),
        };

        if write_json_line(&mut out, &response).await.is_err() {
            break;
        }
    }

    ExitCode::from(0)
}
