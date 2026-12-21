//! Rust 原生高并发 HTTP 压测引擎（基于 `tokio` + `reqwest` 共享连接池）。
//!
//! 特性：
//! - 支持按固定总请求数（上限 20,000）或持续秒数（上限 60 秒）两种发压模式；
//! - 支持递增预热（Ramp-up，0..=15 秒）与通过 `watch` 通道即时中止；
//! - 各 Worker 本地无锁聚合统计 + 流式排空响应体 + 有界蓄水池采样，避免高并发内存暴涨；
//! - 输出 QPS、成功率、P50/P90/P95/P99 分位延迟、自适应直方图、按秒曲线与中文 Markdown 报告。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use oxihelm_types::{
    LatencyBucket, LoadTestInput, LoadTestMode, LoadTestResult, LoadTestTimelinePoint, OxiError,
    OxiResult, StatusCountEntry,
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Method, Url};
use tokio::sync::watch;
use tokio::task::JoinSet;

/// 最大允许并发虚拟用户数。
const MAX_CONCURRENCY: u32 = 200;
/// 固定请求数模式单次最大请求总数。
const MAX_TOTAL_REQUESTS: u32 = 20_000;
/// 持续发压模式单次最长持续秒数。
const MAX_DURATION_SECS: u32 = 60;
/// 最大递增预热秒数。
const MAX_RAMP_UP_SECS: u32 = 15;
/// 每个 Worker 本地保留的延迟样本上限（超过后启用蓄水池抽样）。
const MAX_SAMPLES_PER_WORKER: usize = 4_000;
/// 每个 Worker 本地记录的不同错误类型上限。
const MAX_ERROR_TYPES_PER_WORKER: usize = 20;
/// 延迟直方图目标分桶数量。
const HISTOGRAM_BUCKETS: usize = 8;

/// 经过严格参数与边界校验后的可执行压测配置。
#[derive(Debug, Clone)]
pub struct ValidatedLoadConfig {
    /// 展示用任务名称。
    pub name: String,
    /// 规整化大写 HTTP 方法字符串。
    pub method_str: String,
    /// 解析后的 `reqwest::Method`。
    pub method: Method,
    /// 校验通过的 HTTP/HTTPS 目标 URL。
    pub url: Url,
    /// 规整化后的请求头映射。
    pub headers: HeaderMap,
    /// 可选请求体内容。
    pub body: Option<String>,
    /// 执行模式。
    pub mode: LoadTestMode,
    /// 并发数（1..=200）。
    pub concurrency: u32,
    /// 总请求数（仅 `TotalRequests` 模式下有意义）。
    pub total_requests: u32,
    /// 持续秒数（仅 `DurationSecs` 模式下有意义）。
    pub duration_secs: u32,
    /// 递增预热秒数（0..=15）。
    pub ramp_up_secs: u32,
    /// 单请求超时时间。
    pub timeout: Duration,
    /// 是否跟随重定向。
    pub follow_redirects: bool,
}

/// 校验并规整压测输入参数，拦截非法 URL、方法及超限配置。
pub fn validate_load_test_input(input: &LoadTestInput) -> OxiResult<ValidatedLoadConfig> {
    let raw_url = input.url.trim();
    if raw_url.is_empty() {
        return Err(OxiError::Validation("压测目标 URL 不能为空".to_string()));
    }
    let url = Url::parse(raw_url)
        .map_err(|e| OxiError::Validation(format!("压测目标 URL 格式非法: {e}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(OxiError::Validation(format!(
                "压测仅支持 http/https 协议，不支持 `{other}`"
            )));
        }
    }

    let method_str = input.method.trim().to_uppercase();
    let method = Method::from_bytes(method_str.as_bytes())
        .map_err(|_| OxiError::Validation(format!("不支持的 HTTP 方法: {method_str}")))?;

    if !(1..=MAX_CONCURRENCY).contains(&input.concurrency) {
        return Err(OxiError::Validation(format!(
            "并发数必须在 1..={MAX_CONCURRENCY} 之间，当前为 {}",
            input.concurrency
        )));
    }

    let total_requests = input.total_requests.unwrap_or(100);
    let duration_secs = input.duration_secs.unwrap_or(10);
    let ramp_up_secs = input.ramp_up_secs.unwrap_or(0);

    if ramp_up_secs > MAX_RAMP_UP_SECS {
        return Err(OxiError::Validation(format!(
            "递增预热秒数不能超过 {MAX_RAMP_UP_SECS} 秒，当前为 {ramp_up_secs}"
        )));
    }

    match input.mode {
        LoadTestMode::TotalRequests => {
            if !(1..=MAX_TOTAL_REQUESTS).contains(&total_requests) {
                return Err(OxiError::Validation(format!(
                    "总请求数必须在 1..={MAX_TOTAL_REQUESTS} 之间，当前为 {total_requests}"
                )));
            }
        }
        LoadTestMode::DurationSecs => {
            if !(1..=MAX_DURATION_SECS).contains(&duration_secs) {
                return Err(OxiError::Validation(format!(
                    "持续秒数必须在 1..={MAX_DURATION_SECS} 之间，当前为 {duration_secs}"
                )));
            }
            if ramp_up_secs >= duration_secs {
                return Err(OxiError::Validation(format!(
                    "持续模式下预热秒数（{ramp_up_secs}）必须小于持续秒数（{duration_secs}）"
                )));
            }
        }
    }

    let mut headers = HeaderMap::new();
    for h in input
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
    {
        let name = HeaderName::from_bytes(h.key.trim().as_bytes())
            .map_err(|e| OxiError::Validation(format!("非法请求头名称 `{}`: {e}", h.key)))?;
        let val = HeaderValue::from_str(&h.value)
            .map_err(|e| OxiError::Validation(format!("非法请求头值 `{}`: {e}", h.key)))?;
        headers.insert(name, val);
    }

    let timeout = Duration::from_millis(input.timeout_ms.unwrap_or(10_000).clamp(500, 60_000));
    let name = if input.name.trim().is_empty() {
        raw_url.to_string()
    } else {
        input.name.trim().to_string()
    };

    Ok(ValidatedLoadConfig {
        name,
        method_str,
        method,
        url,
        headers,
        body: input
            .body
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(str::to_string),
        mode: input.mode,
        concurrency: input.concurrency,
        total_requests,
        duration_secs,
        ramp_up_secs,
        timeout,
        follow_redirects: input.follow_redirects,
    })
}

/// 按秒累计器。
#[derive(Default)]
struct SecAcc {
    count: u64,
    errors: u64,
    sum_us: u128,
}

/// 单个并发 Worker 的本地无锁统计聚合。
struct WorkerStats {
    total_requests: u64,
    success_count: u64,
    error_count: u64,
    network_error_count: u64,
    total_bytes: u64,
    min_us: u64,
    max_us: u64,
    sum_us: u128,
    aborted: bool,
    status_counts: BTreeMap<u16, u64>,
    timeline: BTreeMap<u32, SecAcc>,
    errors: BTreeMap<String, u64>,
    samples_us: Vec<u64>,
    sample_seen: u64,
    rng_state: u64,
}

impl WorkerStats {
    fn new(worker_idx: u32) -> Self {
        Self {
            total_requests: 0,
            success_count: 0,
            error_count: 0,
            network_error_count: 0,
            total_bytes: 0,
            min_us: u64::MAX,
            max_us: 0,
            sum_us: 0,
            aborted: false,
            status_counts: BTreeMap::new(),
            timeline: BTreeMap::new(),
            errors: BTreeMap::new(),
            samples_us: Vec::new(),
            sample_seen: 0,
            // 确定性种子：保证跨平台零额外 RNG 依赖
            rng_state: 0x9E37_79B9_7F4A_7C15 ^ ((worker_idx as u64 + 1).wrapping_mul(0xBF58_476D)),
        }
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.rng_state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng_state = x;
        x
    }

    fn record_sample(&mut self, elapsed_us: u64) {
        self.sample_seen += 1;
        if self.samples_us.len() < MAX_SAMPLES_PER_WORKER {
            self.samples_us.push(elapsed_us);
        } else {
            let idx = (self.next_u64() % self.sample_seen) as usize;
            if idx < MAX_SAMPLES_PER_WORKER {
                self.samples_us[idx] = elapsed_us;
            }
        }
    }

    fn record_error(&mut self, msg: String) {
        if let Some(cnt) = self.errors.get_mut(&msg) {
            *cnt += 1;
        } else if self.errors.len() < MAX_ERROR_TYPES_PER_WORKER {
            self.errors.insert(msg, 1);
        }
    }

    fn record_request(
        &mut self,
        sec: u32,
        elapsed_us: u64,
        bytes: u64,
        status: Option<u16>,
        error_msg: Option<String>,
    ) {
        self.total_requests += 1;
        self.total_bytes += bytes;
        self.min_us = self.min_us.min(elapsed_us);
        self.max_us = self.max_us.max(elapsed_us);
        self.sum_us += elapsed_us as u128;
        self.record_sample(elapsed_us);

        let is_error = match status {
            Some(code) => {
                *self.status_counts.entry(code).or_insert(0) += 1;
                if (200..=399).contains(&code) {
                    self.success_count += 1;
                    false
                } else {
                    self.error_count += 1;
                    self.record_error(format!("HTTP {code}"));
                    true
                }
            }
            None => {
                self.error_count += 1;
                self.network_error_count += 1;
                if let Some(msg) = error_msg {
                    self.record_error(msg);
                }
                true
            }
        };

        let acc = self.timeline.entry(sec).or_default();
        acc.count += 1;
        acc.sum_us += elapsed_us as u128;
        if is_error {
            acc.errors += 1;
        }
    }
}

/// 执行真实高并发 HTTP 压测，并支持通过 `cancel_rx` 随时停止。
pub async fn run_load_test(
    input: &LoadTestInput,
    cancel_rx: watch::Receiver<bool>,
) -> OxiResult<LoadTestResult> {
    let cfg = Arc::new(validate_load_test_input(input)?);
    let redirect = if cfg.follow_redirects {
        Policy::limited(10)
    } else {
        Policy::none()
    };

    let client = reqwest::Client::builder()
        .timeout(cfg.timeout)
        .redirect(redirect)
        .pool_max_idle_per_host(cfg.concurrency as usize)
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_nodelay(true)
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化压测 HTTP 客户端失败: {e}")))?;

    let start = Instant::now();
    let deadline = match cfg.mode {
        LoadTestMode::DurationSecs => Some(start + Duration::from_secs(cfg.duration_secs as u64)),
        LoadTestMode::TotalRequests => None,
    };
    let next_ticket = Arc::new(AtomicU64::new(0));
    let total_target = cfg.total_requests as u64;

    let mut join_set = JoinSet::new();
    for worker_idx in 0..cfg.concurrency {
        let client = client.clone();
        let cfg = Arc::clone(&cfg);
        let next_ticket = Arc::clone(&next_ticket);
        let mut rx = cancel_rx.clone();

        join_set.spawn(async move {
            let mut stats = WorkerStats::new(worker_idx);

            // 递增预热：错峰启动 Worker，避免瞬间冷启动尖峰
            if cfg.ramp_up_secs > 0 && cfg.concurrency > 1 {
                let delay_ms = (cfg.ramp_up_secs as f64 * 1000.0 * worker_idx as f64
                    / cfg.concurrency as f64) as u64;
                if delay_ms > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
                        _ = wait_for_cancel(&mut rx) => {
                            stats.aborted = true;
                            return stats;
                        }
                    }
                }
            }

            loop {
                if *rx.borrow() {
                    stats.aborted = true;
                    break;
                }

                match cfg.mode {
                    LoadTestMode::TotalRequests => {
                        let ticket = next_ticket.fetch_add(1, Ordering::Relaxed);
                        if ticket >= total_target {
                            break;
                        }
                    }
                    LoadTestMode::DurationSecs => {
                        if let Some(dl) = deadline {
                            if Instant::now() >= dl {
                                break;
                            }
                        }
                    }
                }

                let mut req_builder = client
                    .request(cfg.method.clone(), cfg.url.clone())
                    .headers(cfg.headers.clone());
                if let Some(body) = cfg.body.as_deref() {
                    req_builder = req_builder.body(body.to_string());
                }

                let req_start = Instant::now();
                let outcome = tokio::select! {
                    res = execute_single_request(req_builder) => Some(res),
                    _ = wait_for_cancel(&mut rx) => None,
                };

                let Some(outcome) = outcome else {
                    stats.aborted = true;
                    break;
                };

                let elapsed_us = req_start.elapsed().as_micros() as u64;
                let sec = start.elapsed().as_secs().min(u32::MAX as u64) as u32 + 1;

                match outcome {
                    Ok((status, bytes)) => {
                        stats.record_request(sec, elapsed_us, bytes, Some(status), None);
                    }
                    Err(err_msg) => {
                        stats.record_request(sec, elapsed_us, 0, None, Some(err_msg));
                    }
                }
            }

            stats
        });
    }

    let mut aborted = *cancel_rx.borrow();
    let mut total_requests: u64 = 0;
    let mut success_count: u64 = 0;
    let mut error_count: u64 = 0;
    let mut network_error_count: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut min_us: u64 = u64::MAX;
    let mut max_us: u64 = 0;
    let mut sum_us: u128 = 0;
    let mut status_map: BTreeMap<u16, u64> = BTreeMap::new();
    let mut timeline_map: BTreeMap<u32, SecAcc> = BTreeMap::new();
    let mut error_map: BTreeMap<String, u64> = BTreeMap::new();
    let mut all_samples_us: Vec<u64> = Vec::new();

    while let Some(joined) = join_set.join_next().await {
        let ws = joined.map_err(|e| OxiError::Execution(format!("压测工作线程异常退出: {e}")))?;
        aborted |= ws.aborted;
        total_requests += ws.total_requests;
        success_count += ws.success_count;
        error_count += ws.error_count;
        network_error_count += ws.network_error_count;
        total_bytes += ws.total_bytes;
        if ws.total_requests > 0 {
            min_us = min_us.min(ws.min_us);
            max_us = max_us.max(ws.max_us);
            sum_us += ws.sum_us;
        }
        for (k, v) in ws.status_counts {
            *status_map.entry(k).or_insert(0) += v;
        }
        for (sec, acc) in ws.timeline {
            let entry = timeline_map.entry(sec).or_default();
            entry.count += acc.count;
            entry.errors += acc.errors;
            entry.sum_us += acc.sum_us;
        }
        for (msg, cnt) in ws.errors {
            *error_map.entry(msg).or_insert(0) += cnt;
        }
        all_samples_us.extend(ws.samples_us);
    }

    let elapsed = start.elapsed();
    let elapsed_ms = elapsed.as_millis() as u64;
    let elapsed_secs = elapsed.as_secs_f64().max(0.001);

    all_samples_us.sort_unstable();

    let (min_ms, max_ms, avg_ms, p50_ms, p90_ms, p95_ms, p99_ms) = if total_requests == 0 {
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    } else {
        (
            round2(min_us as f64 / 1000.0),
            round2(max_us as f64 / 1000.0),
            round2((sum_us as f64 / total_requests as f64) / 1000.0),
            round2(percentile_us(&all_samples_us, 0.50) / 1000.0),
            round2(percentile_us(&all_samples_us, 0.90) / 1000.0),
            round2(percentile_us(&all_samples_us, 0.95) / 1000.0),
            round2(percentile_us(&all_samples_us, 0.99) / 1000.0),
        )
    };

    let qps = round2(total_requests as f64 / elapsed_secs);
    let success_rate_pct = if total_requests == 0 {
        0.0
    } else {
        round2(success_count as f64 * 100.0 / total_requests as f64)
    };

    let status_counts: Vec<StatusCountEntry> = status_map
        .into_iter()
        .map(|(status, count)| StatusCountEntry { status, count })
        .collect();

    let latency_buckets = build_latency_buckets(&all_samples_us);

    let single_subsecond = elapsed_secs < 1.0 && timeline_map.len() <= 1;
    let timeline: Vec<LoadTestTimelinePoint> = timeline_map
        .into_iter()
        .map(|(sec, acc)| {
            let rps = if single_subsecond {
                round2(acc.count as f64 / elapsed_secs)
            } else {
                round2(acc.count as f64)
            };
            let avg = if acc.count == 0 {
                0.0
            } else {
                round2((acc.sum_us as f64 / acc.count as f64) / 1000.0)
            };
            LoadTestTimelinePoint {
                sec,
                rps,
                avg_ms: avg,
                errors: acc.errors,
            }
        })
        .collect();

    let mut error_pairs: Vec<(String, u64)> = error_map.into_iter().collect();
    error_pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let sample_errors: Vec<String> = error_pairs
        .into_iter()
        .take(10)
        .map(|(msg, count)| format!("{msg}（×{count}）"))
        .collect();

    let mut result = LoadTestResult {
        name: cfg.name.clone(),
        method: cfg.method_str.clone(),
        url: cfg.url.to_string(),
        concurrency: cfg.concurrency,
        aborted,
        total_requests,
        success_count,
        error_count,
        network_error_count,
        success_rate_pct,
        elapsed_ms,
        qps,
        total_bytes,
        avg_ms,
        min_ms,
        max_ms,
        p50_ms,
        p90_ms,
        p95_ms,
        p99_ms,
        status_counts,
        latency_buckets,
        timeline,
        sample_errors,
        markdown_report: String::new(),
    };
    result.markdown_report = generate_markdown_report(&result);
    Ok(result)
}

/// 等待取消信号变为 `true`。
async fn wait_for_cancel(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

/// 发送单个请求并流式排空响应体，确保连接池安全复用且不滞留大响应内存。
async fn execute_single_request(builder: reqwest::RequestBuilder) -> Result<(u16, u64), String> {
    let mut resp = builder.send().await.map_err(|e| {
        if e.is_timeout() {
            "请求超时".to_string()
        } else if e.is_connect() {
            "连接目标失败".to_string()
        } else {
            truncate_error(&e.to_string())
        }
    })?;
    let status = resp.status().as_u16();
    let mut bytes: u64 = 0;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取响应流失败: {}", truncate_error(&e.to_string())))?
    {
        bytes += chunk.len() as u64;
    }
    Ok((status, bytes))
}

fn truncate_error(msg: &str) -> String {
    let max_chars = 120;
    if msg.chars().count() <= max_chars {
        msg.to_string()
    } else {
        let mut s: String = msg.chars().take(max_chars).collect();
        s.push('…');
        s
    }
}

fn percentile_us(sorted: &[u64], ratio: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * ratio).round() as usize;
    sorted[idx.min(sorted.len() - 1)] as f64
}

fn build_latency_buckets(sorted_us: &[u64]) -> Vec<LatencyBucket> {
    if sorted_us.is_empty() {
        return Vec::new();
    }
    let total = sorted_us.len() as f64;
    let min_ms = sorted_us[0] as f64 / 1000.0;
    let max_ms = sorted_us[sorted_us.len() - 1] as f64 / 1000.0;

    if (max_ms - min_ms).abs() < 0.01 {
        return vec![LatencyBucket {
            label: format!("{min_ms:.2} ms"),
            count: sorted_us.len() as u64,
            ratio_pct: 100.0,
        }];
    }

    let step = (max_ms - min_ms) / HISTOGRAM_BUCKETS as f64;
    let mut counts = [0u64; HISTOGRAM_BUCKETS];
    for &us in sorted_us {
        let ms = us as f64 / 1000.0;
        let idx = ((ms - min_ms) / step).floor() as usize;
        counts[idx.min(HISTOGRAM_BUCKETS - 1)] += 1;
    }

    counts
        .into_iter()
        .enumerate()
        .map(|(i, count)| {
            let low = min_ms + step * i as f64;
            let high = if i + 1 == HISTOGRAM_BUCKETS {
                max_ms
            } else {
                min_ms + step * (i + 1) as f64
            };
            LatencyBucket {
                label: format!("{low:.2}-{high:.2} ms"),
                count,
                ratio_pct: round2(count as f64 * 100.0 / total),
            }
        })
        .collect()
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.2} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// 生成中文 Markdown 格式压测报告。
pub fn generate_markdown_report(result: &LoadTestResult) -> String {
    let status_text = if result.aborted {
        "已手动提前停止"
    } else {
        "已完成"
    };
    let generated_at = Utc::now().format("%Y-%m-%d %H:%M:%S UTC");
    let mut md = format!(
        "# OxiHelm HTTP 并发压测报告\n\n\
        - **任务名称**：{}\n\
        - **目标接口**：`{} {}`\n\
        - **并发数 (VUs)**：{}\n\
        - **执行状态**：{}\n\
        - **生成时间**：{}\n\n\
        ## 核心吞吐与稳定性指标\n\n\
        | 指标 | 数值 |\n\
        | :--- | :--- |\n\
        | 总请求数 | {} |\n\
        | 成功数 (2xx/3xx) | {} |\n\
        | 错误数 (4xx/5xx/网络) | {}（其中网络/超时 {}） |\n\
        | 成功率 | {:.2}% |\n\
        | 平均吞吐 (QPS) | {:.2} req/s |\n\
        | 总耗时 | {} ms |\n\
        | 累计响应流量 | {} |\n\n\
        ## 响应延迟分位统计\n\n\
        | Min | Avg | P50 | P90 | P95 | P99 | Max |\n\
        | :---: | :---: | :---: | :---: | :---: | :---: | :---: |\n\
        | {:.2} ms | {:.2} ms | {:.2} ms | {:.2} ms | {:.2} ms | {:.2} ms | {:.2} ms |\n",
        result.name,
        result.method,
        result.url,
        result.concurrency,
        status_text,
        generated_at,
        result.total_requests,
        result.success_count,
        result.error_count,
        result.network_error_count,
        result.success_rate_pct,
        result.qps,
        result.elapsed_ms,
        format_bytes(result.total_bytes),
        result.min_ms,
        result.avg_ms,
        result.p50_ms,
        result.p90_ms,
        result.p95_ms,
        result.p99_ms,
        result.max_ms,
    );

    if !result.status_counts.is_empty() {
        md.push_str("\n## 状态码分布\n\n| HTTP 状态码 | 次数 |\n| :---: | :---: |\n");
        for entry in &result.status_counts {
            md.push_str(&format!("| {} | {} |\n", entry.status, entry.count));
        }
    }

    if !result.sample_errors.is_empty() {
        md.push_str("\n## 代表性错误样本\n\n");
        for err in &result.sample_errors {
            md.push_str(&format!("- {err}\n"));
        }
    }

    md
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::EnvironmentTag;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_concurrent_mock_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let counter = Arc::new(AtomicUsize::new(0));

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let seq = counter.fetch_add(1, Ordering::Relaxed) + 1;
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let (status_line, body) = if seq.is_multiple_of(10) {
                        ("500 Internal Server Error", r#"{"error":"boom"}"#)
                    } else {
                        ("200 OK", r#"{"ok":true}"#)
                    };
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        (format!("http://{addr}/bench"), handle)
    }

    #[tokio::test]
    async fn test_load_test_total_requests_and_percentiles() {
        let (url, server) = spawn_concurrent_mock_server().await;
        let (_tx, rx) = watch::channel(false);

        let result = run_load_test(
            &LoadTestInput {
                name: "回环并发基准".to_string(),
                method: "GET".to_string(),
                url,
                headers: vec![],
                body: None,
                mode: LoadTestMode::TotalRequests,
                concurrency: 5,
                total_requests: Some(30),
                duration_secs: None,
                ramp_up_secs: Some(0),
                timeout_ms: Some(5000),
                follow_redirects: false,
                env: EnvironmentTag::Dev,
                confirmed: true,
                confirm_phrase: None,
            },
            rx,
        )
        .await
        .unwrap();

        assert!(!result.aborted);
        assert_eq!(result.total_requests, 30);
        assert_eq!(result.success_count, 27);
        assert_eq!(result.error_count, 3);
        assert_eq!(result.network_error_count, 0);
        assert!(result.qps > 0.0);
        assert!(result.min_ms <= result.p50_ms);
        assert!(result.p50_ms <= result.p95_ms);
        assert!(result.p95_ms <= result.p99_ms);
        assert!(result.p99_ms <= result.max_ms);
        assert!(!result.latency_buckets.is_empty());
        assert!(!result.timeline.is_empty());
        assert!(result
            .status_counts
            .iter()
            .any(|s| s.status == 200 && s.count == 27));
        assert!(result
            .status_counts
            .iter()
            .any(|s| s.status == 500 && s.count == 3));
        assert!(result.markdown_report.contains("QPS"));
        assert!(result.markdown_report.contains("P95"));

        server.abort();
    }

    #[tokio::test]
    async fn test_load_test_duration_mode_and_cancel() {
        let (url, server) = spawn_concurrent_mock_server().await;
        let (tx, rx) = watch::channel(false);

        let canceller = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let _ = tx.send(true);
        });

        let started = Instant::now();
        let result = run_load_test(
            &LoadTestInput {
                name: "持续模式取消测试".to_string(),
                method: "GET".to_string(),
                url,
                headers: vec![],
                body: None,
                mode: LoadTestMode::DurationSecs,
                concurrency: 4,
                total_requests: None,
                duration_secs: Some(15),
                ramp_up_secs: Some(0),
                timeout_ms: Some(3000),
                follow_redirects: false,
                env: EnvironmentTag::Dev,
                confirmed: true,
                confirm_phrase: None,
            },
            rx,
        )
        .await
        .unwrap();

        canceller.await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(result.aborted);
        assert!(result.total_requests > 0);
        assert!(result.markdown_report.contains("已手动提前停止"));

        server.abort();
    }

    #[test]
    fn test_load_test_validation_limits() {
        let base = LoadTestInput {
            name: "校验测试".to_string(),
            method: "GET".to_string(),
            url: "http://127.0.0.1:8080/ping".to_string(),
            headers: vec![],
            body: None,
            mode: LoadTestMode::TotalRequests,
            concurrency: 10,
            total_requests: Some(50),
            duration_secs: Some(10),
            ramp_up_secs: Some(0),
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: true,
            confirm_phrase: None,
        };

        assert!(validate_load_test_input(&base).is_ok());

        let mut bad_scheme = base.clone();
        bad_scheme.url = "ftp://example.com/file".to_string();
        assert!(validate_load_test_input(&bad_scheme).is_err());

        let mut bad_vu = base.clone();
        bad_vu.concurrency = 201;
        assert!(validate_load_test_input(&bad_vu).is_err());

        let mut bad_total = base.clone();
        bad_total.total_requests = Some(20_001);
        assert!(validate_load_test_input(&bad_total).is_err());

        let mut bad_dur = base.clone();
        bad_dur.mode = LoadTestMode::DurationSecs;
        bad_dur.duration_secs = Some(61);
        assert!(validate_load_test_input(&bad_dur).is_err());

        let mut bad_ramp = base;
        bad_ramp.mode = LoadTestMode::DurationSecs;
        bad_ramp.duration_secs = Some(5);
        bad_ramp.ramp_up_secs = Some(5);
        assert!(validate_load_test_input(&bad_ramp).is_err());
    }
}
