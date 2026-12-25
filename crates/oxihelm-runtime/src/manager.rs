//! 本地托管服务进程守护、有界日志缓冲与配置持久化管理器。
//!
//! 安全特性：
//! - 托管服务配置仅保存进程命令与非敏感环境变量于 `<data_dir>/runtime_services.json`；
//! - Windows 下子进程统一附加 `CREATE_NO_WINDOW`（`0x0800_0000`），绝不闪出黑窗或抢占焦点；
//! - 每个服务拥有独立后台 `stdout`/`stderr` 读取线程及 500 行有界环形日志缓冲，杜绝管道阻塞与内存泄漏；
//! - `Drop` 时自动终止全部运行中托管子进程，防止孤儿进程残留。

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use chrono::{DateTime, Utc};
use oxihelm_types::{
    ManagedServiceConfig, ManagedServiceStatus, OxiError, OxiResult, RuntimeServiceLogsResult,
    SaveManagedServiceInput,
};
use tokio::net::TcpStream;
use uuid::Uuid;

/// 单服务内存日志缓冲上限行数。
const MAX_LOG_LINES: usize = 500;
/// 环回端口连通性探测超时。
const PORT_PROBE_TIMEOUT: Duration = Duration::from_millis(120);

struct RunningEntry {
    child: Child,
    pid: u32,
    started_at: DateTime<Utc>,
}

struct ServiceLogState {
    lines: VecDeque<String>,
    truncated: bool,
}

impl ServiceLogState {
    fn new() -> Self {
        Self {
            lines: VecDeque::new(),
            truncated: false,
        }
    }

    fn push_line(&mut self, line: String) {
        self.lines.push_back(line);
        while self.lines.len() > MAX_LOG_LINES {
            self.lines.pop_front();
            self.truncated = true;
        }
    }
}

struct ManagerInner {
    configs: Vec<ManagedServiceConfig>,
    running: HashMap<String, RunningEntry>,
    last_exit_codes: HashMap<String, i32>,
    logs: HashMap<String, Arc<Mutex<ServiceLogState>>>,
}

/// 本地托管服务生命周期管理器（可安全跨线程共享于 `OxiHelmCore`）。
pub struct RuntimeServiceManager {
    config_path: PathBuf,
    inner: Mutex<ManagerInner>,
}

impl RuntimeServiceManager {
    /// 创建管理器并尝试从 `<data_dir>/runtime_services.json` 读取已有服务配置。
    pub fn new(data_dir: PathBuf) -> Self {
        let config_path = data_dir.join("runtime_services.json");
        let configs = load_configs(&config_path);
        Self {
            config_path,
            inner: Mutex::new(ManagerInner {
                configs,
                running: HashMap::new(),
                last_exit_codes: HashMap::new(),
                logs: HashMap::new(),
            }),
        }
    }

    /// 列出全部托管服务及其实时运行状态、PID 与环回端口探测结果。
    pub async fn list_services(&self) -> OxiResult<Vec<ManagedServiceStatus>> {
        let snapshots = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;
            reap_exited(&mut inner);
            inner
                .configs
                .iter()
                .map(|cfg| {
                    let run_info = inner
                        .running
                        .get(&cfg.id)
                        .map(|r| (true, Some(r.pid), Some(r.started_at)))
                        .unwrap_or((false, None, None));
                    let last_exit_code = inner.last_exit_codes.get(&cfg.id).copied();
                    let log_lines_count = inner
                        .logs
                        .get(&cfg.id)
                        .and_then(|arc| arc.lock().ok().map(|s| s.lines.len()))
                        .unwrap_or(0);
                    (cfg.clone(), run_info, last_exit_code, log_lines_count)
                })
                .collect::<Vec<_>>()
        };

        let mut out = Vec::with_capacity(snapshots.len());
        for (cfg, (running, pid, started_at), last_exit_code, log_lines_count) in snapshots {
            let port_open = match cfg.port {
                Some(p) if p > 0 => probe_loopback_port(p).await,
                _ => false,
            };
            out.push(ManagedServiceStatus {
                config: cfg,
                running,
                pid,
                port_open,
                started_at,
                last_exit_code,
                log_lines_count,
            });
        }
        Ok(out)
    }

    /// 读取单个服务配置（用于服务端风控口令与审计）。
    pub fn get_service_config(&self, service_id: &str) -> OxiResult<ManagedServiceConfig> {
        let inner = self
            .inner
            .lock()
            .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;
        inner
            .configs
            .iter()
            .find(|c| c.id == service_id)
            .cloned()
            .ok_or_else(|| OxiError::NotFound(format!("未找到托管服务 `{service_id}`")))
    }

    /// 新增或更新托管服务配置并立即持久化到磁盘。
    pub fn save_service(&self, input: SaveManagedServiceInput) -> OxiResult<ManagedServiceConfig> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(OxiError::Validation("服务名称不能为空".to_string()));
        }
        let command = input.command.trim().to_string();
        if command.is_empty() {
            return Err(OxiError::Validation("可执行命令不能为空".to_string()));
        }

        let now = Utc::now();
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;

        let saved = if let Some(existing_id) = input.id.filter(|s| !s.trim().is_empty()) {
            let pos = inner
                .configs
                .iter()
                .position(|c| c.id == existing_id)
                .ok_or_else(|| OxiError::NotFound(format!("未找到待更新服务 `{existing_id}`")))?;
            let created_at = inner.configs[pos].created_at;
            let cfg = ManagedServiceConfig {
                id: existing_id,
                name,
                category: normalize_category(&input.category),
                command,
                args: input.args,
                working_dir: clean_opt(input.working_dir),
                port: input.port.filter(|&p| p > 0),
                env_vars: input
                    .env_vars
                    .into_iter()
                    .filter(|e| !e.key.trim().is_empty())
                    .collect(),
                notes: clean_opt(input.notes),
                created_at,
                updated_at: now,
            };
            inner.configs[pos] = cfg.clone();
            cfg
        } else {
            let cfg = ManagedServiceConfig {
                id: Uuid::new_v4().to_string(),
                name,
                category: normalize_category(&input.category),
                command,
                args: input.args,
                working_dir: clean_opt(input.working_dir),
                port: input.port.filter(|&p| p > 0),
                env_vars: input
                    .env_vars
                    .into_iter()
                    .filter(|e| !e.key.trim().is_empty())
                    .collect(),
                notes: clean_opt(input.notes),
                created_at: now,
                updated_at: now,
            };
            inner.configs.push(cfg.clone());
            cfg
        };

        persist_configs(&self.config_path, &inner.configs)?;
        Ok(saved)
    }

    /// 静默启动指定托管服务并挂载实时日志读线程。
    pub fn start_service(&self, service_id: &str) -> OxiResult<String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;
        reap_exited(&mut inner);

        if let Some(entry) = inner.running.get(service_id) {
            return Err(OxiError::Validation(format!(
                "服务已在运行中（PID {}），如需应用变更请点击重启",
                entry.pid
            )));
        }

        let cfg = inner
            .configs
            .iter()
            .find(|c| c.id == service_id)
            .cloned()
            .ok_or_else(|| OxiError::NotFound(format!("未找到托管服务 `{service_id}`")))?;

        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(ref cwd) = cfg.working_dir {
            cmd.current_dir(cwd);
        }
        for env in &cfg.env_vars {
            cmd.env(env.key.trim(), &env.value);
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| OxiError::Execution(format!("启动服务 `{}` 失败: {e}", cfg.name)))?;
        let pid = child.id();

        let log_arc = inner
            .logs
            .entry(service_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(ServiceLogState::new())))
            .clone();
        if let Ok(mut ls) = log_arc.lock() {
            ls.push_line(format!(
                "[{}][SYS] 已启动 `{}`（PID {}）",
                Utc::now().format("%H:%M:%S"),
                cfg.name,
                pid
            ));
        }

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, "OUT", Arc::clone(&log_arc));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, "ERR", log_arc);
        }

        inner.running.insert(
            service_id.to_string(),
            RunningEntry {
                child,
                pid,
                started_at: Utc::now(),
            },
        );
        inner.last_exit_codes.remove(service_id);

        Ok(format!("服务 `{}` 已启动（PID {pid}）", cfg.name))
    }

    /// 停止指定运行中的托管服务。
    pub fn stop_service(&self, service_id: &str) -> OxiResult<String> {
        let (name, mut entry_opt, log_arc) = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;
            reap_exited(&mut inner);
            let name = inner
                .configs
                .iter()
                .find(|c| c.id == service_id)
                .map(|c| c.name.clone())
                .ok_or_else(|| OxiError::NotFound(format!("未找到托管服务 `{service_id}`")))?;
            let entry = inner.running.remove(service_id);
            let log_arc = inner.logs.get(service_id).cloned();
            (name, entry, log_arc)
        };

        let Some(mut entry) = entry_opt.take() else {
            return Ok(format!("服务 `{name}` 当前未运行"));
        };

        let exit_code = terminate_managed_tree(&mut entry.child, entry.pid);

        if let Ok(mut inner) = self.inner.lock() {
            if let Some(code) = exit_code {
                inner.last_exit_codes.insert(service_id.to_string(), code);
            }
        }
        if let Some(arc) = log_arc {
            if let Ok(mut ls) = arc.lock() {
                ls.push_line(format!(
                    "[{}][SYS] 已停止 `{name}`（PID {}）",
                    Utc::now().format("%H:%M:%S"),
                    entry.pid
                ));
            }
        }
        Ok(format!("服务 `{name}` 已停止（PID {}）", entry.pid))
    }

    /// 重启指定托管服务（先停止旧实例，再启动新实例）。
    pub fn restart_service(&self, service_id: &str) -> OxiResult<String> {
        let _ = self.stop_service(service_id)?;
        self.start_service(service_id)
    }

    /// 删除指定托管服务（若仍在运行会先强制终止进程）。
    pub fn delete_service(&self, service_id: &str) -> OxiResult<String> {
        let _ = self.stop_service(service_id)?;
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| OxiError::Execution("服务管理器状态锁异常".to_string()))?;
        let pos = inner
            .configs
            .iter()
            .position(|c| c.id == service_id)
            .ok_or_else(|| OxiError::NotFound(format!("未找到托管服务 `{service_id}`")))?;
        let removed = inner.configs.remove(pos);
        inner.logs.remove(service_id);
        inner.last_exit_codes.remove(service_id);
        persist_configs(&self.config_path, &inner.configs)?;
        Ok(format!("已删除托管服务 `{}`", removed.name))
    }

    /// 读取指定服务的末尾日志行（上限 500 行）。
    pub fn get_service_logs(&self, service_id: &str, tail: usize) -> RuntimeServiceLogsResult {
        let limit = tail.clamp(1, MAX_LOG_LINES);
        let log_arc = self
            .inner
            .lock()
            .ok()
            .and_then(|inner| inner.logs.get(service_id).cloned());
        let Some(arc) = log_arc else {
            return RuntimeServiceLogsResult {
                service_id: service_id.to_string(),
                lines: Vec::new(),
                truncated: false,
            };
        };
        let Ok(ls) = arc.lock() else {
            return RuntimeServiceLogsResult {
                service_id: service_id.to_string(),
                lines: Vec::new(),
                truncated: false,
            };
        };
        let total = ls.lines.len();
        let skip = total.saturating_sub(limit);
        let lines: Vec<String> = ls.lines.iter().skip(skip).cloned().collect();
        RuntimeServiceLogsResult {
            service_id: service_id.to_string(),
            lines,
            truncated: ls.truncated || skip > 0,
        }
    }

    /// 立即停止全部运行中的托管服务及其子进程树（应用退出时调用）。
    pub fn stop_all_services(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            for (_, mut entry) in inner.running.drain() {
                let _ = terminate_managed_tree(&mut entry.child, entry.pid);
            }
        }
    }
}

impl Drop for RuntimeServiceManager {
    fn drop(&mut self) {
        self.stop_all_services();
    }
}

/// 终止托管服务及其全部子进程树（Windows 下静默调用 `taskkill /F /T` 防止孤儿进程残留）。
fn terminate_managed_tree(child: &mut Child, pid: u32) -> Option<i32> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
    let _ = child.kill();
    child.wait().ok().and_then(|s| s.code())
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    stream: R,
    tag: &'static str,
    log_arc: Arc<Mutex<ServiceLogState>>,
) {
    thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines().map_while(Result::ok) {
            let entry = format!("[{}][{tag}] {line}", Utc::now().format("%H:%M:%S"));
            if let Ok(mut ls) = log_arc.lock() {
                ls.push_line(entry);
            }
        }
    });
}

fn reap_exited(inner: &mut ManagerInner) {
    let mut finished = Vec::new();
    for (id, entry) in inner.running.iter_mut() {
        if let Ok(Some(status)) = entry.child.try_wait() {
            finished.push((id.clone(), status.code()));
        }
    }
    for (id, code) in finished {
        inner.running.remove(&id);
        if let Some(c) = code {
            inner.last_exit_codes.insert(id.clone(), c);
        }
        if let Some(arc) = inner.logs.get(&id) {
            if let Ok(mut ls) = arc.lock() {
                ls.push_line(format!(
                    "[{}][SYS] 进程已退出（退出码 {:?}）",
                    Utc::now().format("%H:%M:%S"),
                    code
                ));
            }
        }
    }
}

async fn probe_loopback_port(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    matches!(
        tokio::time::timeout(PORT_PROBE_TIMEOUT, TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

fn normalize_category(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "自定义服务".to_string()
    } else {
        trimmed.to_string()
    }
}

fn clean_opt(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn load_configs(path: &PathBuf) -> Vec<ManagedServiceConfig> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn persist_configs(path: &PathBuf, configs: &[ManagedServiceConfig]) -> OxiResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| OxiError::Storage(format!("创建服务配置目录失败: {e}")))?;
    }
    let json = serde_json::to_string_pretty(configs)
        .map_err(|e| OxiError::Storage(format!("序列化服务配置失败: {e}")))?;
    fs::write(path, json).map_err(|e| OxiError::Storage(format!("写入服务配置失败: {e}")))
}
