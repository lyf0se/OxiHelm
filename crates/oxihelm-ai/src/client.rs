//! BYOK（自带 API Key）大模型对话客户端与可执行建议提取器。
//!
//! 兼容 OpenAI Chat Completions 协议（覆盖 DeepSeek / OpenAI / 通义千问 / Ollama 本地离线模型 / 自定义网关）。

use std::time::{Duration, Instant};

use oxihelm_types::{
    ActionDomain, AiChatInput, AiChatReply, AiConfigView, AiProviderKind, AiSuggestedAction,
    ApiTestCase, EnvironmentTag, GenerateTestCasesInput, GenerateTestCasesResult, HttpHeader,
    OxiError, OxiResult, RiskAssessInput, TestAssertion, TestCaseCategory,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::assess_command_risk;

/// 对话请求超时时间（兼容推理模型思考耗时）。
const CHAT_TIMEOUT: Duration = Duration::from_secs(60);
/// 流式连接建立超时时间。
const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// 流式单块读取超时时间（避免长回复误触发整段超时）。
const STREAM_CHUNK_TIMEOUT: Duration = Duration::from_secs(90);
/// 连通性测试超时时间。
const TEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Serialize)]
struct OpenAiChatRequest {
    model: String,
    messages: Vec<OpenAiMessage>,
    temperature: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
}

#[derive(Serialize, Deserialize)]
struct OpenAiMessage {
    role: String,
    content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_content: Option<String>,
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

#[derive(Deserialize)]
struct OpenAiStreamChunk {
    model: Option<String>,
    #[serde(default)]
    choices: Vec<OpenAiStreamChoice>,
}

#[derive(Deserialize)]
struct OpenAiStreamChoice {
    #[serde(default)]
    delta: OpenAiStreamDelta,
}

#[derive(Default, Deserialize)]
struct OpenAiStreamDelta {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    reasoning_content: Option<String>,
}

/// 单行 SSE 解析结果。
#[derive(Debug, PartialEq, Eq)]
enum ParsedSseLine {
    /// 空行、注释行、非 data 行或无法识别的容错忽略项。
    Ignore,
    /// 收到 `[DONE]` 结束标记。
    Done,
    /// 解析出的正文或推理增量。
    Chunk {
        model: Option<String>,
        content: Option<String>,
        reasoning: Option<String>,
    },
}

/// 解析单行 SSE 文本（已去除行尾 `\r\n`）。
fn parse_sse_data_line(line: &str) -> ParsedSseLine {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return ParsedSseLine::Ignore;
    }
    let Some(data) = trimmed.strip_prefix("data:") else {
        return ParsedSseLine::Ignore;
    };
    let data = data.trim();
    if data.is_empty() {
        return ParsedSseLine::Ignore;
    }
    if data == "[DONE]" {
        return ParsedSseLine::Done;
    }
    let Ok(chunk) = serde_json::from_str::<OpenAiStreamChunk>(data) else {
        return ParsedSseLine::Ignore;
    };
    let (content, reasoning) = chunk
        .choices
        .into_iter()
        .next()
        .map(|c| (c.delta.content, c.delta.reasoning_content))
        .unwrap_or((None, None));
    if content.as_deref().unwrap_or("").is_empty()
        && reasoning.as_deref().unwrap_or("").is_empty()
        && chunk.model.is_none()
    {
        return ParsedSseLine::Ignore;
    }
    ParsedSseLine::Chunk {
        model: chunk.model,
        content,
        reasoning,
    }
}

/// 等待外部取消信号变为 `true`（若未传接收器则永不触发）。
async fn wait_stream_cancel(cancel_rx: &mut Option<tokio::sync::watch::Receiver<bool>>) {
    match cancel_rx {
        Some(rx) => {
            if *rx.borrow() {
                return;
            }
            while rx.changed().await.is_ok() {
                if *rx.borrow() {
                    return;
                }
            }
            std::future::pending::<()>().await;
        }
        None => {
            std::future::pending::<()>().await;
        }
    }
}

/// 组装 OpenAI 兼容对话请求消息列表（含系统风控提示词与脱敏上下文）。
fn build_chat_messages(
    input: &AiChatInput,
    target_env: EnvironmentTag,
    target_name: &str,
    context_summary: Option<&str>,
) -> Vec<OpenAiMessage> {
    let mut messages = Vec::with_capacity(input.messages.len() + 1);
    messages.push(OpenAiMessage {
        role: "system".to_string(),
        content: build_system_prompt(
            target_env,
            target_name,
            context_summary,
            input.extra_context.as_deref(),
        ),
        reasoning_content: None,
    });
    for msg in &input.messages {
        let role = match msg.role.as_str() {
            "user" | "assistant" | "system" => msg.role.clone(),
            _ => "user".to_string(),
        };
        messages.push(OpenAiMessage {
            role,
            content: msg.content.clone(),
            reasoning_content: None,
        });
    }
    messages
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
    let messages = build_chat_messages(input, target_env, target_name, context_summary);

    let payload = OpenAiChatRequest {
        model: config.model.clone(),
        messages,
        temperature: config.temperature.clamp(0.0, 2.0),
        max_tokens: None,
        stream: None,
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
    let (reply_text, reasoning) = parsed
        .choices
        .into_iter()
        .next()
        .map(|c| {
            let reason = c.message.reasoning_content.filter(|s| !s.trim().is_empty());
            (c.message.content, reason)
        })
        .unwrap_or_default();
    let model_name = parsed.model.unwrap_or_else(|| config.model.clone());
    let actions = extract_suggested_actions(&reply_text, target_env, target_name);

    Ok(AiChatReply {
        reply: reply_text,
        reasoning,
        model: model_name,
        elapsed_ms: start.elapsed().as_millis() as u64,
        actions,
    })
}

/// 发起一次 SSE 流式 BYOK 大模型对话；兼容非流式 JSON 网关降级与即时取消保留已输出正文。
#[allow(clippy::too_many_arguments)]
pub async fn chat_completion_stream<F>(
    config: &AiConfigView,
    api_key: Option<&str>,
    input: &AiChatInput,
    target_env: EnvironmentTag,
    target_name: &str,
    context_summary: Option<&str>,
    mut cancel_rx: Option<tokio::sync::watch::Receiver<bool>>,
    mut on_chunk: F,
) -> OxiResult<AiChatReply>
where
    F: FnMut(&str, &str, Option<&str>),
{
    if !matches!(config.provider, AiProviderKind::Ollama)
        && api_key.map(str::trim).unwrap_or("").is_empty()
    {
        return Err(OxiError::Validation(
            "尚未配置 AI API Key，请前往「设置」页填写或切换为本地 Ollama".to_string(),
        ));
    }

    let endpoint = build_chat_endpoint(&config.base_url);
    let messages = build_chat_messages(input, target_env, target_name, context_summary);
    let payload = OpenAiChatRequest {
        model: config.model.clone(),
        messages,
        temperature: config.temperature.clamp(0.0, 2.0),
        max_tokens: None,
        stream: Some(true),
    };

    let client = reqwest::Client::builder()
        .connect_timeout(STREAM_CONNECT_TIMEOUT)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 AI HTTP 客户端失败: {e}")))?;

    let mut req = client
        .post(&endpoint)
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .json(&payload);
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let start = Instant::now();
    let mut model_name = config.model.clone();
    let mut full_reply = String::new();
    let mut full_reasoning = String::new();

    let send_res = tokio::select! {
        _ = wait_stream_cancel(&mut cancel_rx) => {
            return Ok(AiChatReply {
                reply: full_reply,
                reasoning: None,
                model: model_name,
                elapsed_ms: start.elapsed().as_millis() as u64,
                actions: Vec::new(),
            });
        }
        res = req.send() => res,
    };

    let mut resp = send_res
        .map_err(|e| OxiError::Execution(format!("请求 AI 流式接口失败 ({endpoint}): {e}")))?;
    let status = resp.status();
    if !status.is_success() {
        let raw_text = resp.text().await.unwrap_or_default();
        let preview: String = raw_text.chars().take(240).collect();
        return Err(OxiError::Execution(format!(
            "AI 服务返回异常状态 {status}: {preview}"
        )));
    }

    // 兼容忽略 stream=true 直接返回整段 JSON 的第三方网关
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("application/json") && !content_type.contains("text/event-stream") {
        let raw_text = resp
            .text()
            .await
            .map_err(|e| OxiError::Execution(format!("读取 AI 响应失败: {e}")))?;
        let parsed: OpenAiChatResponse = serde_json::from_str(&raw_text)
            .map_err(|e| OxiError::Execution(format!("解析 AI 响应 JSON 失败: {e}")))?;
        if let Some(m) = parsed.model.filter(|s| !s.trim().is_empty()) {
            model_name = m;
        }
        let (reply_text, reasoning) = parsed
            .choices
            .into_iter()
            .next()
            .map(|c| {
                let reason = c.message.reasoning_content.filter(|s| !s.trim().is_empty());
                (c.message.content, reason)
            })
            .unwrap_or_default();
        if let Some(r) = reasoning.as_deref() {
            on_chunk("reasoning", r, Some(&model_name));
        }
        if !reply_text.is_empty() {
            on_chunk("delta", &reply_text, Some(&model_name));
        }
        let actions = extract_suggested_actions(&reply_text, target_env, target_name);
        return Ok(AiChatReply {
            reply: reply_text,
            reasoning,
            model: model_name,
            elapsed_ms: start.elapsed().as_millis() as u64,
            actions,
        });
    }

    // 使用字节级行缓冲，防止多字节 UTF-8 中文在 TCP 分片边界被截断为乱码
    let mut raw_buf: Vec<u8> = Vec::new();
    let mut done = false;
    while !done {
        let chunk_res = tokio::select! {
            _ = wait_stream_cancel(&mut cancel_rx) => {
                break;
            }
            res = tokio::time::timeout(STREAM_CHUNK_TIMEOUT, resp.chunk()) => res,
        };
        let chunk = match chunk_res {
            Ok(Ok(Some(bytes))) => bytes,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => {
                return Err(OxiError::Execution(format!("读取 AI 流式数据失败: {e}")));
            }
            Err(_) => {
                return Err(OxiError::Execution(
                    "读取 AI 流式响应超时（90 秒无新数据）".to_string(),
                ));
            }
        };

        raw_buf.extend_from_slice(&chunk);
        while let Some(pos) = raw_buf.iter().position(|&b| b == b'\n') {
            let mut line_bytes: Vec<u8> = raw_buf.drain(..=pos).collect();
            if line_bytes.last() == Some(&b'\n') {
                line_bytes.pop();
            }
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes);
            match parse_sse_data_line(&line) {
                ParsedSseLine::Ignore => {}
                ParsedSseLine::Done => {
                    done = true;
                    break;
                }
                ParsedSseLine::Chunk {
                    model,
                    content,
                    reasoning,
                } => {
                    if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
                        model_name = m;
                    }
                    if let Some(r) = reasoning.filter(|s| !s.is_empty()) {
                        full_reasoning.push_str(&r);
                        on_chunk("reasoning", &r, Some(&model_name));
                    }
                    if let Some(c) = content.filter(|s| !s.is_empty()) {
                        full_reply.push_str(&c);
                        on_chunk("delta", &c, Some(&model_name));
                    }
                }
            }
        }
    }

    // 若流正常结束且缓冲区残留未带换行符的最后一行，补解析一次
    if !done && !raw_buf.is_empty() {
        while raw_buf.last() == Some(&b'\r') {
            raw_buf.pop();
        }
        let line = String::from_utf8_lossy(&raw_buf);
        if let ParsedSseLine::Chunk {
            model,
            content,
            reasoning,
        } = parse_sse_data_line(&line)
        {
            if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
                model_name = m;
            }
            if let Some(r) = reasoning.filter(|s| !s.is_empty()) {
                full_reasoning.push_str(&r);
                on_chunk("reasoning", &r, Some(&model_name));
            }
            if let Some(c) = content.filter(|s| !s.is_empty()) {
                full_reply.push_str(&c);
                on_chunk("delta", &c, Some(&model_name));
            }
        }
    }

    let actions = extract_suggested_actions(&full_reply, target_env, target_name);
    let reasoning_opt = if full_reasoning.trim().is_empty() {
        None
    } else {
        Some(full_reasoning)
    };

    Ok(AiChatReply {
        reply: full_reply,
        reasoning: reasoning_opt,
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
            reasoning_content: None,
        }],
        temperature: 0.0,
        max_tokens: Some(16),
        stream: None,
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
         - 需要输出统计对比图表时使用 ```chart-json，内容为 JSON：{{\"type\":\"bar|line|pie\",\"title\":\"标题\",\"labels\":[...],\"values\":[...],\"unit\":\"单位\"}}\n\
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

/// 判断请求头名称是否包含敏感凭证关键字（发送给外部 AI 前强制脱敏）。
fn is_sensitive_header_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("token")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("secret")
        || lower.contains("password")
}

#[derive(Deserialize)]
struct RawAiTestCase {
    name: String,
    #[serde(default = "default_category")]
    category: TestCaseCategory,
    #[serde(default)]
    description: String,
    method: Option<String>,
    url: Option<String>,
    #[serde(default)]
    headers: Vec<HttpHeader>,
    body: Option<String>,
    #[serde(default)]
    assertions: Vec<TestAssertion>,
}

fn default_category() -> TestCaseCategory {
    TestCaseCategory::Positive
}

/// 调用 BYOK 大模型生成正向/负向/边界/安全 4 类自动化测试用例（自动脱敏敏感请求头）。
pub async fn generate_ai_test_cases(
    config: &AiConfigView,
    api_key: Option<&str>,
    input: &GenerateTestCasesInput,
) -> OxiResult<GenerateTestCasesResult> {
    if !matches!(config.provider, AiProviderKind::Ollama)
        && api_key.map(str::trim).unwrap_or("").is_empty()
    {
        return Err(OxiError::Validation(
            "尚未配置 AI API Key，请前往「设置」页填写，或改用「本地模板生成」".to_string(),
        ));
    }

    let mut redacted_count = 0usize;
    let mut secret_map: Vec<(String, String)> = Vec::new();
    let safe_headers: Vec<HttpHeader> = input
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| {
            if is_sensitive_header_name(&h.key) {
                redacted_count += 1;
                secret_map.push((h.key.to_ascii_lowercase(), h.value.clone()));
                HttpHeader {
                    key: h.key.clone(),
                    value: "***REDACTED***".to_string(),
                    enabled: true,
                }
            } else {
                h.clone()
            }
        })
        .collect();

    let headers_json = serde_json::to_string(&safe_headers).unwrap_or_else(|_| "[]".to_string());
    let sample_body_preview: String = input
        .sample_response_body
        .as_deref()
        .unwrap_or("")
        .chars()
        .take(1200)
        .collect();

    let user_prompt = format!(
        "请为以下 HTTP 接口生成 4~6 条高质量自动化测试用例（覆盖 positive/negative/boundary/security 四类），\
         严格只输出纯 JSON 数组，不要附加任何解释或多余文字。\n\
         每条元素结构：\n\
         {{\"name\":\"中文名称\",\"category\":\"positive|negative|boundary|security\",\"description\":\"中文说明\",\"method\":\"GET/POST...\",\"url\":\"完整URL\",\"headers\":[{{\"key\":\"...\",\"value\":\"...\",\"enabled\":true}}],\"body\":null或字符串,\"assertions\":[{{\"kind\":\"status_equals|status_in_range|response_time_lt_ms|body_contains|body_not_contains|header_equals|json_path_equals|json_path_exists\",\"target\":null或路径/头名,\"expected\":\"期望值字符串\"}}]}}\n\n\
         接口信息：\n\
         - 名称：{}\n\
         - 方法：{}\n\
         - URL：{}\n\
         - 请求头（敏感值已脱敏为 ***REDACTED***）：{}\n\
         - 请求体：{}\n\
         - 样本响应状态：{:?}\n\
         - 样本响应体片段：{}",
        input.name,
        input.method,
        input.url,
        headers_json,
        input.body.as_deref().unwrap_or("<无>"),
        input.sample_response_status,
        if sample_body_preview.is_empty() {
            "<无>"
        } else {
            &sample_body_preview
        }
    );

    let endpoint = build_chat_endpoint(&config.base_url);
    let payload = OpenAiChatRequest {
        model: config.model.clone(),
        messages: vec![
            OpenAiMessage {
                role: "system".to_string(),
                content: "你是资深 API 测试工程师，仅输出合法 JSON 数组，全部文案使用中文。"
                    .to_string(),
                reasoning_content: None,
            },
            OpenAiMessage {
                role: "user".to_string(),
                content: user_prompt,
                reasoning_content: None,
            },
        ],
        temperature: 0.2,
        max_tokens: None,
        stream: None,
    };

    let client = reqwest::Client::builder()
        .timeout(CHAT_TIMEOUT)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 AI 客户端失败: {e}")))?;
    let mut req = client.post(&endpoint).json(&payload);
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("请求 AI 生成用例失败: {e}")))?;
    let status = resp.status();
    let raw_text = resp
        .text()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 AI 用例响应失败: {e}")))?;
    if !status.is_success() {
        let preview: String = raw_text.chars().take(240).collect();
        return Err(OxiError::Execution(format!(
            "AI 用例生成返回异常状态 {status}: {preview}"
        )));
    }

    let parsed: OpenAiChatResponse = serde_json::from_str(&raw_text)
        .map_err(|e| OxiError::Execution(format!("解析 AI 响应外层 JSON 失败: {e}")))?;
    let model_name = parsed.model.unwrap_or_else(|| config.model.clone());
    let content = parsed
        .choices
        .into_iter()
        .next()
        .map(|c| c.message.content)
        .unwrap_or_default();

    let json_slice = extract_json_array(&content);
    let raw_cases: Vec<RawAiTestCase> = serde_json::from_str(json_slice)
        .map_err(|e| OxiError::Execution(format!("解析 AI 生成的测试用例 JSON 数组失败: {e}")))?;
    if raw_cases.is_empty() {
        return Err(OxiError::Execution("AI 未返回任何可用测试用例".to_string()));
    }

    let cases: Vec<ApiTestCase> = raw_cases
        .into_iter()
        .take(20)
        .map(|rc| {
            // 将模型原样保留的 ***REDACTED*** 占位符在本地无痕恢复为真实凭证，便于直接执行
            let headers = rc
                .headers
                .into_iter()
                .map(|mut h| {
                    if h.value.contains("***REDACTED***") {
                        if let Some((_, real_val)) = secret_map
                            .iter()
                            .find(|(k, _)| *k == h.key.to_ascii_lowercase())
                        {
                            h.value = real_val.clone();
                        }
                    }
                    h
                })
                .collect();

            ApiTestCase {
                id: Uuid::new_v4().to_string(),
                name: rc.name,
                category: rc.category,
                description: rc.description,
                method: rc
                    .method
                    .unwrap_or_else(|| input.method.clone())
                    .trim()
                    .to_uppercase(),
                url: rc.url.unwrap_or_else(|| input.url.clone()),
                headers,
                body: rc.body,
                assertions: rc.assertions,
            }
        })
        .collect();

    let notice = if redacted_count > 0 {
        Some(format!(
            "已自动脱敏 {redacted_count} 个敏感请求头（未发送给大模型），并在本地自动回填以便直接执行"
        ))
    } else {
        None
    };

    Ok(GenerateTestCasesResult {
        source: "ai".to_string(),
        model: Some(model_name),
        cases,
        notice,
    })
}

fn extract_json_array(text: &str) -> &str {
    let trimmed = text.trim();
    let unfenced = if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest.split_once('\n').map(|(_, body)| body).unwrap_or(rest);
        after_lang
            .trim_end()
            .strip_suffix("```")
            .unwrap_or(after_lang)
            .trim()
    } else {
        trimmed
    };

    if let (Some(start), Some(end)) = (unfenced.find('['), unfenced.rfind(']')) {
        if start <= end {
            return &unfenced[start..=end];
        }
    }
    unfenced
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{AiChatMessage, RiskLevel};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn test_parse_sse_data_line_handles_comments_reasoning_and_done() {
        assert_eq!(parse_sse_data_line(""), ParsedSseLine::Ignore);
        assert_eq!(parse_sse_data_line(": keep-alive"), ParsedSseLine::Ignore);
        assert_eq!(parse_sse_data_line("event: message"), ParsedSseLine::Ignore);
        assert_eq!(parse_sse_data_line("data: [DONE]"), ParsedSseLine::Done);
        assert_eq!(
            parse_sse_data_line("data: {bad-json"),
            ParsedSseLine::Ignore
        );

        let line = r#"data: {"model":"deepseek-r1","choices":[{"delta":{"reasoning_content":"先分析","content":"你好"}}]}"#;
        assert_eq!(
            parse_sse_data_line(line),
            ParsedSseLine::Chunk {
                model: Some("deepseek-r1".to_string()),
                content: Some("你好".to_string()),
                reasoning: Some("先分析".to_string()),
            }
        );
    }

    #[tokio::test]
    async fn test_chat_completion_stream_splits_utf8_and_extracts_actions() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await.unwrap();

            let header = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream; charset=utf-8\r\n",
                "Cache-Control: no-cache\r\n",
                "Connection: close\r\n\r\n"
            );
            sock.write_all(header.as_bytes()).await.unwrap();

            // 故意在多字节中文 UTF-8 字节边界拆包，验证字节级行缓冲不会出现乱码
            let reasoning_line = "data: {\"model\":\"mock-ds\",\"choices\":[{\"delta\":{\"reasoning_content\":\"思考中\"}}]}\n\n";
            let chunk1 = "data: {\"model\":\"mock-ds\",\"choices\":[{\"delta\":{\"content\":\"你好，**通用工作区**\\n\"}}]}\n\n";
            let split_at = chunk1.find("通用").unwrap() + 1;
            sock.write_all(reasoning_line.as_bytes()).await.unwrap();
            sock.write_all(&chunk1.as_bytes()[..split_at])
                .await
                .unwrap();
            sock.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(15)).await;
            sock.write_all(&chunk1.as_bytes()[split_at..])
                .await
                .unwrap();
            let chunk2 = "data: {\"model\":\"mock-ds\",\"choices\":[{\"delta\":{\"content\":\"```sql\\nSELECT 1 LIMIT 1;\\n```\"}}]}\n\n";
            sock.write_all(chunk2.as_bytes()).await.unwrap();
            sock.write_all(b"data: [DONE]\n\n").await.unwrap();
            sock.flush().await.unwrap();
        });

        let cfg = AiConfigView {
            provider: AiProviderKind::Ollama,
            base_url: format!("http://{addr}/v1"),
            model: "mock-ds".to_string(),
            temperature: 0.2,
            has_api_key: false,
            api_key_masked: None,
        };
        let input = AiChatInput {
            messages: vec![AiChatMessage {
                role: "user".to_string(),
                content: "你好".to_string(),
            }],
            connection_id: None,
            extra_context: None,
        };
        let mut events: Vec<(String, String)> = Vec::new();
        let reply = chat_completion_stream(
            &cfg,
            None,
            &input,
            EnvironmentTag::Dev,
            "通用工作区",
            None,
            None,
            |kind, text, _| events.push((kind.to_string(), text.to_string())),
        )
        .await
        .unwrap();

        server.await.unwrap();
        assert_eq!(reply.model, "mock-ds");
        assert_eq!(reply.reasoning.as_deref(), Some("思考中"));
        assert!(reply.reply.contains("你好，**通用工作区**"));
        assert_eq!(reply.actions.len(), 1);
        assert_eq!(reply.actions[0].assessment.level, RiskLevel::L0ReadOnly);
        assert!(events
            .iter()
            .any(|(k, t)| k == "reasoning" && t == "思考中"));
        assert!(events
            .iter()
            .any(|(k, t)| k == "delta" && t.contains("通用工作区")));
    }

    #[tokio::test]
    async fn test_chat_completion_stream_cancel_keeps_partial_reply() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let _server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await.unwrap();

            let header = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream; charset=utf-8\r\n",
                "Connection: close\r\n\r\n"
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            let part = "data: {\"model\":\"mock-ds\",\"choices\":[{\"delta\":{\"content\":\"第一段内容\"}}]}\n\n";
            sock.write_all(part.as_bytes()).await.unwrap();
            sock.flush().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let cfg = AiConfigView {
            provider: AiProviderKind::Ollama,
            base_url: format!("http://{addr}/v1"),
            model: "mock-ds".to_string(),
            temperature: 0.2,
            has_api_key: false,
            api_key_masked: None,
        };
        let input = AiChatInput {
            messages: vec![AiChatMessage {
                role: "user".to_string(),
                content: "写一段长文".to_string(),
            }],
            connection_id: None,
            extra_context: None,
        };
        let (tx, rx) = tokio::sync::watch::channel(false);
        let reply = chat_completion_stream(
            &cfg,
            None,
            &input,
            EnvironmentTag::Dev,
            "通用工作区",
            None,
            Some(rx),
            |kind, text, _| {
                if kind == "delta" && text.contains("第一段") {
                    let _ = tx.send(true);
                }
            },
        )
        .await
        .unwrap();

        assert_eq!(reply.reply, "第一段内容");
    }
}
