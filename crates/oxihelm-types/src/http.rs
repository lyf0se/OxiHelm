use crate::connection::EnvironmentTag;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

// ===========================================================================
// HTTP API 与 cURL 共享模型
// ===========================================================================

/// HTTP 请求头或响应头键值对。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHeader {
    /// Header 名称。
    pub key: String,
    /// Header 值。
    pub value: String,
    /// 是否启用（发送请求时仅携带启用项）。
    pub enabled: bool,
}

/// 发送 HTTP 请求输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestInput {
    /// 关联的已保存请求 ID（可选）。
    pub id: Option<String>,
    /// 请求名称（用于风控提示与 cURL 导出备注）。
    pub name: String,
    /// HTTP 方法（GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS）。
    pub method: String,
    /// 完整请求 URL。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 超时毫秒数（默认 15000）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标识（生产环境非只读请求会触发 L2 确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// HTTP 响应结果详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseResult {
    /// HTTP 状态码（如 200 / 404）。
    pub status: u16,
    /// 状态描述文本（如 `OK`）。
    pub status_text: String,
    /// 请求总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 响应体字节长度。
    pub size_bytes: usize,
    /// 响应头列表。
    pub headers: Vec<HttpHeader>,
    /// 响应体文本。
    pub body: String,
    /// Content-Type 响应头值（可选）。
    pub content_type: Option<String>,
    /// 响应体是否为合法 JSON。
    pub is_json: bool,
}

/// 已保存于加密保险库中的 HTTP API 请求条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedHttpRequest {
    /// 唯一 ID（UUID v4）。
    pub id: String,
    /// 分组文件夹名。
    pub folder: String,
    /// 请求名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 请求 URL。
    pub url: String,
    /// 已解密的请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 已解密的请求体（可选）。
    pub body: Option<String>,
    /// 最近更新时间（UTC）。
    pub updated_at: DateTime<Utc>,
}

/// 新增或更新已保存 HTTP API 请求的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHttpRequestInput {
    /// 传入已有 ID 表示更新；为空则新建。
    pub id: Option<String>,
    /// 分组文件夹名。
    pub folder: String,
    /// 请求名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 请求 URL。
    pub url: String,
    /// 请求头列表（与 body 一起经 AES-256-GCM 加密存储）。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
}
