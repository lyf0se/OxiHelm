use crate::toolbox::TotpAlgorithm;
use serde::{Deserialize, Serialize};

// ===========================================================================
// 日常办公工具箱扩展模型（微信多开 / 临时 2FA 计算 / 网络检测与测速）
// ===========================================================================

/// 本机微信安装路径与运行实例状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatStatusInfo {
    /// 检测到的微信主程序路径（`Weixin.exe` 或 `WeChat.exe`）。
    pub installed_path: Option<String>,
    /// 当前运行中的微信进程数量。
    pub running_count: u32,
    /// 当前运行中的微信进程路径列表（去重）。
    pub running_paths: Vec<String>,
    /// 识别状态中文提示。
    pub detected_hint: String,
}

/// 一键多开微信请求参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatLaunchInput {
    /// 微信主程序完整路径。
    pub exe_path: String,
    /// 目标多开数量（1~10）。
    pub count: u32,
    /// 是否先关闭已运行的微信进程再重新多开（为 true 时强制经 L1 风控确认）。
    pub close_existing_first: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// 预留确认口令字段。
    pub confirm_phrase: Option<String>,
}

/// 微信多开或全部关闭操作结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatActionResult {
    /// 新拉起的实例数量。
    pub launched_count: u32,
    /// 关闭的旧实例数量。
    pub closed_count: u32,
    /// 结果说明消息。
    pub message: String,
}

/// 临时 2FA 密钥实时计算结果（仅内存计算，不落盘）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEphemeralResult {
    /// 规范化后的大写 Base32 密钥。
    pub secret_base32: String,
    /// 签发方名称。
    pub issuer: String,
    /// 账号标识。
    pub account: String,
    /// 摘要算法。
    pub algorithm: TotpAlgorithm,
    /// 动态口令位数（6 或 8）。
    pub digits: u8,
    /// 刷新周期（秒）。
    pub period: u64,
    /// 当前周期动态口令。
    pub code: String,
    /// 当前窗口剩余秒数。
    pub remaining_secs: u64,
    /// 供前端纯离线渲染二维码的标准 `otpauth://totp/...` URI。
    pub otpauth_uri: String,
}

/// 当前出口 IP 与纯净度估算结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkEgressInfo {
    /// 出口公网 IP。
    pub ip: String,
    /// 国家/地区。
    pub country: String,
    /// 省/州。
    pub region: String,
    /// 城市。
    pub city: String,
    /// 运营商或组织名。
    pub isp: String,
    /// ASN 自治域编号与名称。
    pub asn: String,
    /// 线路类型（如 `住宅/宽带` / `机房/托管` / `移动网络`）。
    pub line_type: String,
    /// 是否疑似原生 IP（无法判定时为 `None`）。
    pub is_native_ip: Option<bool>,
    /// 是否疑似共享/代理/机房出口（无法判定时为 `None`）。
    pub is_shared: Option<bool>,
    /// 风险估算分值（0~100，越低越纯净）。
    pub risk_score: u8,
    /// 风险档位标签（如 `极度纯净` / `纯净` / `中性`）。
    pub risk_label: String,
    /// 检测时间戳（毫秒）。
    pub checked_at_ms: u64,
}

/// 单个地区或目标节点的延迟检测记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkLatencyNode {
    /// 所属区域分组（`本机` / `国内` / `港澳台` / `海外`）。
    pub region: String,
    /// 节点名称。
    pub label: String,
    /// 探测目标（IP:Port 或主机名）。
    pub target: String,
    /// 是否连通。
    pub reachable: bool,
    /// 往返或握手延迟（毫秒）。
    pub latency_ms: Option<u64>,
    /// 状态说明。
    pub message: String,
}

/// 网络综合诊断结果（DNS + ICMP Ping + 目标端口 + 多地参考延迟）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDiagnoseResult {
    /// 规范化后的目标主机或 IP。
    pub target: String,
    /// 用户指定的公网端口（未填写时默认探测 80/443）。
    pub port: Option<u16>,
    /// DNS 解析得到的 IP 列表。
    pub resolved_ips: Vec<String>,
    /// Ping 成功次数。
    pub ping_success_count: u32,
    /// Ping 总探测次数。
    pub ping_total_count: u32,
    /// 国内参考节点平均延迟（毫秒）。
    pub domestic_avg_ms: Option<u64>,
    /// 海外参考节点平均延迟（毫秒）。
    pub overseas_avg_ms: Option<u64>,
    /// 中文综合诊断结论。
    pub summary: String,
    /// 结论级别（`ok` / `warn` / `error`）。
    pub level: String,
    /// 各区域检测节点明细。
    pub nodes: Vec<NetworkLatencyNode>,
}

/// 网页 TTFB 与下载耗时测速结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpSpeedTestResult {
    /// 实际请求的完整 URL。
    pub url: String,
    /// HTTP 响应状态码。
    pub status: u16,
    /// 首字节时间 TTFB（毫秒）。
    pub ttfb_ms: u64,
    /// 完整读取响应体耗时（毫秒，最多采样 2 MB）。
    pub total_ms: u64,
    /// 采样读取到的字节数。
    pub size_bytes: usize,
    /// 测速摘要说明。
    pub message: String,
}

/// URL 请求计时分析返回的单条响应头。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlTimingHeader {
    /// 响应头名称。
    pub key: String,
    /// 响应头值。
    pub value: String,
}

/// URL 请求分阶段计时分析结果（DNS / TCP / TTFB / 下载 / 总耗时）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlTimingResult {
    /// 规范化后的请求 URL。
    pub url: String,
    /// 跟随重定向后的最终 URL。
    pub final_url: String,
    /// HTTP 响应状态码。
    pub status: u16,
    /// HTTP 协议版本（如 `HTTP/1.1` / `HTTP/2.0`）。
    pub http_version: String,
    /// DNS 解析得到的 IP 列表。
    pub resolved_ips: Vec<String>,
    /// DNS 解析耗时（毫秒）。
    pub dns_ms: u64,
    /// TCP 建连耗时（毫秒）。
    pub tcp_ms: Option<u64>,
    /// 首字节时间 TTFB（毫秒）。
    pub ttfb_ms: u64,
    /// 响应体下载耗时（毫秒，最多采样 2 MB）。
    pub download_ms: u64,
    /// 总耗时（毫秒）。
    pub total_ms: u64,
    /// 采样读取到的字节数。
    pub size_bytes: usize,
    /// Content-Type 响应头值。
    pub content_type: Option<String>,
    /// 关键响应头（最多 20 条）。
    pub headers: Vec<UrlTimingHeader>,
    /// 摘要说明。
    pub message: String,
}
