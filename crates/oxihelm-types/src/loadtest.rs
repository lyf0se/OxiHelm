use crate::connection::EnvironmentTag;
use crate::http::HttpHeader;
use serde::{Deserialize, Serialize};

// ===========================================================================
// 高并发 HTTP 压测引擎共享模型（Phase 2.3）
// ===========================================================================

/// HTTP 并发压测执行模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadTestMode {
    /// 按固定总请求数发压（上限 20,000）。
    TotalRequests,
    /// 按固定持续秒数发压（上限 60 秒）。
    DurationSecs,
}

/// 发起 HTTP 并发压测的输入参数（受 Rust 服务端风控与安全上限校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestInput {
    /// 压测任务名称（用于风控口令与报告标题）。
    pub name: String,
    /// HTTP 方法（GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS）。
    pub method: String,
    /// 目标完整 URL（仅支持 http / https）。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 发压模式（按总请求数或持续秒数）。
    pub mode: LoadTestMode,
    /// 并发虚拟用户数（VUs，安全范围 1..=200）。
    pub concurrency: u32,
    /// 目标总请求数（`TotalRequests` 模式下生效，默认 100，上限 20,000）。
    pub total_requests: Option<u32>,
    /// 持续发压秒数（`DurationSecs` 模式下生效，默认 10，上限 60）。
    pub duration_secs: Option<u32>,
    /// 递增预热秒数（默认 0，上限 15；持续模式下必须小于 `duration_secs`）。
    pub ramp_up_secs: Option<u32>,
    /// 单请求超时时间（毫秒，默认 10,000，裁剪范围 500..=60,000）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标识（PROD 环境一律升级为 L2 红线确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 延迟分布直方图单桶统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyBucket {
    /// 区间标签（例如 `1.20-3.40 ms`）。
    pub label: String,
    /// 落入该区间的样本数量。
    pub count: u64,
    /// 占总样本的百分比（0..=100）。
    pub ratio_pct: f64,
}

/// 压测按秒聚合的吞吐与延迟趋势点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestTimelinePoint {
    /// 相对起始时刻的秒序号（从 1 开始）。
    pub sec: u32,
    /// 该秒吞吐率（每秒请求数）。
    pub rps: f64,
    /// 该秒完成请求的平均延迟（毫秒）。
    pub avg_ms: f64,
    /// 该秒错误请求数量。
    pub errors: u64,
}

/// HTTP 状态码分布统计条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusCountEntry {
    /// HTTP 状态码。
    pub status: u16,
    /// 命中次数。
    pub count: u64,
}

/// HTTP 并发压测完整汇总结果与可导出报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestResult {
    /// 压测任务名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 实际并发虚拟用户数。
    pub concurrency: u32,
    /// 是否由用户中途手动停止。
    pub aborted: bool,
    /// 已完成总请求数。
    pub total_requests: u64,
    /// 成功请求数（HTTP 200..=399）。
    pub success_count: u64,
    /// 失败请求数（HTTP >= 400 或网络/超时异常）。
    pub error_count: u64,
    /// 其中网络/超时/连接异常次数。
    pub network_error_count: u64,
    /// 成功率百分比（0..=100）。
    pub success_rate_pct: f64,
    /// 压测总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 平均吞吐率（QPS / RPS）。
    pub qps: f64,
    /// 累计接收响应体字节数。
    pub total_bytes: u64,
    /// 平均响应延迟（毫秒）。
    pub avg_ms: f64,
    /// 最小响应延迟（毫秒）。
    pub min_ms: f64,
    /// 最大响应延迟（毫秒）。
    pub max_ms: f64,
    /// P50 中位数延迟（毫秒）。
    pub p50_ms: f64,
    /// P90 延迟（毫秒）。
    pub p90_ms: f64,
    /// P95 延迟（毫秒）。
    pub p95_ms: f64,
    /// P99 延迟（毫秒）。
    pub p99_ms: f64,
    /// 按状态码升序排列的分布明细。
    pub status_counts: Vec<StatusCountEntry>,
    /// 自适应延迟直方图分桶。
    pub latency_buckets: Vec<LatencyBucket>,
    /// 按秒聚合的吞吐与延迟曲线数据。
    pub timeline: Vec<LoadTestTimelinePoint>,
    /// 去重归并后的代表性错误样本（最多 10 条）。
    pub sample_errors: Vec<String>,
    /// 自动生成的中文 Markdown 压测报告全文。
    pub markdown_report: String,
}
