use crate::http::HttpHeader;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

// ===========================================================================
// 本地 MITM HTTPS 抓包与一键回放共享模型（Phase 2.4）
// ===========================================================================

/// 本地私有 MITM 根 CA 证书元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmCaInfo {
    /// 根证书 `.crt` 文件本地磁盘路径。
    pub cert_path: String,
    /// 冒号分隔的 SHA-256 证书指纹（大写十六进制）。
    pub fingerprint_sha256: String,
    /// 证书主体通用名（CN）。
    pub subject_cn: String,
    /// 生效起始时间（UTC 字符串）。
    pub not_before: String,
    /// 过期时间（UTC 字符串）。
    pub not_after: String,
    /// 根证书 PEM 文本（用于前端复制或下载）。
    pub cert_pem: String,
}

/// 启动本地 MITM 抓包代理的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmStartInput {
    /// 本地监听端口（固定绑定 `127.0.0.1`；传 `0` 可由系统分配空闲端口；否则须为 `1024..=65535`）。
    pub port: u16,
    /// 有界环形缓冲区最大保留条数（默认 500，裁剪范围 50..=2000）。
    pub max_entries: Option<usize>,
    /// 是否允许向上游本地开发自签名 HTTPS 服务发起转发（默认 `false`）。
    pub allow_insecure_upstream: bool,
    /// 是否显式接管当前用户系统代理（默认 `false`；退出或停止时自动还原备份）。
    #[serde(default)]
    pub set_system_proxy: bool,
}

/// 本地 MITM 抓包代理实时状态快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmProxyStatus {
    /// 当前是否正在监听抓包。
    pub running: bool,
    /// 实际监听地址（未启动时显示预设描述）。
    pub listen_addr: String,
    /// 实际监听端口（未启动时为 0）。
    pub port: u16,
    /// 当前缓冲区保留的捕获条目数量。
    pub captured_count: usize,
    /// 自上次清空以来累计处理的请求总数。
    pub total_seen: u64,
    /// 当前是否允许上游自签名 TLS 证书。
    pub allow_insecure_upstream: bool,
    /// 当前是否由 OxiHelm 接管了操作系统代理。
    #[serde(default)]
    pub system_proxy_active: bool,
    /// 关联的本地私有根 CA 证书信息。
    pub ca: MitmCaInfo,
}

/// MITM 捕获列表轻量元数据（不包含大体积 Body）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedHttpSummary {
    /// 唯一条目 ID（UUID v4）。
    pub id: String,
    /// 单调递增序号。
    pub seq: u64,
    /// 协议类型（`http` 或 `https`）。
    pub scheme: String,
    /// HTTP 方法（大写）。
    pub method: String,
    /// 目标主机（含非默认端口）。
    pub host: String,
    /// 请求路径与查询串。
    pub path: String,
    /// 完整请求 URL。
    pub url: String,
    /// 上游响应状态码（网络/转发异常时为 `0`）。
    pub status: u16,
    /// 上游往返耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 请求体字节长度。
    pub req_size_bytes: usize,
    /// 响应体字节长度。
    pub resp_size_bytes: usize,
    /// 响应 `Content-Type`（可选）。
    pub content_type: Option<String>,
    /// 上游转发失败原因（成功时为 `None`）。
    pub error: Option<String>,
    /// 捕获时间戳（UTC）。
    pub captured_at: DateTime<Utc>,
}

/// 单条捕获请求的完整明细（按需加载，用于检视与一键回放）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedHttpDetail {
    /// 轻量元数据摘要。
    pub summary: CapturedHttpSummary,
    /// 原始请求头列表。
    pub req_headers: Vec<HttpHeader>,
    /// 请求体预览文本（可选，上限 256KB）。
    pub req_body: Option<String>,
    /// 请求体是否因超出上限或二进制而被截断/占位。
    pub req_body_truncated: bool,
    /// 原始响应头列表。
    pub resp_headers: Vec<HttpHeader>,
    /// 响应体预览文本（可选，上限 256KB）。
    pub resp_body: Option<String>,
    /// 响应体是否因超出上限或二进制而被截断/占位。
    pub resp_body_truncated: bool,
    /// 响应体是否为合法 JSON。
    pub resp_is_json: bool,
}

/// MITM 捕获列表筛选条件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmListFilter {
    /// 关键词（忽略大小写匹配 URL / Host / Path）。
    pub query: Option<String>,
    /// HTTP 方法过滤（如 `GET` / `POST`）。
    pub method: Option<String>,
    /// 状态码分组过滤（`2xx` / `3xx` / `4xx` / `5xx` / `err`）。
    pub status_group: Option<String>,
    /// 返回条数上限（默认 200，上限 500）。
    pub limit: Option<usize>,
}
