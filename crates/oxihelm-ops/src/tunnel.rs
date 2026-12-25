//! 本地内网穿透进程管理器（持久化于 `tunnels.json`，支持 Cloudflare Quick Tunnel / SSH 反向隧道 / frpc）。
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
                    tunnels.push(IntranetTunnelStatus {
                        config: cfg,
                        status: status.to_string(),
                        pid: Some(rt.pid),
                        public_url,
                        last_error: None,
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
            ssh_target: input
                .ssh_target
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            remote_port: input.remote_port,
            frp_server: input
                .frp_server
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            frp_token: input
                .frp_token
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
                        "本机未检测到 cloudflared，请先安装 cloudflared（winget install Cloudflare.cloudflared）或改用 SSH 反向隧道 / FRP".to_string(),
                    ));
                }
                let mut cmd = std::process::Command::new("cloudflared");
                cmd.args([
                    "tunnel",
                    "--no-autoupdate",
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
            TunnelProviderKind::Frpc => {
                if !command_exists("frpc") {
                    return Err(OxiError::Validation(
                        "本机未检测到 frpc 可执行文件，请先安装并加入 PATH".to_string(),
                    ));
                }
                let toml_text = build_frpc_toml(&cfg)?;
                let cfg_dir = self.data_dir.join("tunnels");
                std::fs::create_dir_all(&cfg_dir)
                    .map_err(|e| OxiError::Storage(format!("创建 frpc 配置目录失败：{e}")))?;
                let toml_path = cfg_dir.join(format!("{}.toml", cfg.id));
                std::fs::write(&toml_path, toml_text)
                    .map_err(|e| OxiError::Storage(format!("写入 frpc 配置失败：{e}")))?;
                let mut cmd = std::process::Command::new("frpc");
                cmd.args(["-c", &toml_path.to_string_lossy()])
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                apply_no_window(&mut cmd);
                let c = cmd
                    .spawn()
                    .map_err(|e| OxiError::Execution(format!("启动 frpc 失败：{e}")))?;
                let host = cfg
                    .frp_server
                    .as_deref()
                    .unwrap_or("")
                    .split(':')
                    .next()
                    .unwrap_or("");
                let hint_url = cfg.remote_port.map(|p| format!("http://{host}:{p}"));
                (c, hint_url)
            }
        };

        let pid = child.id();
        let public_url = Arc::new(Mutex::new(initial_url));
        let logs = Arc::new(Mutex::new(Vec::<String>::new()));

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, logs.clone(), public_url.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, logs.clone(), public_url.clone());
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
) {
    use std::io::{BufRead, BufReader};
    std::thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines().map_while(Result::ok) {
            if let Some(found) = extract_trycloudflare_url(&line) {
                if let Ok(mut u) = public_url.lock() {
                    *u = Some(found);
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

/// 生成标准 frpc v0.5x+ TOML 配置。
pub fn build_frpc_toml(cfg: &IntranetTunnelConfig) -> OxiResult<String> {
    let server = cfg
        .frp_server
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| OxiError::Validation("FRP 模式请填写服务端地址（host:port）".to_string()))?;
    let (server_addr, server_port) = match server.rsplit_once(':') {
        Some((h, p)) => (h.trim(), p.trim().parse::<u16>().unwrap_or(7000)),
        None => (server, 7000),
    };
    let remote_port = cfg.remote_port.unwrap_or(cfg.local_port);
    let token_line = cfg
        .frp_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|t| format!("auth.token = \"{t}\"\n"))
        .unwrap_or_default();

    Ok(format!(
        "serverAddr = \"{server_addr}\"\n\
serverPort = {server_port}\n\
{token_line}\n\
[[proxies]]\n\
name = \"oxihelm-{}\"\n\
type = \"tcp\"\n\
localIP = \"127.0.0.1\"\n\
localPort = {}\n\
remotePort = {remote_port}\n",
        cfg.id, cfg.local_port
    ))
}

fn detect_tunnel_tools() -> TunnelToolAvailability {
    TunnelToolAvailability {
        cloudflared: command_exists("cloudflared"),
        ssh: command_exists("ssh"),
        frpc: command_exists("frpc"),
    }
}

fn command_exists(bin: &str) -> bool {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("where.exe");
        c.arg(bin);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = std::process::Command::new("which");
        c.arg(bin);
        c
    };

    apply_no_window(&mut cmd);
    cmd.stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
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
    fn test_build_frpc_toml_and_persistence() {
        let cfg = IntranetTunnelConfig {
            id: "t1".to_string(),
            name: "本地演示".to_string(),
            provider: TunnelProviderKind::Frpc,
            local_port: 5173,
            subdomain: Some("demo".to_string()),
            ssh_target: None,
            remote_port: Some(15173),
            frp_server: Some("1.2.3.4:7000".to_string()),
            frp_token: Some("sec-tok".to_string()),
            auto_start: false,
        };
        let toml = build_frpc_toml(&cfg).unwrap();
        assert!(toml.contains("serverAddr = \"1.2.3.4\""));
        assert!(toml.contains("remotePort = 15173"));
        assert!(toml.contains("auth.token = \"sec-tok\""));

        let dir = std::env::temp_dir().join(format!("oxihelm_tun_{}", Uuid::new_v4()));
        let mgr = TunnelManager::new(dir.clone());
        let ov = mgr
            .save_tunnel(SaveIntranetTunnelInput {
                id: None,
                name: "Webhook".to_string(),
                provider: TunnelProviderKind::Cloudflare,
                local_port: 8080,
                subdomain: Some("abc123".to_string()),
                ssh_target: None,
                remote_port: None,
                frp_server: None,
                frp_token: None,
                start_immediately: false,
            })
            .unwrap();
        assert_eq!(ov.tunnels.len(), 1);
        assert_eq!(ov.tunnels[0].status, "stopped");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
