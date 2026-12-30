//! 本地内网穿透进程管理器（持久化于 `tunnels.json`，支持 Cloudflare Quick Tunnel / 国内 cpolar / SSH 反向隧道）。
//!
//! Windows 下所有子进程及 `where.exe` 检测均附加 `CREATE_NO_WINDOW`，绝不闪窗或抢焦点。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};

use oxihelm_types::{
    IntranetTunnelConfig, IntranetTunnelOverview, IntranetTunnelStatus, OxiError, OxiResult,
    SaveIntranetTunnelInput, TunnelProviderKind, TunnelToolAvailability,
};
use uuid::Uuid;

struct RunningTunnel {
    child: Child,
    pid: u32,
    public_url: Arc<Mutex<Option<String>>>,
    logs: Arc<Mutex<Vec<String>>>,
    /// 从进程日志识别出的可读错误提示（如 Cloudflare 429 限流），地址分配成功后自动忽略。
    error_hint: Arc<Mutex<Option<String>>>,
}

/// 内网穿透管理器（内核销毁时自动停止全部托管子进程）。
pub struct TunnelManager {
    data_dir: PathBuf,
    file_path: PathBuf,
    configs: Mutex<Vec<IntranetTunnelConfig>>,
    running: Mutex<HashMap<String, RunningTunnel>>,
}

impl Drop for TunnelManager {
    fn drop(&mut self) {
        self.stop_all_tunnels();
    }
}

/// 终止指定子进程及其全部派生进程树（Windows 使用静默 `taskkill /F /T` 防止遗留孤儿进程）。
fn terminate_child_tree(child: &mut Child, pid: u32) {
    #[cfg(windows)]
    {
        let mut kill_cmd = std::process::Command::new("taskkill");
        kill_cmd
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_no_window(&mut kill_cmd);
        let _ = kill_cmd.status();
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl TunnelManager {
    /// 初始化管理器并加载本地已保存的穿透连接列表。
    pub fn new(data_dir: PathBuf) -> Self {
        let file_path = data_dir.join("tunnels.json");
        let configs = load_configs(&file_path);
        Self {
            data_dir,
            file_path,
            configs: Mutex::new(configs),
            running: Mutex::new(HashMap::new()),
        }
    }

    /// 返回当前全部穿透连接状态与本机 CLI 可用性。
    pub fn overview(&self) -> OxiResult<IntranetTunnelOverview> {
        let configs = self
            .configs
            .lock()
            .map_err(|_| OxiError::Storage("内网穿透配置锁异常".to_string()))?
            .clone();

        let mut running = self
            .running
            .lock()
            .map_err(|_| OxiError::Storage("内网穿透运行锁异常".to_string()))?;

        let mut tunnels = Vec::with_capacity(configs.len());
        for cfg in configs {
            if let Some(rt) = running.get_mut(&cfg.id) {
                let exited = rt.child.try_wait().ok().flatten();
                let logs_tail = rt.logs.lock().map(|l| l.clone()).unwrap_or_default();
                let public_url = rt.public_url.lock().ok().and_then(|u| u.clone());

                if let Some(exit_status) = exited {
                    let msg = format!("进程已退出（{exit_status}）");
                    tunnels.push(IntranetTunnelStatus {
                        config: cfg,
                        status: "error".to_string(),
                        pid: None,
                        public_url,
                        last_error: Some(msg),
                        logs_tail,
                    });
                } else {
                    let status = if public_url.is_some() {
                        "running"
                    } else {
                        "starting"
                    };
                    let error_hint = if public_url.is_none() {
                        rt.error_hint.lock().ok().and_then(|h| h.clone())
                    } else {
                        None
                    };
                    tunnels.push(IntranetTunnelStatus {
                        config: cfg,
                        status: status.to_string(),
                        pid: Some(rt.pid),
                        public_url,
                        last_error: error_hint,
                        logs_tail,
                    });
                }
            } else {
                tunnels.push(IntranetTunnelStatus {
                    config: cfg,
                    status: "stopped".to_string(),
                    pid: None,
                    public_url: None,
                    last_error: None,
                    logs_tail: Vec::new(),
                });
            }
        }

        Ok(IntranetTunnelOverview {
            tunnels,
            tools: detect_tunnel_tools(),
        })
    }

    /// 新增或更新穿透连接配置（支持保存后立即启动）。
    pub fn save_tunnel(&self, input: SaveIntranetTunnelInput) -> OxiResult<IntranetTunnelOverview> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(OxiError::Validation("穿透连接名称不能为空".to_string()));
        }
        if input.local_port == 0 {
            return Err(OxiError::Validation(
                "本地端口须在 1 至 65535 之间".to_string(),
            ));
        }
        let ssh_target = input
            .ssh_target
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let cpolar_region = input
            .cpolar_region
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        // 落盘前校验对应穿透引擎的必填字段，避免保存无法启动的残缺配置
        if matches!(input.provider, TunnelProviderKind::SshReverse) && ssh_target.is_none() {
            return Err(OxiError::Validation(
                "SSH 反向隧道请填写目标主机（如 root@1.2.3.4）".to_string(),
            ));
        }

        let cfg_id = input
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let new_cfg = IntranetTunnelConfig {
            id: cfg_id.clone(),
            name: name.to_string(),
            provider: input.provider,
            local_port: input.local_port,
            subdomain: input
                .subdomain
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            ssh_target,
            remote_port: input.remote_port,
            cpolar_region,
            cpolar_token: input
                .cpolar_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            auto_start: false,
        };

        {
            let mut configs = self
                .configs
                .lock()
                .map_err(|_| OxiError::Storage("内网穿透配置锁异常".to_string()))?;
            if let Some(existing) = configs.iter_mut().find(|c| c.id == cfg_id) {
                *existing = new_cfg;
            } else {
                configs.push(new_cfg);
            }
            save_configs(&self.file_path, &configs)?;
        }

        if input.start_immediately {
            self.start_tunnel(&cfg_id)?;
        }

        self.overview()
    }

    /// 删除指定穿透连接（若运行中会先强制终止）。
    pub fn delete_tunnel(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        let _ = self.stop_tunnel(id);
        {
            let mut configs = self
                .configs
                .lock()
                .map_err(|_| OxiError::Storage("内网穿透配置锁异常".to_string()))?;
            configs.retain(|c| c.id != id);
            save_configs(&self.file_path, &configs)?;
        }
        self.overview()
    }

    /// 启动指定穿透连接子进程。
    pub fn start_tunnel(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        let cfg = {
            let configs = self
                .configs
                .lock()
                .map_err(|_| OxiError::Storage("内网穿透配置锁异常".to_string()))?;
            configs
                .iter()
                .find(|c| c.id == id)
                .cloned()
                .ok_or_else(|| OxiError::NotFound("未找到指定穿透连接配置".to_string()))?
        };

        // 先停止旧实例
        {
            let mut running = self
                .running
                .lock()
                .map_err(|_| OxiError::Storage("内网穿透运行锁异常".to_string()))?;
            if let Some(mut old) = running.remove(id) {
                terminate_child_tree(&mut old.child, old.pid);
            }
        }

        let (mut child, initial_url) = match cfg.provider {
            TunnelProviderKind::Cloudflare => {
                if !command_exists("cloudflared") {
                    return Err(OxiError::Validation(
                        "本机未检测到 cloudflared，请先安装 cloudflared（winget install Cloudflare.cloudflared）或改用 cpolar / SSH 反向隧道".to_string(),
                    ));
                }
                let mut cmd = std::process::Command::new("cloudflared");
                // 默认优先使用 HTTP/2（TCP 443），避免代理/TUN 或受限网络环境下 QUIC UDP 丢包导致隧道注册缓慢或失败
                cmd.args([
                    "tunnel",
                    "--no-autoupdate",
                    "--protocol",
                    "http2",
                    "--url",
                    &format!("http://127.0.0.1:{}", cfg.local_port),
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
                apply_no_window(&mut cmd);
                let c = cmd
                    .spawn()
                    .map_err(|e| OxiError::Execution(format!("启动 cloudflared 失败：{e}")))?;
                (c, None)
            }
            TunnelProviderKind::SshReverse => {
                let ssh_target = cfg
                    .ssh_target
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        OxiError::Validation(
                            "SSH 反向隧道请填写目标主机（如 root@1.2.3.4）".to_string(),
                        )
                    })?;
                let remote_port = cfg.remote_port.unwrap_or(cfg.local_port);
                if !command_exists("ssh") {
                    return Err(OxiError::Validation("本机未检测到 ssh 客户端".to_string()));
                }
                let mut cmd = std::process::Command::new("ssh");
                cmd.args([
                    "-N",
                    "-o",
                    "ServerAliveInterval=30",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-R",
                    &format!("{remote_port}:127.0.0.1:{}", cfg.local_port),
                    ssh_target,
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
                apply_no_window(&mut cmd);
                let c = cmd
                    .spawn()
                    .map_err(|e| OxiError::Execution(format!("启动 SSH 反向隧道失败：{e}")))?;
                let host = ssh_target.rsplit('@').next().unwrap_or(ssh_target);
                (c, Some(format!("http://{host}:{remote_port}")))
            }
            TunnelProviderKind::Cpolar => {
                let cpolar_bin = resolve_cpolar_binary().ok_or_else(|| {
                    OxiError::Validation(
                        "本机未检测到 cpolar，请前往 https://www.cpolar.com/download 安装客户端并加入 PATH".to_string(),
                    )
                })?;
                let region = cfg
                    .cpolar_region
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("cn_top");

                let mut args = vec!["http".to_string()];
                if let Some(token) = cfg
                    .cpolar_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let yml_text = build_cpolar_config_yaml(token);
                    let cfg_dir = self.data_dir.join("tunnels");
                    std::fs::create_dir_all(&cfg_dir)
                        .map_err(|e| OxiError::Storage(format!("创建 cpolar 配置目录失败：{e}")))?;
                    let yml_path = cfg_dir.join(format!("{}.yml", cfg.id));
                    std::fs::write(&yml_path, yml_text)
                        .map_err(|e| OxiError::Storage(format!("写入 cpolar 配置失败：{e}")))?;
                    args.push(format!("-config={}", yml_path.to_string_lossy()));
                }
                args.push(format!("-region={region}"));
                args.push("-log=stdout".to_string());
                if let Some(sub) = cfg
                    .subdomain
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    args.push(format!("-subdomain={sub}"));
                }
                args.push(cfg.local_port.to_string());

                let mut cmd = std::process::Command::new(&cpolar_bin);
                cmd.args(&args)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                apply_no_window(&mut cmd);
                let c = cmd
                    .spawn()
                    .map_err(|e| OxiError::Execution(format!("启动 cpolar 失败：{e}")))?;
                (c, None)
            }
        };

        let pid = child.id();
        let public_url = Arc::new(Mutex::new(initial_url));
        let logs = Arc::new(Mutex::new(Vec::<String>::new()));
        let error_hint = Arc::new(Mutex::new(None));

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, logs.clone(), public_url.clone(), error_hint.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, logs.clone(), public_url.clone(), error_hint.clone());
        }

        {
            let mut running = self
                .running
                .lock()
                .map_err(|_| OxiError::Storage("内网穿透运行锁异常".to_string()))?;
            running.insert(
                id.to_string(),
                RunningTunnel {
                    child,
                    pid,
                    public_url,
                    logs,
                    error_hint,
                },
            );
        }

        self.overview()
    }

    /// 停止指定穿透连接子进程。
    pub fn stop_tunnel(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        let mut running = self
            .running
            .lock()
            .map_err(|_| OxiError::Storage("内网穿透运行锁异常".to_string()))?;
        if let Some(mut rt) = running.remove(id) {
            terminate_child_tree(&mut rt.child, rt.pid);
        }
        drop(running);
        self.overview()
    }

    /// 停止全部运行中的内网穿透子进程及其进程树（应用退出时调用）。
    pub fn stop_all_tunnels(&self) {
        if let Ok(mut map) = self.running.lock() {
            for (_, mut entry) in map.drain() {
                terminate_child_tree(&mut entry.child, entry.pid);
            }
        }
    }
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    logs: Arc<Mutex<Vec<String>>>,
    public_url: Arc<Mutex<Option<String>>>,
    error_hint: Arc<Mutex<Option<String>>>,
) {
    use std::io::{BufRead, BufReader};
    std::thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines().map_while(Result::ok) {
            if let Some(found) = extract_tunnel_public_url(&line) {
                if let Ok(mut u) = public_url.lock() {
                    // 优先保留 HTTPS 地址；若当前尚无地址或仅拿到 HTTP 地址，则升级为新地址
                    let should_replace = match u.as_deref() {
                        None => true,
                        Some(cur) => cur.starts_with("http://") && found.starts_with("https://"),
                    };
                    if should_replace {
                        *u = Some(found);
                    }
                }
            }
            if let Some(hint) = detect_tunnel_error_hint(&line) {
                if let Ok(mut h) = error_hint.lock() {
                    *h = Some(hint);
                }
            }
            if let Ok(mut list) = logs.lock() {
                list.push(line);
                if list.len() > 80 {
                    let extra = list.len() - 80;
                    list.drain(0..extra);
                }
            }
        }
    });
}

/// 从穿透进程日志行中识别常见失败原因并返回可读中文提示（例如 Cloudflare Quick Tunnel 429 限流）。
pub fn detect_tunnel_error_hint(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    if lower.contains("429")
        && (lower.contains("provisioning failed")
            || lower.contains("too many requests")
            || lower.contains("quick tunnel"))
    {
        return Some(
            "Cloudflare 临时隧道创建被限流（HTTP 429），请等待几分钟后重试，或改用 cpolar / SSH 反向隧道"
                .to_string(),
        );
    }
    None
}

/// 从穿透进程日志行中提取公网访问地址（支持 `cloudflared` 与国内 `cpolar`）。
pub fn extract_tunnel_public_url(line: &str) -> Option<String> {
    extract_trycloudflare_url(line).or_else(|| extract_cpolar_url(line))
}

/// 从 `cloudflared` 输出行中提取分配到的 `https://*.trycloudflare.com` 公网域名。
pub fn extract_trycloudflare_url(line: &str) -> Option<String> {
    let idx = line.find("https://")?;
    let tail = &line[idx..];
    let url: String = tail
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '/' | '.' | '-'))
        .collect();
    if url.contains(".trycloudflare.com") {
        Some(url)
    } else {
        None
    }
}

/// 从 `cpolar` 输出行中提取公网访问 URL（优先匹配 HTTPS，过滤官网非隧道域名）。
pub fn extract_cpolar_url(line: &str) -> Option<String> {
    let mut best_http: Option<String> = None;
    for scheme in ["https://", "http://"] {
        let mut rest = line;
        while let Some(idx) = rest.find(scheme) {
            let tail = &rest[idx..];
            let url: String = tail
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '/' | '.' | '-'))
                .collect();
            let after_scheme = &url[scheme.len()..];
            let host = after_scheme
                .split(['/', ':'])
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_cpolar_domain = host.ends_with(".cpolar.top")
                || host.ends_with(".cpolar.cn")
                || host.ends_with(".cpolar.io")
                || host.ends_with(".cpolar.com");
            let is_official_site = matches!(
                host.as_str(),
                "www.cpolar.com"
                    | "dashboard.cpolar.com"
                    | "api.cpolar.com"
                    | "www.cpolar.cn"
                    | "www.cpolar.top"
                    | "www.cpolar.io"
            );
            if is_cpolar_domain && !is_official_site {
                if scheme == "https://" {
                    return Some(url);
                }
                if best_http.is_none() {
                    best_http = Some(url);
                }
            }
            rest = &tail[scheme.len()..];
        }
    }
    best_http
}

/// 生成独立 cpolar YAML 认证配置（仅在用户显式填写 Authtoken 时写入，不覆盖系统全局配置）。
pub fn build_cpolar_config_yaml(token: &str) -> String {
    let sanitized: String = token
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n'))
        .collect();
    format!("authtoken: {sanitized}\n")
}

/// 查找本机 `cpolar` 可执行文件路径（优先 PATH，Windows 下额外兜底默认安装目录）。
fn resolve_cpolar_binary() -> Option<String> {
    if command_exists("cpolar") {
        return Some("cpolar".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        let mut candidates = vec![
            PathBuf::from(r"C:\Program Files\cpolar\cpolar.exe"),
            PathBuf::from(r"C:\Program Files (x86)\cpolar\cpolar.exe"),
        ];
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let cpolar_root = PathBuf::from(&local_app_data).join("cpolar");
            // 官方 zip 解压版目录结构：%LOCALAPPDATA%\cpolar\extracted\cpolar\cpolar.exe
            candidates.push(
                cpolar_root
                    .join("extracted")
                    .join("cpolar")
                    .join("cpolar.exe"),
            );
            candidates.push(cpolar_root.join("cpolar.exe"));
        }
        for path in &candidates {
            if path.is_file() {
                return Some(path.to_string_lossy().to_string());
            }
        }
        // 兜底：在 %LOCALAPPDATA%\cpolar 下做两层浅扫描，兼容不同解压目录名
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            if let Some(found) = find_cpolar_exe(&PathBuf::from(local_app_data).join("cpolar"), 2) {
                return Some(found.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn find_cpolar_exe(dir: &std::path::Path, depth: usize) -> Option<PathBuf> {
    if depth == 0 || !dir.is_dir() {
        return None;
    }
    let direct = dir.join("cpolar.exe");
    if direct.is_file() {
        return Some(direct);
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_cpolar_exe(&path, depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

fn detect_tunnel_tools() -> TunnelToolAvailability {
    TunnelToolAvailability {
        cloudflared: command_exists("cloudflared"),
        ssh: command_exists("ssh"),
        cpolar: resolve_cpolar_binary().is_some(),
    }
}

fn command_exists(bin: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };

    #[cfg(target_os = "windows")]
    let exts: Vec<String> = {
        let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        raw.split(';')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect()
    };

    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return true;
        }
        #[cfg(target_os = "windows")]
        {
            for ext in &exts {
                let with_ext = dir.join(format!("{bin}{ext}"));
                if with_ext.is_file() {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn apply_no_window(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn apply_no_window(_cmd: &mut std::process::Command) {}

fn load_configs(path: &PathBuf) -> Vec<IntranetTunnelConfig> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<IntranetTunnelConfig>>(&raw).unwrap_or_default()
}

fn save_configs(path: &PathBuf, list: &[IntranetTunnelConfig]) -> OxiResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| OxiError::Storage(format!("创建数据目录失败：{e}")))?;
    }
    let json = serde_json::to_string_pretty(list)
        .map_err(|e| OxiError::Storage(format!("序列化穿透配置失败：{e}")))?;
    std::fs::write(path, json).map_err(|e| OxiError::Storage(format!("写入穿透配置失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_trycloudflare_url() {
        let line = "2026-12-21T15:00:00Z INF |  https://demo-oxi-123.trycloudflare.com  |";
        assert_eq!(
            extract_trycloudflare_url(line),
            Some("https://demo-oxi-123.trycloudflare.com".to_string())
        );
        assert_eq!(extract_trycloudflare_url("no url here"), None);
    }

    #[test]
    fn test_extract_cpolar_url_and_yaml() {
        assert_eq!(
            extract_cpolar_url(
                "t=2026-12-30 lvl=info msg=\"started tunnel\" url=https://1a2b3c.r3.cpolar.top"
            ),
            Some("https://1a2b3c.r3.cpolar.top".to_string())
        );
        assert_eq!(
            extract_cpolar_url("Forwarding http://demo.cpolar.cn -> http://127.0.0.1:3000"),
            Some("http://demo.cpolar.cn".to_string())
        );
        // 官网域名不应被误识别为穿透公网地址
        assert_eq!(
            extract_cpolar_url("Visit https://dashboard.cpolar.com/auth to get token"),
            None
        );

        let yml = build_cpolar_config_yaml("  tok-123\r\n  ");
        assert_eq!(yml, "authtoken: tok-123\n");
    }

    #[test]
    fn test_save_tunnel_cpolar_and_validation() {
        let dir = std::env::temp_dir().join(format!("oxihelm_tun_{}", Uuid::new_v4()));
        let mgr = TunnelManager::new(dir.clone());
        let ov = mgr
            .save_tunnel(SaveIntranetTunnelInput {
                id: None,
                name: "国内演示".to_string(),
                provider: TunnelProviderKind::Cpolar,
                local_port: 3000,
                subdomain: Some("demo".to_string()),
                ssh_target: None,
                remote_port: None,
                cpolar_region: Some("cn_top".to_string()),
                cpolar_token: None,
                start_immediately: false,
            })
            .unwrap();
        assert_eq!(ov.tunnels.len(), 1);
        assert_eq!(ov.tunnels[0].config.provider, TunnelProviderKind::Cpolar);
        assert_eq!(
            ov.tunnels[0].config.cpolar_region.as_deref(),
            Some("cn_top")
        );
        assert_eq!(ov.tunnels[0].status, "stopped");

        // SSH 反向隧道缺少必填目标主机时应直接拒绝，且不污染已保存配置
        let ssh_err = mgr
            .save_tunnel(SaveIntranetTunnelInput {
                id: None,
                name: "无效 SSH".to_string(),
                provider: TunnelProviderKind::SshReverse,
                local_port: 3000,
                subdomain: None,
                ssh_target: Some("   ".to_string()),
                remote_port: Some(18080),
                cpolar_region: None,
                cpolar_token: None,
                start_immediately: true,
            })
            .unwrap_err();
        assert!(ssh_err.to_string().contains("SSH 反向隧道请填写目标主机"));
        assert_eq!(mgr.overview().unwrap().tunnels.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_detect_tunnel_error_hint_rate_limit() {
        assert!(detect_tunnel_error_hint(
            "2026-12-30T08:27:18Z ERR quick tunnel provisioning failed with status 429"
        )
        .is_some());
        assert!(
            detect_tunnel_error_hint("2026-12-30T08:27:18Z INF Registered tunnel connection")
                .is_none()
        );
    }
}
