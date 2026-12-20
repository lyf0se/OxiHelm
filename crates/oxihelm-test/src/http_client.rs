//! 真实 HTTP API 请求执行客户端（基于 `reqwest` + 系统 native-tls）。

use std::time::{Duration, Instant};

use oxihelm_types::{HttpHeader, HttpRequestInput, HttpResponseResult, OxiError, OxiResult};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::Method;

/// 发送一条真实的 HTTP/HTTPS 请求并返回结构化响应与耗时统计。
pub async fn send_request(input: &HttpRequestInput) -> OxiResult<HttpResponseResult> {
    let url = input.url.trim();
    if url.is_empty() {
        return Err(OxiError::Validation("请求 URL 不能为空".to_string()));
    }
    let method_str = input.method.trim().to_uppercase();
    let method = Method::from_bytes(method_str.as_bytes())
        .map_err(|_| OxiError::Validation(format!("不支持的 HTTP 方法: {method_str}")))?;

    let timeout = Duration::from_millis(input.timeout_ms.unwrap_or(15_000).clamp(500, 120_000));
    let redirect = if input.follow_redirects {
        Policy::limited(10)
    } else {
        Policy::none()
    };

    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(redirect)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 HTTP 客户端失败: {e}")))?;

    let mut header_map = HeaderMap::new();
    for h in input
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
    {
        let name = HeaderName::from_bytes(h.key.trim().as_bytes())
            .map_err(|e| OxiError::Validation(format!("非法请求头名称 `{}`: {e}", h.key)))?;
        let val = HeaderValue::from_str(&h.value)
            .map_err(|e| OxiError::Validation(format!("非法请求头值 `{}`: {e}", h.key)))?;
        header_map.insert(name, val);
    }

    let mut builder = client.request(method, url).headers(header_map);
    if let Some(body) = input.body.as_deref().filter(|b| !b.is_empty()) {
        builder = builder.body(body.to_string());
    }

    let start = Instant::now();
    let resp = builder
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("HTTP 请求发送失败: {e}")))?;

    let status = resp.status();
    let status_code = status.as_u16();
    let status_text = status.canonical_reason().unwrap_or("").to_string();

    let mut resp_headers = Vec::new();
    let mut content_type = None;
    for (k, v) in resp.headers() {
        let val_str = v.to_str().unwrap_or("<binary>").to_string();
        if k.as_str().eq_ignore_ascii_case("content-type") {
            content_type = Some(val_str.clone());
        }
        resp_headers.push(HttpHeader {
            key: k.to_string(),
            value: val_str,
            enabled: true,
        });
    }

    let body = resp
        .text()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 HTTP 响应体失败: {e}")))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let size_bytes = body.len();
    let is_json =
        !body.trim().is_empty() && serde_json::from_str::<serde_json::Value>(&body).is_ok();

    Ok(HttpResponseResult {
        status: status_code,
        status_text,
        elapsed_ms,
        size_bytes,
        headers: resp_headers,
        body,
        content_type,
        is_json,
    })
}
