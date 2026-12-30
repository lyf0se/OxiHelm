use crate::risk::RiskLevel;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

// ===========================================================================
// E2EE 加密保险库备份/恢复（.oxhvault）与内置 MCP Server 共享模型（Phase 3.3）
// ===========================================================================

/// `.oxhvault` 加密备份导入模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultImportMode {
    /// 合并导入：按 ID 覆盖或新增，保留本机其他现有记录。
    Merge,
    /// 覆盖恢复：事务性清空现有连接/请求/AI/2FA 记录后全量导入（保留本机主密码）。
    Replace,
}

/// 导出 E2EE `.oxhvault` 加密备份文件的返回摘要与内容。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportResult {
    /// 完整的 `.oxhvault` JSON 密文信封文本（绝不含明文凭证）。
    pub bundle_json: String,
    /// 导出时间（UTC）。
    pub exported_at: DateTime<Utc>,
    /// 导出的连接配置数量。
    pub connections_count: usize,
    /// 导出的 HTTP API 请求数量。
    pub http_requests_count: usize,
    /// 导出的 2FA TOTP 账号数量。
    pub totp_count: usize,
    /// 是否包含已配置的 BYOK AI 参数。
    pub has_ai_config: bool,
}

/// 导入 E2EE `.oxhvault` 加密备份的输入参数（受服务端 L1/L2 风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultImportInput {
    /// `.oxhvault` JSON 密文信封文本。
    pub bundle_json: String,
    /// 导出时设置的独立备份加密口令。
    pub backup_password: String,
    /// 导入模式（`merge` 为 L1，`replace` 为 L2 需输入口令 `REPLACE_VAULT`）。
    pub mode: VaultImportMode,
    /// 用户是否已完成风控确认。
    pub confirmed: bool,
    /// L2 覆盖恢复确认口令（须为 `REPLACE_VAULT`）。
    pub confirm_phrase: Option<String>,
}

/// 导入 `.oxhvault` 备份后的统计结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultImportResult {
    /// 本次执行的导入模式。
    pub mode: VaultImportMode,
    /// 成功导入的连接数量。
    pub connections_imported: usize,
    /// 成功导入的 HTTP 请求数量。
    pub http_requests_imported: usize,
    /// 成功导入的 2FA TOTP 数量。
    pub totp_imported: usize,
    /// 是否导入了 AI 配置。
    pub ai_config_imported: bool,
}

/// 单个内置 MCP 工具的元数据摘要（供设置页展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolBrief {
    /// 工具标识符。
    pub name: String,
    /// 中文能力说明。
    pub description: String,
    /// 在默认只读安全模式下是否直接放行。
    pub read_only: bool,
}

/// 内置本地 stdio MCP Server 接入配置信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientConfigInfo {
    /// MCP 服务二进制名称（`oxihelm-mcp`）。
    pub binary_name: String,
    /// 当前绑定的本地保险库数据目录。
    pub data_dir: String,
    /// 默认是否运行于只读安全模式。
    pub default_read_only: bool,
    /// 可直接粘贴至 Claude Desktop / Cursor / Antigravity 的 `mcpServers` JSON 片段。
    pub config_json: String,
    /// 已注册的全部 MCP 工具清单。
    pub tools: Vec<McpToolBrief>,
}

// ===========================================================================
// 主密码轮换与本地安全审计日志共享模型（Phase 3.4）
// ===========================================================================

/// 修改保险库主密码的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangePasswordInput {
    /// 当前主密码（服务端重新派生校验，防未授权修改）。
    pub old_password: String,
    /// 新主密码（至少 6 位，且不可与原主密码相同）。
    pub new_password: String,
}

/// 本地安全审计日志条目（敏感参数已完成脱敏，仅解锁状态下可读）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogEntry {
    /// 自增日志 ID。
    pub id: i64,
    /// 记录时间（UTC）。
    pub timestamp: DateTime<Utc>,
    /// 操作领域（如 `sql` / `shell` / `redis` / `http` / `vault`）。
    pub domain: String,
    /// 目标名称（如连接名、容器名、`REPLACE_VAULT`）。
    pub target: String,
    /// 命中的风控等级。
    pub risk_level: RiskLevel,
    /// 脱敏且截断至最多 200 字符的命令摘要。
    pub command_preview: String,
    /// 是否放行执行（`false` 表示被风控拦截）。
    pub allowed: bool,
    /// 结果说明信息。
    pub message: String,
}
