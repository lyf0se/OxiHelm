//! 纯 Rust 本地 MITM HTTP/HTTPS 抓包代理引擎（基于 `hyper 1` + `tokio-rustls (ring)` + `reqwest`）。
//!
//! 安全边界：
//! - 固定绑定本地环回 `127.0.0.1:<port>`，绝不暴露给局域网或公网；
//! - 绝不擅自修改操作系统全局代理设置，仅提供显式端口与接入命令；
//! - 转发客户端显式设置 `.no_proxy()` 防止代理死循环；
//! - 捕获缓冲采用有界 `VecDeque`（默认 500 条，上限 2000 条），Body 预览截断至 256KB。

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use oxihelm_types::{
    CapturedHttpDetail, CapturedHttpSummary, HttpHeader, MitmCaInfo, MitmListFilter,
    MitmProxyStatus, MitmStartInput, OxiError, OxiResult,
};
use reqwest::redirect::Policy;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
use uuid::Uuid;

use crate::ca::{normalize_host, LocalCaAuthority};
use crate::sys_proxy;

/// 默认有界捕获缓冲区容量。
const DEFAULT_MAX_ENTRIES: usize = 500;
/// 预览正文最大保存字节数（256 KB）。
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
/// 单次列表返回默认上限。
const DEFAULT_LIST_LIMIT: usize = 200;

/// 抓包记录有界环形缓冲存储。
struct CaptureStore {
    entries: VecDeque<CapturedHttpDetail>,
    max_entries: usize,
    total_seen: u64,
}

impl CaptureStore {
    fn new(max_entries: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            max_entries,
            total_seen: 0,
        }
    }

    fn reset_limit(&mut self, max_entries: usize) {
        self.max_entries = max_entries;
        while self.entries.len() > self.max_entries {
            self.entries.pop_front();
        }
    }

    fn push(&mut self, mut detail: CapturedHttpDetail) -> CapturedHttpSummary {
        self.total_seen += 1;
        detail.summary.seq = self.total_seen;
        let summary = detail.summary.clone();
        self.entries.push_back(detail);
        while self.entries.len() > self.max_entries {
            self.entries.pop_front();
        }
        summary
    }
}

/// 活跃代理运行时句柄。
struct ActiveProxy {
    listen_addr: String,
    port: u16,
    allow_insecure_upstream: bool,
    system_proxy_active: bool,
    shutdown_tx: watch::Sender<bool>,
    accept_task: JoinHandle<()>,
}

/// 本地 MITM HTTPS 抓包代理管理器（可被 `OxiHelmCore` 安全跨线程共享）。
pub struct MitmProxyManager {
    ca_dir: PathBuf,
    ca: RwLock<Option<Arc<LocalCaAuthority>>>,
    runtime: Mutex<Option<ActiveProxy>>,
    store: Arc<RwLock<CaptureStore>>,
    event_tx: broadcast::Sender<CapturedHttpSummary>,
}

impl MitmProxyManager {
    /// 创建抓包管理器（CA 文件按需延迟加载或自动签发于 `<data_dir>/mitm`；若检测到上次崩溃残留的系统代理备份则立即自动还原）。
    pub fn new(data_dir: PathBuf) -> Self {
        let ca_dir = data_dir.join("mitm");
        let _ = sys_proxy::restore_system_proxy_if_needed(&ca_dir);
        let (event_tx, _) = broadcast::channel(256);
        Self {
            ca_dir,
            ca: RwLock::new(None),
            runtime: Mutex::new(None),
            store: Arc::new(RwLock::new(CaptureStore::new(DEFAULT_MAX_ENTRIES))),
            event_tx,
        }
    }

    /// 订阅实时捕获请求摘要事件流（供桌面端实时推流刷新列表，告别高频轮询）。
    pub fn subscribe_captures(&self) -> broadcast::Receiver<CapturedHttpSummary> {
        self.event_tx.subscribe()
    }

    /// 一键将本地私有根 CA 导入当前用户受信任根证书存储。
    pub fn install_ca_cert(&self) -> OxiResult<String> {
        let ca = self.ensure_ca()?;
        let info = ca.info();
        sys_proxy::install_ca_to_current_user_trust(std::path::Path::new(&info.cert_path))
    }

    /// 延迟加载或生成本地私有根 CA。
    fn ensure_ca(&self) -> OxiResult<Arc<LocalCaAuthority>> {
        if let Ok(guard) = self.ca.read() {
            if let Some(existing) = guard.as_ref() {
                return Ok(Arc::clone(existing));
            }
        }
        let created = Arc::new(LocalCaAuthority::load_or_create(&self.ca_dir)?);
        let mut guard = self
            .ca
            .write()
            .map_err(|_| OxiError::Execution("CA 状态锁异常".to_string()))?;
        *guard = Some(Arc::clone(&created));
        Ok(created)
    }

    /// 获取当前代理运行状态与根 CA 信息。
    pub fn status(&self) -> OxiResult<MitmProxyStatus> {
        let ca = self.ensure_ca()?;
        let (captured_count, total_seen) = self
            .store
            .read()
            .map(|s| (s.entries.len(), s.total_seen))
            .unwrap_or((0, 0));

        let guard = self
            .runtime
            .lock()
            .map_err(|_| OxiError::Execution("MITM 代理锁异常".to_string()))?;
        if let Some(active) = guard.as_ref() {
            Ok(MitmProxyStatus {
                running: true,
                listen_addr: active.listen_addr.clone(),
                port: active.port,
                captured_count,
                total_seen,
                allow_insecure_upstream: active.allow_insecure_upstream,
                system_proxy_active: active.system_proxy_active,
                ca: ca.info(),
            })
        } else {
            Ok(MitmProxyStatus {
                running: false,
                listen_addr: "127.0.0.1（未启动）".to_string(),
                port: 0,
                captured_count,
                total_seen,
                allow_insecure_upstream: false,
                system_proxy_active: false,
                ca: ca.info(),
            })
        }
    }

    /// 启动本地 `127.0.0.1` MITM 抓包代理。
    pub async fn start(&self, input: MitmStartInput) -> OxiResult<MitmProxyStatus> {
        if input.port != 0 && input.port < 1024 {
            return Err(OxiError::Validation(format!(
                "监听端口须为 0（随机）或 1024..=65535，当前为 {}",
                input.port
            )));
        }

        {
            let guard = self
                .runtime
                .lock()
                .map_err(|_| OxiError::Execution("MITM 代理锁异常".to_string()))?;
            if guard.is_some() {
                return Err(OxiError::Validation(
                    "MITM 抓包代理已在运行中，请先停止".to_string(),
                ));
            }
        }

        let ca = self.ensure_ca()?;
        let max_entries = input
            .max_entries
            .unwrap_or(DEFAULT_MAX_ENTRIES)
            .clamp(50, 2000);
        if let Ok(mut s) = self.store.write() {
            s.reset_limit(max_entries);
        }

        // 显式关闭系统代理继承，杜绝将流量再次发回自身导致死循环
        let upstream = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .danger_accept_invalid_certs(input.allow_insecure_upstream)
            .build()
            .map_err(|e| OxiError::Execution(format!("初始化 MITM 上游转发客户端失败: {e}")))?;

        let bind_addr: SocketAddr = ([127, 0, 0, 1], input.port).into();
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|e| OxiError::Execution(format!("绑定抓包端口 {bind_addr} 失败: {e}")))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| OxiError::Execution(format!("读取抓包监听地址失败: {e}")))?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let store = Arc::clone(&self.store);
        let ca_for_task = Arc::clone(&ca);
        let event_tx = self.event_tx.clone();

        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            continue;
                        };
                        let ca_conn = Arc::clone(&ca_for_task);
                        let client_conn = upstream.clone();
                        let store_conn = Arc::clone(&store);
                        let tx_conn = event_tx.clone();
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                handle_proxy_request(
                                    req,
                                    Arc::clone(&ca_conn),
                                    client_conn.clone(),
                                    Arc::clone(&store_conn),
                                    tx_conn.clone(),
                                )
                            });
                            let _ = http1::Builder::new()
                                .preserve_header_case(true)
                                .title_case_headers(true)
                                .serve_connection(io, svc)
                                .with_upgrades()
                                .await;
                        });
                    }
                }
            }
        });

        let mut system_proxy_active = false;
        if input.set_system_proxy {
            if let Err(err) = sys_proxy::enable_system_proxy(&self.ca_dir, local_addr.port()) {
                let _ = shutdown_tx.send(true);
                accept_task.abort();
                return Err(err);
            }
            system_proxy_active = true;
        }

        let listen_str = format!("127.0.0.1:{}", local_addr.port());
        let mut guard = self
            .runtime
            .lock()
            .map_err(|_| OxiError::Execution("MITM 代理锁异常".to_string()))?;
        *guard = Some(ActiveProxy {
            listen_addr: listen_str.clone(),
            port: local_addr.port(),
            allow_insecure_upstream: input.allow_insecure_upstream,
            system_proxy_active,
            shutdown_tx,
            accept_task,
        });
        drop(guard);

        self.status()
    }

    /// 停止运行中的 MITM 抓包代理、释放监听端口并还原系统代理（若曾接管）。
    pub fn stop(&self) -> OxiResult<MitmProxyStatus> {
        let active = {
            let mut guard = self
                .runtime
                .lock()
                .map_err(|_| OxiError::Execution("MITM 代理锁异常".to_string()))?;
            guard.take()
        };
        if let Some(proxy) = active {
            let _ = proxy.shutdown_tx.send(true);
            proxy.accept_task.abort();
        }
        let _ = sys_proxy::restore_system_proxy_if_needed(&self.ca_dir);
        self.status()
    }

    /// 重新生成本地私有根 CA（须在代理停止状态下执行）。
    pub fn regenerate_ca(&self) -> OxiResult<MitmCaInfo> {
        {
            let guard = self
                .runtime
                .lock()
                .map_err(|_| OxiError::Execution("MITM 代理锁异常".to_string()))?;
            if guard.is_some() {
                return Err(OxiError::Validation(
                    "请先停止 MITM 抓包代理后再重新生成根证书".to_string(),
                ));
            }
        }
        let regenerated = Arc::new(LocalCaAuthority::regenerate(&self.ca_dir)?);
        let info = regenerated.info();
        let mut guard = self
            .ca
            .write()
            .map_err(|_| OxiError::Execution("CA 状态锁异常".to_string()))?;
        *guard = Some(regenerated);
        Ok(info)
    }

    /// 按最新优先顺序筛选返回捕获列表摘要。
    pub fn list_entries(&self, filter: Option<MitmListFilter>) -> Vec<CapturedHttpSummary> {
        let f = filter.unwrap_or_default();
        let query_lower = f
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase);
        let method_upper = f
            .method
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("ALL"))
            .map(str::to_uppercase);
        let status_group = f
            .status_group
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("ALL"))
            .map(str::to_lowercase);
        let limit = f.limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, 500);

        let Ok(store) = self.store.read() else {
            return Vec::new();
        };
        store
            .entries
            .iter()
            .rev()
            .filter(|item| {
                let s = &item.summary;
                if let Some(ref q) = query_lower {
                    let hay = format!("{} {} {}", s.url, s.host, s.path).to_lowercase();
                    if !hay.contains(q) {
                        return false;
                    }
                }
                if let Some(ref m) = method_upper {
                    if s.method != *m {
                        return false;
                    }
                }
                if let Some(ref g) = status_group {
                    let matched = match g.as_str() {
                        "2xx" => (200..=299).contains(&s.status),
                        "3xx" => (300..=399).contains(&s.status),
                        "4xx" => (400..=499).contains(&s.status),
                        "5xx" => (500..=599).contains(&s.status),
                        "err" => s.status == 0 || s.status >= 400,
                        _ => true,
                    };
                    if !matched {
                        return false;
                    }
                }
                true
            })
            .take(limit)
            .map(|item| item.summary.clone())
            .collect()
    }

    /// 根据 ID 读取单条捕获记录的完整请求与响应详情。
    pub fn get_entry_detail(&self, id: &str) -> OxiResult<CapturedHttpDetail> {
        let store = self
            .store
            .read()
            .map_err(|_| OxiError::Execution("抓包缓冲区锁异常".to_string()))?;
        store
            .entries
            .iter()
            .find(|e| e.summary.id == id)
            .cloned()
            .ok_or_else(|| OxiError::NotFound(format!("未找到捕获条目 `{id}`")))
    }

    /// 清空全部已捕获记录，并返回清空条数。
    pub fn clear_entries(&self) -> usize {
        let Ok(mut store) = self.store.write() else {
            return 0;
        };
        let count = store.entries.len();
        store.entries.clear();
        store.total_seen = 0;
        count
    }

    /// 返回底层根 CA DER 字节（仅供单元测试验证 TLS 信任锚）。
    #[cfg(test)]
    pub(crate) fn ca_cert_der(&self) -> Vec<u8> {
        self.ensure_ca().unwrap().cert_der().to_vec()
    }
}

impl Drop for MitmProxyManager {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.runtime.lock() {
            if let Some(proxy) = guard.take() {
                let _ = proxy.shutdown_tx.send(true);
                proxy.accept_task.abort();
            }
        }
        let _ = sys_proxy::restore_system_proxy_if_needed(&self.ca_dir);
    }
}

/// 分发普通 HTTP 代理请求或 HTTPS `CONNECT` 隧道请求。
async fn handle_proxy_request(
    req: Request<Incoming>,
    ca: Arc<LocalCaAuthority>,
    upstream: reqwest::Client,
    store: Arc<RwLock<CaptureStore>>,
    event_tx: broadcast::Sender<CapturedHttpSummary>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    if req.method() == Method::CONNECT {
        let authority = req
            .uri()
            .authority()
            .map(|a| a.to_string())
            .unwrap_or_default();
        let (host, _port) = split_authority(&authority, 443);
        if host.is_empty() {
            return Ok(plain_response(
                StatusCode::BAD_REQUEST,
                "CONNECT 目标主机非法",
            ));
        }

        let server_cfg = match ca.server_config_for_host(&host) {
            Ok(cfg) => cfg,
            Err(err) => {
                return Ok(plain_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("动态签发域名证书失败: {err}"),
                ));
            }
        };

        // 异步升级 CONNECT 连接并接管解密后的 HTTP/1.1 会话
        tokio::spawn(async move {
            let Ok(upgraded) = hyper::upgrade::on(req).await else {
                return;
            };
            let acceptor = TlsAcceptor::from(server_cfg);
            let Ok(tls_stream) = acceptor.accept(TokioIo::new(upgraded)).await else {
                return;
            };
            let authority_ref = Arc::new(authority);
            let svc = service_fn(move |inner_req| {
                forward_and_capture(
                    inner_req,
                    "https",
                    Some(Arc::clone(&authority_ref)),
                    upstream.clone(),
                    Arc::clone(&store),
                    event_tx.clone(),
                )
            });
            let _ = http1::Builder::new()
                .preserve_header_case(true)
                .title_case_headers(true)
                .serve_connection(TokioIo::new(tls_stream), svc)
                .await;
        });

        return Ok(Response::builder()
            .status(StatusCode::OK)
            .body(Full::new(Bytes::new()))
            .unwrap());
    }

    Ok(
        forward_and_capture(req, "http", None, upstream, store, event_tx)
            .await
            .unwrap_or_else(|e| {
                plain_response(StatusCode::BAD_GATEWAY, &format!("代理转发异常: {e}"))
            }),
    )
}

/// 转发单条解密/明文 HTTP 请求至上游服务器，记录摘要与预览并原样返回客户端。
async fn forward_and_capture(
    req: Request<Incoming>,
    scheme: &str,
    tunnel_authority: Option<Arc<String>>,
    upstream: reqwest::Client,
    store: Arc<RwLock<CaptureStore>>,
    event_tx: broadcast::Sender<CapturedHttpSummary>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    let (parts, incoming_body) = req.into_parts();
    let method_str = parts.method.as_str().to_uppercase();

    let (full_url, host, path) = resolve_target_url(
        scheme,
        tunnel_authority.as_deref().map(String::as_str),
        &parts,
    );
    let raw_req_headers = extract_headers(&parts.headers);

    let req_bytes = incoming_body
        .collect()
        .await
        .map(|c| c.to_bytes())
        .unwrap_or_default();
    let (req_preview, req_truncated, _) = format_body_preview(
        &req_bytes,
        header_value_ci(&raw_req_headers, "content-type"),
    );

    let req_method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = upstream.request(req_method, &full_url);

    // 剔除 hop-by-hop、Host、Content-Length 与 Accept-Encoding（确保明文可读且不破坏客户端解码）
    for (k, v) in &parts.headers {
        let lower = k.as_str().to_ascii_lowercase();
        if is_skip_request_header(&lower) {
            continue;
        }
        builder = builder.header(k.as_str(), v.as_bytes());
    }
    if !req_bytes.is_empty() {
        builder = builder.body(req_bytes.to_vec());
    }

    let started = Instant::now();
    match builder.send().await {
        Ok(resp) => {
            let status_code = resp.status().as_u16();
            let raw_resp_headers = extract_headers(resp.headers());
            let content_type =
                header_value_ci(&raw_resp_headers, "content-type").map(str::to_string);
            let mut client_resp = Response::builder().status(status_code);
            if let Some(hdrs) = client_resp.headers_mut() {
                for (k, v) in resp.headers() {
                    let lower = k.as_str().to_ascii_lowercase();
                    if is_skip_response_header(&lower) {
                        continue;
                    }
                    if let (Ok(hk), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_str().as_bytes()),
                        HeaderValue::from_bytes(v.as_bytes()),
                    ) {
                        hdrs.append(hk, hv);
                    }
                }
            }

            let resp_bytes = resp.bytes().await.unwrap_or_default();
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let (resp_preview, resp_truncated, resp_is_json) =
                format_body_preview(&resp_bytes, content_type.as_deref());

            if let Some(hdrs) = client_resp.headers_mut() {
                if let Ok(len_val) = HeaderValue::from_str(&resp_bytes.len().to_string()) {
                    hdrs.insert(hyper::header::CONTENT_LENGTH, len_val);
                }
            }

            record_capture(
                &store,
                &event_tx,
                CapturedHttpDetail {
                    summary: CapturedHttpSummary {
                        id: Uuid::new_v4().to_string(),
                        seq: 0,
                        scheme: scheme.to_string(),
                        method: method_str,
                        host,
                        path,
                        url: full_url,
                        status: status_code,
                        elapsed_ms,
                        req_size_bytes: req_bytes.len(),
                        resp_size_bytes: resp_bytes.len(),
                        content_type,
                        error: None,
                        captured_at: Utc::now(),
                    },
                    req_headers: raw_req_headers,
                    req_body: req_preview,
                    req_body_truncated: req_truncated,
                    resp_headers: raw_resp_headers,
                    resp_body: resp_preview,
                    resp_body_truncated: resp_truncated,
                    resp_is_json,
                },
            );

            Ok(client_resp
                .body(Full::new(resp_bytes))
                .unwrap_or_else(|_| plain_response(StatusCode::BAD_GATEWAY, "构造响应失败")))
        }
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let err_msg = err.to_string();
            record_capture(
                &store,
                &event_tx,
                CapturedHttpDetail {
                    summary: CapturedHttpSummary {
                        id: Uuid::new_v4().to_string(),
                        seq: 0,
                        scheme: scheme.to_string(),
                        method: method_str,
                        host,
                        path,
                        url: full_url,
                        status: 0,
                        elapsed_ms,
                        req_size_bytes: req_bytes.len(),
                        resp_size_bytes: 0,
                        content_type: None,
                        error: Some(err_msg.clone()),
                        captured_at: Utc::now(),
                    },
                    req_headers: raw_req_headers,
                    req_body: req_preview,
                    req_body_truncated: req_truncated,
                    resp_headers: Vec::new(),
                    resp_body: None,
                    resp_body_truncated: false,
                    resp_is_json: false,
                },
            );
            Ok(plain_response(
                StatusCode::BAD_GATEWAY,
                &format!("OxiHelm MITM 上游请求失败: {err_msg}"),
            ))
        }
    }
}

fn record_capture(
    store: &Arc<RwLock<CaptureStore>>,
    event_tx: &broadcast::Sender<CapturedHttpSummary>,
    detail: CapturedHttpDetail,
) {
    if let Ok(mut guard) = store.write() {
        let summary = guard.push(detail);
        let _ = event_tx.send(summary);
    }
}

fn resolve_target_url(
    scheme: &str,
    tunnel_authority: Option<&str>,
    parts: &hyper::http::request::Parts,
) -> (String, String, String) {
    let path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    if let Some(auth) = parts.uri.authority() {
        let host = auth.to_string();
        let url_scheme = parts.uri.scheme_str().unwrap_or(scheme);
        return (format!("{url_scheme}://{host}{path}"), host, path);
    }

    let host = parts
        .headers
        .get(hyper::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| tunnel_authority.map(str::to_string))
        .unwrap_or_else(|| "localhost".to_string());

    (format!("{scheme}://{host}{path}"), host, path)
}

fn split_authority(authority: &str, default_port: u16) -> (String, u16) {
    if authority.starts_with('[') {
        if let Some(end) = authority.find(']') {
            let host = normalize_host(&authority[..=end]);
            let port = authority[end + 1..]
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(default_port);
            return (host, port);
        }
    }
    match authority.rsplit_once(':') {
        Some((h, p)) => (normalize_host(h), p.parse::<u16>().unwrap_or(default_port)),
        None => (normalize_host(authority), default_port),
    }
}

fn extract_headers(map: &hyper::HeaderMap) -> Vec<HttpHeader> {
    map.iter()
        .map(|(k, v)| HttpHeader {
            key: k.to_string(),
            value: v.to_str().unwrap_or("<binary>").to_string(),
            enabled: true,
        })
        .collect()
}

fn header_value_ci<'a>(headers: &'a [HttpHeader], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.key.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

fn format_body_preview(bytes: &[u8], content_type: Option<&str>) -> (Option<String>, bool, bool) {
    if bytes.is_empty() {
        return (None, false, false);
    }

    let ct_lower = content_type.unwrap_or("").to_ascii_lowercase();
    let obviously_binary = ct_lower.starts_with("image/")
        || ct_lower.starts_with("audio/")
        || ct_lower.starts_with("video/")
        || ct_lower.contains("octet-stream")
        || ct_lower.contains("pdf")
        || ct_lower.contains("zip");

    let truncated = bytes.len() > MAX_PREVIEW_BYTES;
    let slice = if truncated {
        &bytes[..MAX_PREVIEW_BYTES]
    } else {
        bytes
    };

    if obviously_binary {
        return (
            Some(format!("<二进制内容，共 {} 字节>", bytes.len())),
            true,
            false,
        );
    }

    match std::str::from_utf8(slice) {
        Ok(text) => {
            let is_json = !truncated
                && !text.trim().is_empty()
                && (ct_lower.contains("json")
                    || serde_json::from_str::<serde_json::Value>(text).is_ok());
            (Some(text.to_string()), truncated, is_json)
        }
        Err(_) => (
            Some(format!("<非 UTF-8 二进制内容，共 {} 字节>", bytes.len())),
            true,
            false,
        ),
    }
}

fn is_skip_request_header(lower: &str) -> bool {
    matches!(
        lower,
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
            | "accept-encoding"
    )
}

fn is_skip_response_header(lower: &str) -> bool {
    matches!(
        lower,
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "content-encoding"
            | "content-length"
            | "upgrade"
    )
}

fn plain_response(status: StatusCode, msg: &str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(hyper::header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Full::new(Bytes::from(msg.to_string())))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::RootCertStore;
    use rustls_pki_types::{CertificateDer, ServerName};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio_rustls::TlsConnector;

    fn temp_mitm_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("oxihelm-mitm-{tag}-{nanos}"))
    }

    async fn spawn_http_upstream() -> (SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let body = r#"{"source":"http-upstream","ok":true}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        (addr, handle)
    }

    async fn spawn_https_upstream(dir: &std::path::Path) -> (SocketAddr, JoinHandle<()>) {
        let upstream_ca = LocalCaAuthority::load_or_create(&dir.join("upstream-ca")).unwrap();
        let server_cfg = upstream_ca.server_config_for_host("127.0.0.1").unwrap();
        let acceptor = TlsAcceptor::from(server_cfg);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(sock).await else {
                        return;
                    };
                    let mut buf = [0u8; 4096];
                    let _ = tls.read(&mut buf).await;
                    let body = r#"{"source":"https-upstream","secret":"decrypted-ok"}"#;
                    let resp = format!(
                        "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = tls.write_all(resp.as_bytes()).await;
                });
            }
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn test_mitm_http_and_https_capture_roundtrip() {
        let dir = temp_mitm_dir("roundtrip");
        let (http_addr, http_task) = spawn_http_upstream().await;
        let (https_addr, https_task) = spawn_https_upstream(&dir).await;

        let manager = MitmProxyManager::new(dir.clone());
        let started = manager
            .start(MitmStartInput {
                port: 0,
                max_entries: Some(100),
                allow_insecure_upstream: true,
                set_system_proxy: false,
            })
            .await
            .unwrap();
        assert!(started.running);
        assert!(started.port > 0);
        let proxy_addr = format!("127.0.0.1:{}", started.port);

        // 1. 明文 HTTP 代理抓包校验
        let http_client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
            .build()
            .unwrap();
        let plain_resp = http_client
            .get(format!("http://{http_addr}/ping?from=test"))
            .header("X-Oxi-Trace", "trace-http")
            .send()
            .await
            .unwrap();
        assert_eq!(plain_resp.status().as_u16(), 200);
        assert!(plain_resp.text().await.unwrap().contains("http-upstream"));

        // 2. 真实 CONNECT + TLS 握手（仅信任 OxiHelm 本地根 CA）验证 HTTPS 解密抓包
        let mut raw_sock = TcpStream::connect(&proxy_addr).await.unwrap();
        let connect_req = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            https_addr.port(),
            https_addr.port()
        );
        raw_sock.write_all(connect_req.as_bytes()).await.unwrap();
        let mut hdr_buf = [0u8; 1024];
        let n = raw_sock.read(&mut hdr_buf).await.unwrap();
        let hdr_text = String::from_utf8_lossy(&hdr_buf[..n]);
        assert!(hdr_text.contains("200 OK"), "CONNECT 响应异常: {hdr_text}");

        let mut root_store = RootCertStore::empty();
        root_store
            .add(CertificateDer::from(manager.ca_cert_der()))
            .unwrap();
        #[allow(deprecated)]
        let client_provider = Arc::new(rustls::crypto::ring::default_provider());
        let client_cfg = rustls::ClientConfig::builder_with_provider(client_provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(client_cfg));
        let server_name = ServerName::try_from("127.0.0.1".to_string()).unwrap();
        let mut tls_stream = connector.connect(server_name, raw_sock).await.unwrap();

        let post_body = r#"{"order":"OXI-999"}"#;
        let https_req = format!(
            "POST /v1/secret HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            https_addr.port(),
            post_body.len(),
            post_body
        );
        tls_stream.write_all(https_req.as_bytes()).await.unwrap();
        let mut resp_bytes = Vec::new();
        tls_stream.read_to_end(&mut resp_bytes).await.unwrap();
        let resp_text = String::from_utf8_lossy(&resp_bytes);
        assert!(
            resp_text.contains("201 Created"),
            "HTTPS 响应异常: {resp_text}"
        );
        assert!(resp_text.contains("decrypted-ok"));

        // 3. 校验列表过滤与明细
        let all = manager.list_entries(None);
        assert_eq!(all.len(), 2);

        let only_https = manager.list_entries(Some(MitmListFilter {
            query: Some("secret".to_string()),
            method: Some("POST".to_string()),
            status_group: Some("2xx".to_string()),
            limit: Some(50),
        }));
        assert_eq!(only_https.len(), 1);
        assert_eq!(only_https[0].scheme, "https");
        assert_eq!(only_https[0].status, 201);

        let detail = manager.get_entry_detail(&only_https[0].id).unwrap();
        assert_eq!(detail.req_body.as_deref(), Some(post_body));
        assert!(detail.resp_is_json);
        assert!(detail.resp_body.unwrap().contains("decrypted-ok"));

        // 4. 验证运行中禁止重生 CA、清空记录与停止释放端口
        assert!(manager.regenerate_ca().is_err());
        assert_eq!(manager.clear_entries(), 2);
        assert_eq!(manager.list_entries(None).len(), 0);
        let stopped = manager.stop().unwrap();
        assert!(!stopped.running);

        http_task.abort();
        https_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
