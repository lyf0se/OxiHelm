use crate::risk::{ActionDomain, RiskAssessment};
use serde::{Deserialize, Serialize};

// ===========================================================================
// BYOK AI 服务商配置与对话共享模型（Phase 1.2）
// ===========================================================================

/// AI 大模型服务商类型（均兼容 OpenAI Chat Completions 接口协议）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderKind {
    /// DeepSeek 官方接口。
    Deepseek,
    /// OpenAI 官方接口。
    Openai,
    /// 通义千问 DashScope 兼容接口。
    Qwen,
    /// 本地 Ollama 离线推理服务（无需 API Key）。
    Ollama,
    /// 自定义 OpenAI 兼容端点。
    Custom,
}

/// 返回给前端展示的 AI 配置脱敏视图（绝不包含明文 API Key）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigView {
    /// 服务商类型。
    pub provider: AiProviderKind,
    /// 接口 Base URL（不含 `/chat/completions` 后缀）。
    pub base_url: String,
    /// 模型标识名（如 `deepseek-chat`）。
    pub model: String,
    /// 采样温度（0.0 ~ 2.0）。
    pub temperature: f32,
    /// 是否已在本地加密保存 API Key。
    pub has_api_key: bool,
    /// 脱敏后的 API Key 掩码（如 `sk-***1234`）。
    pub api_key_masked: Option<String>,
}

/// 保存 AI 服务商配置输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigInput {
    /// 服务商类型。
    pub provider: AiProviderKind,
    /// Base URL。
    pub base_url: String,
    /// 模型标识。
    pub model: String,
    /// 采样温度。
    pub temperature: f32,
    /// 可选 API Key：`None` 表示保留原有加密 Key，`Some("")` 允许清空（如切换至 Ollama）。
    pub api_key: Option<String>,
}

/// 单条 AI 对话消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    /// 角色（`user` / `assistant` / `system`）。
    pub role: String,
    /// 消息正文。
    pub content: String,
}

/// 发起 AI 对话请求输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatInput {
    /// 历史对话上下文。
    pub messages: Vec<AiChatMessage>,
    /// 可选关联连接 ID（内核自动注入脱敏元数据，绝不传递密码与私钥）。
    pub connection_id: Option<String>,
    /// 可选补充上下文（如报错日志摘要或执行结果）。
    pub extra_context: Option<String>,
}

/// 从 AI 回复中自动提取并经本地风控定级的可执行操作建议。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSuggestedAction {
    /// 对应操作领域（sql / shell / redis / http）。
    pub domain: ActionDomain,
    /// 建议执行的完整命令文本。
    pub command: String,
    /// Rust 本地风控引擎预评估结果。
    pub assessment: RiskAssessment,
}

/// AI 对话返回结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatReply {
    /// 大模型完整回复正文（Markdown）。
    pub reply: String,
    /// 可选推理/思考过程正文（兼容 DeepSeek R1 等推理模型）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// 实际响应的模型名。
    pub model: String,
    /// 请求总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 自动解析出的可执行建议命令列表（每条均已附带 L0/L1/L2 风控等级）。
    pub actions: Vec<AiSuggestedAction>,
}

/// AI 对话流式输出增量事件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatStreamChunk {
    /// 本次流式对话唯一标识。
    pub stream_id: String,
    /// 事件类型：`delta`（正文增量）或 `reasoning`（思考过程增量）。
    pub kind: String,
    /// 本次增量文本片段。
    pub text: String,
    /// 可选服务端返回的实际模型名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}
