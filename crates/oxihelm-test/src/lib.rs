//! OxiHelm 测试实验室引擎契约（Phase 1 接入 HTTP API + cURL，Phase 2 接入 MITM 抓包与压测）。

use serde::{Deserialize, Serialize};

/// 单个 HTTP API 请求定义（支持纯文本 YAML 落盘以便 Git 协作）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequestSpec {
    /// 请求名称。
    pub name: String,
    /// HTTP 方法（GET / POST / PUT / DELETE / PATCH 等）。
    pub method: String,
    /// 完整 URL（支持 `{{env_var}}` 模板变量）。
    pub url: String,
    /// 请求头键值对。
    pub headers: Vec<(String, String)>,
    /// 可选请求体文本。
    pub body: Option<String>,
}

/// HTTP 响应摘要结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponseSummary {
    /// HTTP 状态码。
    pub status: u16,
    /// 总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 响应字节大小。
    pub size_bytes: usize,
    /// 响应头键值对。
    pub headers: Vec<(String, String)>,
    /// 响应体文本。
    pub body: String,
}
