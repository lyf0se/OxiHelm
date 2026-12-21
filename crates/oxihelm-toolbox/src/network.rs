//! 手动触发的网络检测引擎（出口信息、多地参考节点延迟、ICMP/TCP 诊断与网页 TTFB 测速）。
//!
//! 严格遵循零后台遥测原则：所有外网请求仅在用户主动点击按钮时执行。

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use oxihelm_types::{
    HttpSpeedTestResult, NetworkDiagnoseResult, NetworkEgressInfo, NetworkLatencyNode, OxiError,
    OxiResult, UrlTimingHeader, UrlTimingResult,
};
use reqwest::Client;
use tokio::net::{lookup_host, TcpStream};
use tokio::time::timeout;
use url::Url;

const MAX_SPEED_TEST_BYTES: usize = 2 * 1024 * 1024;

/// 规范化用户输入的主机名或 IP（自动去除协议前缀、路径及端口后缀）。
pub fn normalize_host(raw: &str) -> OxiResult<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return Err(OxiError::Validation("请输入域名或 IP 地址".to_string()));
    }
    if let Some(rest) = s.strip_prefix("https://") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix("http://") {
        s = rest;
    }
    let s = s.split(['/', '?', '#']).next().unwrap_or("").trim();

    let host = if s.starts_with('[') {
        match s.find(']') {
            Some(end) => &s[..=end],
            None => return Err(OxiError::Validation("IPv6 地址格式无效".to_string())),
        }
    } else if s.matches(':').count() == 1 {
        s.split(':').next().unwrap_or("").trim()
    } else {
        s
    };

    if host.is_empty() {
        return Err(OxiError::Validation("主机名不能为空".to_string()));
    }
    let valid_chars = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']' | '_'));
    if !valid_chars || host.starts_with('-') {
        return Err(OxiError::Validation(
            "主机名包含非法字符，仅允许域名或 IP 地址".to_string(),
        ));
    }
    Ok(host.to_string())
}

/// 根据 0~100 的风险分返回对应的纯净度档位标签。
pub fn risk_label_for_score(score: u8) -> &'static str {
    match score {
        0..=16 => "极度纯净",
        17..=33 => "纯净",
        34..=50 => "中性",
        51..=66 => "轻微",
        67..=83 => "稍高",
        _ => "极高",
    }
}

/// 手动检测当前本机出口 IP、ASN、运营商与纯净度估算。
pub async fn detect_egress_info() -> OxiResult<NetworkEgressInfo> {
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("OxiHelm-NetworkCheck/0.1")
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 HTTP 客户端失败: {e}")))?;

    if let Ok(info) = query_ip_api(&client).await {
        return Ok(info);
    }
    if let Ok(info) = query_ip_who_is(&client).await {
        return Ok(info);
    }

    Err(OxiError::Execution(
        "无法获取当前出口信息，请检查网络连接或本地代理设置".to_string(),
    ))
}

async fn query_ip_api(client: &Client) -> OxiResult<NetworkEgressInfo> {
    let url = "http://ip-api.com/json/?lang=zh-CN&fields=status,message,country,regionName,city,isp,org,as,hosting,proxy,mobile,query";
    let v: serde_json::Value = client
        .get(url)
        .send()
        .await
        .map_err(|e| OxiError::Execution(e.to_string()))?
        .json()
        .await
        .map_err(|e| OxiError::Execution(e.to_string()))?;

    if v.get("status").and_then(|s| s.as_str()) != Some("success") {
        let msg = v
            .get("message")
            .and_then(|s| s.as_str())
            .unwrap_or("查询失败");
        return Err(OxiError::Execution(msg.to_string()));
    }

    let ip = v
        .get("query")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let country = v
        .get("country")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let region = v
        .get("regionName")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let city = v
        .get("city")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let isp = v
        .get("isp")
        .and_then(|s| s.as_str())
        .or_else(|| v.get("org").and_then(|s| s.as_str()))
        .unwrap_or("未知运营商")
        .to_string();
    let asn = v
        .get("as")
        .and_then(|s| s.as_str())
        .unwrap_or("未知 ASN")
        .to_string();
    let hosting = v.get("hosting").and_then(|b| b.as_bool()).unwrap_or(false);
    let proxy = v.get("proxy").and_then(|b| b.as_bool()).unwrap_or(false);
    let mobile = v.get("mobile").and_then(|b| b.as_bool()).unwrap_or(false);

    let line_type = if hosting {
        "机房/托管".to_string()
    } else if mobile {
        "移动网络".to_string()
    } else {
        "住宅/宽带".to_string()
    };

    let risk_score = estimate_risk_score(&isp, hosting, proxy);
    Ok(NetworkEgressInfo {
        ip,
        country,
        region,
        city,
        isp,
        asn,
        line_type,
        is_native_ip: Some(!hosting && !proxy),
        is_shared: Some(hosting || proxy),
        risk_score,
        risk_label: risk_label_for_score(risk_score).to_string(),
        checked_at_ms: now_millis(),
    })
}

async fn query_ip_who_is(client: &Client) -> OxiResult<NetworkEgressInfo> {
    let v: serde_json::Value = client
        .get("https://ipwho.is/")
        .send()
        .await
        .map_err(|e| OxiError::Execution(e.to_string()))?
        .json()
        .await
        .map_err(|e| OxiError::Execution(e.to_string()))?;

    if v.get("success").and_then(|b| b.as_bool()) == Some(false) {
        return Err(OxiError::Execution("ipwho.is 返回失败".to_string()));
    }

    let ip = v
        .get("ip")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let country = v
        .get("country")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let region = v
        .get("region")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let city = v
        .get("city")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let conn = v.get("connection");
    let isp = conn
        .and_then(|c| c.get("isp"))
        .and_then(|s| s.as_str())
        .unwrap_or("未知运营商")
        .to_string();
    let asn = conn
        .and_then(|c| c.get("asn"))
        .map(|a| format!("AS{}", a.as_u64().unwrap_or(0)))
        .unwrap_or_else(|| "未知 ASN".to_string());
    let sec = v.get("security");
    let hosting = sec
        .and_then(|s| s.get("hosting"))
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    let proxy = sec
        .and_then(|s| s.get("proxy"))
        .and_then(|b| b.as_bool())
        .unwrap_or(false);

    let line_type = if hosting {
        "机房/托管".to_string()
    } else {
        "住宅/宽带".to_string()
    };
    let risk_score = estimate_risk_score(&isp, hosting, proxy);

    Ok(NetworkEgressInfo {
        ip,
        country,
        region,
        city,
        isp,
        asn,
        line_type,
        is_native_ip: if sec.is_some() {
            Some(!hosting && !proxy)
        } else {
            None
        },
        is_shared: if sec.is_some() {
            Some(hosting || proxy)
        } else {
            None
        },
        risk_score,
        risk_label: risk_label_for_score(risk_score).to_string(),
        checked_at_ms: now_millis(),
    })
}

fn estimate_risk_score(isp: &str, hosting: bool, proxy: bool) -> u8 {
    let mut score: i32 = 10;
    if proxy {
        score += 35;
    }
    if hosting {
        score += 25;
    }
    let lower = isp.to_ascii_lowercase();
    let cloud_keywords = [
        "cloudflare",
        "amazon",
        "aws",
        "google",
        "digitalocean",
        "vultr",
        "linode",
        "hetzner",
        "oracle",
        "aliyun",
        "alibaba",
        "tencent",
        "azure",
        "microsoft",
    ];
    if cloud_keywords.iter().any(|kw| lower.contains(kw)) {
        score += 15;
    }
    score.clamp(5, 98) as u8
}

/// 并发执行 DNS 解析、目标端口 TCP 探测、静默 Ping 以及多地区参考节点延迟检测。
pub async fn diagnose_network(
    raw_host: &str,
    port: Option<u16>,
) -> OxiResult<NetworkDiagnoseResult> {
    let host = normalize_host(raw_host)?;
    if matches!(port, Some(0)) {
        return Err(OxiError::Validation(
            "端口号须在 1 至 65535 之间".to_string(),
        ));
    }

    let target_ports: Vec<u16> = match port {
        Some(p) => vec![p],
        None => vec![80, 443],
    };

    let dns_lookup_host = host.clone();
    let dns_task = tokio::spawn(async move {
        let mut ips = Vec::new();
        if let Ok(Ok(addrs)) = timeout(
            Duration::from_secs(3),
            lookup_host((dns_lookup_host.as_str(), 80)),
        )
        .await
        {
            for addr in addrs {
                let ip = addr.ip().to_string();
                if !ips.contains(&ip) {
                    ips.push(ip);
                }
            }
        }
        ips
    });

    let ping_host = host.clone();
    let ping_task = tokio::task::spawn_blocking(move || run_silent_ping(&ping_host));

    // 目标端口探测任务
    let mut target_handles = Vec::new();
    for p in &target_ports {
        let h = host.clone();
        let pv = *p;
        target_handles.push(tokio::spawn(async move {
            probe_tcp_node("本机", format!("目标 :{pv}"), h, pv).await
        }));
    }

    // 多地区参考节点 TCP 延迟探测
    let ref_specs: [(&str, &str, &str, u16); 6] = [
        ("国内", "阿里 DNS", "223.5.5.5", 53),
        ("国内", "腾讯 DNS", "119.29.29.29", 53),
        ("港澳台", "台湾 HiNet", "168.95.1.1", 53),
        ("港澳台", "Cloudflare 亚太", "1.0.0.1", 443),
        ("海外", "Cloudflare 全球", "1.1.1.1", 443),
        ("海外", "Google DNS", "8.8.8.8", 443),
    ];
    let mut ref_handles = Vec::new();
    for (region, label, ref_host, ref_port) in ref_specs {
        ref_handles.push(tokio::spawn(async move {
            probe_tcp_node(region, label.to_string(), ref_host.to_string(), ref_port).await
        }));
    }

    let resolved_ips = dns_task.await.unwrap_or_default();
    let (ping_ok, ping_total, ping_avg_ms, ping_msg) =
        ping_task
            .await
            .unwrap_or((0, 3, None, "Ping 检测执行失败".to_string()));

    let mut nodes = Vec::new();
    // 首条记录展示本机对目标主机的 ICMP Ping 结果
    nodes.push(NetworkLatencyNode {
        region: "本机".to_string(),
        label: "ICMP Ping".to_string(),
        target: host.clone(),
        reachable: ping_ok > 0,
        latency_ms: ping_avg_ms,
        message: ping_msg,
    });

    let mut target_ok_count = 0usize;
    for h in target_handles {
        if let Ok(node) = h.await {
            if node.reachable {
                target_ok_count += 1;
            }
            nodes.push(node);
        }
    }

    let mut domestic_samples = Vec::new();
    let mut overseas_samples = Vec::new();
    for h in ref_handles {
        if let Ok(node) = h.await {
            if let Some(ms) = node.latency_ms {
                if node.region == "国内" {
                    domestic_samples.push(ms);
                } else if node.region == "海外" {
                    overseas_samples.push(ms);
                }
            }
            nodes.push(node);
        }
    }

    let domestic_avg_ms = avg_u64(&domestic_samples);
    let overseas_avg_ms = avg_u64(&overseas_samples);

    let (level, summary) = if ping_ok == 0 && target_ok_count == 0 {
        (
            "error".to_string(),
            "无法连通目标主机或指定端口，请检查防火墙、安全组或公网端口映射".to_string(),
        )
    } else if target_ok_count < target_ports.len() || ping_ok < ping_total {
        (
            "warn".to_string(),
            format!(
                "目标部分可达：Ping {ping_ok}/{ping_total}，端口连通 {target_ok_count}/{}；可结合多地参考延迟判断是否为局部线路问题",
                target_ports.len()
            ),
        )
    } else {
        (
            "ok".to_string(),
            format!(
                "目标主机与端口检测正常（Ping {ping_ok}/{ping_total}，端口 {target_ok_count}/{} 均可达）",
                target_ports.len()
            ),
        )
    };

    Ok(NetworkDiagnoseResult {
        target: host,
        port,
        resolved_ips,
        ping_success_count: ping_ok,
        ping_total_count: ping_total,
        domestic_avg_ms,
        overseas_avg_ms,
        summary,
        level,
        nodes,
    })
}

/// 测试指定网页 URL 的 TTFB（首字节时间）、总耗时、状态码及响应体积（上限 2 MB）。
pub async fn http_speed_test(raw_url: &str) -> OxiResult<HttpSpeedTestResult> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("请输入要测速的网址或域名".to_string()));
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        Url::parse(&candidate).map_err(|e| OxiError::Validation(format!("URL 格式无效: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(OxiError::Validation(
            "仅支持 http:// 或 https:// 协议测速".to_string(),
        ));
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("OxiHelm-SpeedTest/0.1")
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化测速客户端失败: {e}")))?;

    let start = Instant::now();
    let mut resp = client
        .get(parsed.as_str())
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("网页测速请求失败: {e}")))?;
    let ttfb_ms = start.elapsed().as_millis() as u64;
    let status = resp.status().as_u16();

    let mut size_bytes = 0usize;
    let mut truncated = false;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| OxiError::Execution(format!("读取测速响应失败: {e}")))?
    {
        size_bytes += chunk.len();
        if size_bytes >= MAX_SPEED_TEST_BYTES {
            truncated = true;
            break;
        }
    }
    let total_ms = start.elapsed().as_millis() as u64;

    let message = if truncated {
        format!("HTTP {status} · 首字节 {ttfb_ms} ms · 已采样前 2 MB 数据")
    } else {
        format!("HTTP {status} · 首字节 {ttfb_ms} ms · 总耗时 {total_ms} ms")
    };

    Ok(HttpSpeedTestResult {
        url: parsed.to_string(),
        status,
        ttfb_ms,
        total_ms,
        size_bytes,
        message,
    })
}

/// 分阶段分析指定 URL 的请求耗时（DNS / TCP / TTFB / 下载 / 总耗时，零浏览器 CORS 限制）。
pub async fn analyze_url_timing(raw_url: &str) -> OxiResult<UrlTimingResult> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("请输入要分析的 URL 地址".to_string()));
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        Url::parse(&candidate).map_err(|e| OxiError::Validation(format!("URL 格式无效: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(OxiError::Validation(
            "仅支持 http:// 或 https:// 协议计时分析".to_string(),
        ));
    }

    let host = parsed.host_str().unwrap_or_default().to_string();
    let clean_host = host.trim_matches(|c| c == '[' || c == ']').to_string();
    let port = parsed
        .port_or_known_default()
        .unwrap_or(if parsed.scheme() == "https" { 443 } else { 80 });

    let total_start = Instant::now();

    // 阶段 1：DNS 解析
    let dns_start = Instant::now();
    let mut resolved_ips = Vec::new();
    let mut first_addr = None;
    if let Ok(Ok(addrs)) = timeout(
        Duration::from_secs(3),
        lookup_host((clean_host.as_str(), port)),
    )
    .await
    {
        for addr in addrs {
            if first_addr.is_none() {
                first_addr = Some(addr);
            }
            let ip = addr.ip().to_string();
            if !resolved_ips.contains(&ip) {
                resolved_ips.push(ip);
            }
        }
    }
    let dns_ms = dns_start.elapsed().as_millis() as u64;

    // 阶段 2：TCP 建连探测
    let tcp_ms = if let Some(addr) = first_addr {
        let tcp_start = Instant::now();
        match timeout(Duration::from_secs(3), TcpStream::connect(addr)).await {
            Ok(Ok(_stream)) => Some(tcp_start.elapsed().as_millis() as u64),
            _ => None,
        }
    } else {
        None
    };

    // 阶段 3：完整 HTTP GET（TTFB + 下载采样上限 2 MB）
    let client = Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("OxiHelm-UrlTiming/0.1")
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化 HTTP 客户端失败: {e}")))?;

    let req_start = Instant::now();
    let mut resp = client
        .get(parsed.as_str())
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("请求 URL 失败: {e}")))?;
    let ttfb_ms = req_start.elapsed().as_millis() as u64;

    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let http_version = format!("{:?}", resp.version());
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let headers: Vec<UrlTimingHeader> = resp
        .headers()
        .iter()
        .take(20)
        .map(|(k, v)| UrlTimingHeader {
            key: k.to_string(),
            value: v.to_str().unwrap_or("<binary>").to_string(),
        })
        .collect();

    let dl_start = Instant::now();
    let mut size_bytes = 0usize;
    let mut truncated = false;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| OxiError::Execution(format!("读取响应体失败: {e}")))?
    {
        size_bytes += chunk.len();
        if size_bytes >= MAX_SPEED_TEST_BYTES {
            truncated = true;
            break;
        }
    }
    let download_ms = dl_start.elapsed().as_millis() as u64;
    let total_ms = total_start.elapsed().as_millis() as u64;

    let tcp_label = tcp_ms
        .map(|ms| format!("{ms} ms"))
        .unwrap_or_else(|| "失败".to_string());
    let message = if truncated {
        format!(
            "HTTP {status} · DNS {dns_ms} ms · TCP {tcp_label} · TTFB {ttfb_ms} ms · 已采样前 2 MB"
        )
    } else {
        format!(
            "HTTP {status} · DNS {dns_ms} ms · TCP {tcp_label} · TTFB {ttfb_ms} ms · 下载 {download_ms} ms"
        )
    };

    Ok(UrlTimingResult {
        url: parsed.to_string(),
        final_url,
        status,
        http_version,
        resolved_ips,
        dns_ms,
        tcp_ms,
        ttfb_ms,
        download_ms,
        total_ms,
        size_bytes,
        content_type,
        headers,
        message,
    })
}

async fn probe_tcp_node(
    region: &str,
    label: String,
    host: String,
    port: u16,
) -> NetworkLatencyNode {
    let target = format!("{host}:{port}");
    let clean_host = host.trim_matches(|c| c == '[' || c == ']').to_string();
    let start = Instant::now();
    match timeout(
        Duration::from_millis(2500),
        TcpStream::connect((clean_host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(_stream)) => {
            let ms = start.elapsed().as_millis() as u64;
            NetworkLatencyNode {
                region: region.to_string(),
                label,
                target,
                reachable: true,
                latency_ms: Some(ms),
                message: format!("TCP 连通 ({ms} ms)"),
            }
        }
        Ok(Err(e)) => NetworkLatencyNode {
            region: region.to_string(),
            label,
            target,
            reachable: false,
            latency_ms: None,
            message: format!("连接失败: {e}"),
        },
        Err(_) => NetworkLatencyNode {
            region: region.to_string(),
            label,
            target,
            reachable: false,
            latency_ms: None,
            message: "连接超时 (>2500ms)".to_string(),
        },
    }
}

fn run_silent_ping(host: &str) -> (u32, u32, Option<u64>, String) {
    use std::process::Command;

    #[cfg(target_os = "windows")]
    let output = {
        use std::os::windows::process::CommandExt;
        Command::new("ping")
            .args(["-n", "3", "-w", "1200", host])
            .creation_flags(0x0800_0000)
            .output()
    };

    #[cfg(not(target_os = "windows"))]
    let output = Command::new("ping")
        .args(["-c", "3", "-W", "2", host])
        .output();

    let output = match output {
        Ok(o) => o,
        Err(e) => return (0, 3, None, format!("无法调用 ping 命令: {e}")),
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut rtts = Vec::new();
    for line in stdout.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(ms) = parse_ping_rtt_ms(&lower) {
            rtts.push(ms);
        }
    }

    let ok_count = (rtts.len() as u32).min(3);
    let avg_ms = avg_u64(&rtts);
    let msg = match avg_ms {
        Some(ms) => format!("成功 {ok_count}/3 · 平均 {ms} ms"),
        None => "无响应（可能禁 Ping 或不可达）".to_string(),
    };
    (ok_count, 3, avg_ms, msg)
}

fn parse_ping_rtt_ms(lower_line: &str) -> Option<u64> {
    // 同时兼容英文 `time=12ms` / `time<1ms` 与中文系统输出 `时间=12ms` / `时间<1ms`
    for token in lower_line.split_whitespace() {
        if let Some(rest) = token
            .strip_prefix("time=")
            .or_else(|| token.strip_prefix("time<"))
        {
            let digits: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if let Ok(val) = digits.parse::<f64>() {
                return Some(val.round() as u64);
            }
        }
    }
    if let Some(pos) = lower_line
        .find("时间=")
        .or_else(|| lower_line.find("时间<"))
    {
        let after = &lower_line[pos + "时间=".len()..];
        let digits: String = after
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        if let Ok(val) = digits.parse::<f64>() {
            return Some(val.round() as u64);
        }
    }
    None
}

fn avg_u64(samples: &[u64]) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    let sum: u64 = samples.iter().sum();
    Some(sum / samples.len() as u64)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_host() {
        assert_eq!(
            normalize_host("https://example.com:8443/path?a=1").unwrap(),
            "example.com"
        );
        assert_eq!(
            normalize_host("http://127.0.0.1:8080/api").unwrap(),
            "127.0.0.1"
        );
        assert_eq!(normalize_host("[::1]:8080").unwrap(), "[::1]");
        assert!(normalize_host("").is_err());
        assert!(normalize_host("example.com;rm -rf /").is_err());
    }

    #[test]
    fn test_risk_label_for_score() {
        assert_eq!(risk_label_for_score(10), "极度纯净");
        assert_eq!(risk_label_for_score(25), "纯净");
        assert_eq!(risk_label_for_score(42), "中性");
        assert_eq!(risk_label_for_score(60), "轻微");
        assert_eq!(risk_label_for_score(75), "稍高");
        assert_eq!(risk_label_for_score(95), "极高");
    }

    #[test]
    fn test_parse_ping_rtt_ms() {
        assert_eq!(
            parse_ping_rtt_ms("reply from 1.1.1.1: bytes=32 time=23ms ttl=54"),
            Some(23)
        );
        assert_eq!(
            parse_ping_rtt_ms("reply from 127.0.0.1: bytes=32 time<1ms ttl=128"),
            Some(1)
        );
        assert_eq!(
            parse_ping_rtt_ms("64 bytes from 8.8.8.8: icmp_seq=1 ttl=57 time=14.6 ms"),
            Some(15)
        );
        assert_eq!(
            parse_ping_rtt_ms("来自 223.5.5.5 的回复: 字节=32 时间=9ms ttl=117"),
            Some(9)
        );
    }

    #[tokio::test]
    async fn test_analyze_url_timing_validation() {
        assert!(analyze_url_timing("").await.is_err());
        assert!(analyze_url_timing("ftp://example.com").await.is_err());
        assert!(analyze_url_timing("javascript:alert(1)").await.is_err());
    }
}
