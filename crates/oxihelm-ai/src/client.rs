//! BYOK（自带 API Key）大模型对话客户端与可执行建议提取器。
//!
//! 兼容 OpenAI Chat Completions 协议（覆盖 DeepSeek / OpenAI / 通义千问 / Ollama 本地离线模型 / 自定义网关）。

use std::time::{Duration, Instant};

use oxihelm_types::{
    ActionDomain, AiChatInput, AiChatReply, AiConfigView, AiProviderKind, AiSuggestedAction,
    EnvironmentTag, OxiError, OxiResult, RiskAssessInput,
};
use serde::{Deserialize, Serialize};

use crate::assess_command_risk;

/// 对话请求超时时间（兼容推理模型思考耗时）。
const CHAT_TIMEOUT: Duration = Duration::from_secs(60);
/// 连通性测试超时时间。
const TEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Serialize)]
struct OpenAiChatRequest {
    model: String,
    messages: Vec<OpenAiMessage>,
    temperature: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
}

#[derive(Serialize, Deserialize)]
struct OpenAiMessage {
    role: String,
    content: String,
}

#[derive(Deserialize)]
struct OpenAiChatResponse {
    model: Option<String>,
    choices: Vec<OpenAiChoice>,
}

#[derive(Deserialize)]
struct OpenAiChoice {
    message: OpenAiMessage,
}

/// 发起一次 BYOK 大模型对话，并自动提取回复中的可执行代码块与本地风控评级。
pub async fn chat_completion(
    config: &AiConfigView,
    api_key: Option<&str>,
    input: &AiChatInput,
    target_env: EnvironmentTag,
    target_name: &str,
    context_summary: Option<&str>,
) -> OxiResult<AiChatReply> {
    if !matches!(config.provider, AiProviderKind::Ollama)
        && api_key.map(str::trim).unwrap_or("").is_empty()
    {
        return Err(OxiError::Validation(
            "尚未配置 AI API Key，请前往「设置」页填写或切换为本地 Ollama".to_string(),
        ));
    }

    let endpoint = build_chat_endpoint(&config.base_url);
    let mut messages = Vec::with_capacity(input.messages.len() + 1);
    messages.push(OpenAiMessage {
        role: "system".to_string(),
        content: build_system_prompt(
            target_env,
            target_name,
            context_summary,
            input.extra_context.as_deref(),
        ),
    });
    for msg in &input.messages {
        let role = match msg.role.as_str() {
            "user" | "assistant" | "system" => msg.role.clone(),
            _ => "user".to_string(),
        };
        messages.push(OpenAiMessage {
            role,
            content: msg.content.clone(),
        });
    }

    let payload = OpenAiChatRequest {
        model: config.model.clone(),
        messages,
        temperature: config.temperature.clamp(0.0, 2.0),
        max_tokens: None,
    };

    let client = reqwest::Client::builder()
        .timeout(CHAT_TIMEOUT)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 AI HTTP 客户端失败: {e}")))?;

    let mut req = client.post(&endpoint).json(&payload);
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let start = Instant::now();
    let resp = req
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("请求 AI 接口失败 ({endpoint}): {e}")))?;

    let status = resp.status();
    let raw_text = resp
        .text()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 AI 响应失败: {e}")))?;
    if !status.is_success() {
        let preview: String = raw_text.chars().take(240).collect();
        return Err(OxiError::Execution(format!(
            "AI 服务返回异常状态 {status}: {preview}"
        )));
    }

    let parsed: OpenAiChatResponse = serde_json::from_str(&raw_text)
        .map_err(|e| OxiError::Execution(format!("解析 AI 响应 JSON 失败: {e}")))?;
    let reply_text = parsed
        .choices
        .into_iter()
        .next()
        .map(|c| c.message.content)
        .unwrap_or_default();
    let model_name = parsed.model.unwrap_or_else(|| config.model.clone());
    let actions = extract_suggested_actions(&reply_text, target_env, target_name);

    Ok(AiChatReply {
        reply: reply_text,
        model: model_name,
        elapsed_ms: start.elapsed().as_millis() as u64,
        actions,
    })
}

/// 测试 AI 服务商连通性与 API Key 是否有效。
pub async fn test_provider_connection(
    config: &AiConfigView,
    api_key: Option<&str>,
) -> OxiResult<String> {
    if !matches!(config.provider, AiProviderKind::Ollama)
        && api_key.map(str::trim).unwrap_or("").is_empty()
    {
        return Err(OxiError::Validation(
            "当前服务商需要 API Key，请先填写并保存".to_string(),
        ));
    }

    let endpoint = build_chat_endpoint(&config.base_url);
    let payload = OpenAiChatRequest {
        model: config.model.clone(),
        messages: vec![OpenAiMessage {
            role: "user".to_string(),
            content: "请仅回复 OK".to_string(),
        }],
        temperature: 0.0,
        max_tokens: Some(16),
    };

    let client = reqwest::Client::builder()
        .timeout(TEST_TIMEOUT)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化测试客户端失败: {e}")))?;

    let mut req = client.post(&endpoint).json(&payload);
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let start = Instant::now();
    let resp = req
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("连接 AI 接口失败 ({endpoint}): {e}")))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = body.chars().take(200).collect();
        return Err(OxiError::Execution(format!(
            "AI 接口校验失败 ({status}): {preview}"
        )));
    }
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(format!(
        "连接成功！模型 {} 可用（耗时 {} ms）",
        config.model, elapsed_ms
    ))
}

fn build_chat_endpoint(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

fn build_system_prompt(
    env: EnvironmentTag,
    target_name: &str,
    context_summary: Option<&str>,
    extra_context: Option<&str>,
) -> String {
    let mut prompt = format!(
        "你是 OxiHelm（锈舵）内置的研发运维安全助手，回答简洁专业，统一使用中文。\n\
         当前目标名称：{target_name}，环境级别：{env:?}。\n\
         输出建议操作时，请将可执行命令单独放入标准 Markdown 代码块并标注准确语言：\n\
         - 数据库 SQL 使用 ```sql\n\
         - 服务器 Shell 使用 ```bash\n\
         - Redis 命令使用 ```redis\n\
         - HTTP 请求使用 ```http\n\
         切勿将多条无关高危命令混入同一代码块；查询语句请尽量附带 LIMIT 以保护数据库。"
    );
    if let Some(ctx) = context_summary.filter(|s| !s.trim().is_empty()) {
        prompt.push_str("\n\n当前关联连接（已脱敏，不含密码/私钥）：\n");
        prompt.push_str(ctx.trim());
    }
    if let Some(extra) = extra_context.filter(|s| !s.trim().is_empty()) {
        prompt.push_str("\n\n附加上下文（执行输出或日志摘要）：\n");
        prompt.push_str(&extra.chars().take(4000).collect::<String>());
    }
    prompt
}

/// 从 Markdown 回复中提取所有可执行代码块，并逐条经 Rust 本地风控引擎评级。
pub fn extract_suggested_actions(
    markdown: &str,
    env: EnvironmentTag,
    target_name: &str,
) -> Vec<AiSuggestedAction> {
    let mut actions = Vec::new();
    let mut current_lang: Option<String> = None;
    let mut buf: Vec<&str> = Vec::new();

    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(lang) = current_lang.as_deref() {
            if trimmed.starts_with("```") {
                let cmd = buf.join("\n").trim().to_string();
                if !cmd.is_empty() {
                    if let Some(domain) = map_fence_lang_to_domain(lang) {
                        let assessment = assess_command_risk(&RiskAssessInput {
                            domain,
                            command: cmd.clone(),
                            env,
                            target_name: target_name.to_string(),
                        });
                        actions.push(AiSuggestedAction {
                            domain,
                            command: cmd,
                            assessment,
                        });
                    }
                }
                current_lang = None;
                buf.clear();
            } else {
                buf.push(line);
            }
        } else if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.split_whitespace().next().unwrap_or("").to_lowercase();
            current_lang = Some(lang);
            buf.clear();
        }
    }
    actions
}

fn map_fence_lang_to_domain(lang: &str) -> Option<ActionDomain> {
    match lang {
        "sql" | "mysql" | "sqlite" | "postgres" | "postgresql" => Some(ActionDomain::Sql),
        "bash" | "sh" | "shell" | "zsh" => Some(ActionDomain::Shell),
        "redis" => Some(ActionDomain::Redis),
        "http" => Some(ActionDomain::Http),
        _ => None,
    }
}
