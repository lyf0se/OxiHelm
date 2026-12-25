//! SSH 交互式 PTY 终端会话管理、一次性命令执行与无代理主机指标采集。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use oxihelm_types::{
    ConnectionSummary, HostMetricsSnapshot, OxiError, OxiResult, SshExecResult, SshTerminalOpened,
    SshTestResult,
};
use russh::ChannelMsg;
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

use crate::auth::{acquire_pooled_handle, connect_and_auth, invalidate_ssh_pool};

/// 单次非交互命令超时上限。
const EXEC_TIMEOUT: Duration = Duration::from_secs(30);
/// 终端输出合并缓冲阈值（8KB 或 16ms 刷新一次，防止高速刷屏卡死 WebView）。
const FLUSH_BYTES_LIMIT: usize = 8192;

enum TerminalCommand {
    Input(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

/// 活跃 SSH 交互终端会话池。
#[derive(Default)]
pub struct SshSessionManager {
    sessions: Mutex<HashMap<String, mpsc::UnboundedSender<TerminalCommand>>>,
}

impl SshSessionManager {
    /// 创建空的 SSH 会话管理器。
    pub fn new() -> Self {
        Self::default()
    }

    /// 开启一个新的 PTY Shell 会话并在后台任务中驱动双向转发。
    pub async fn open_terminal(
        &self,
        conn_info: &ConnectionSummary,
        secret: Option<&str>,
        cols: u32,
        rows: u32,
        on_output: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
        on_closed: Arc<dyn Fn(String) + Send + Sync>,
    ) -> OxiResult<SshTerminalOpened> {
        let (handle, fingerprint) = connect_and_auth(conn_info, secret).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| OxiError::Execution(format!("打开 SSH 会话通道失败: {e}")))?;

        let init_cols = cols.max(20);
        let init_rows = rows.max(5);
        channel
            .request_pty(false, "xterm-256color", init_cols, init_rows, 0, 0, &[])
            .await
            .map_err(|e| OxiError::Execution(format!("申请远程 PTY 终端失败: {e}")))?;
        channel
            .request_shell(false)
            .await
            .map_err(|e| OxiError::Execution(format!("启动远程 Shell 失败: {e}")))?;

        let session_id = Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel::<TerminalCommand>();
        self.sessions.lock().await.insert(session_id.clone(), tx);

        let sid_for_task = session_id.clone();
        tokio::spawn(async move {
            let mut buffer: Vec<u8> = Vec::with_capacity(FLUSH_BYTES_LIMIT);
            let mut tick = tokio::time::interval(Duration::from_millis(16));
            let mut reason = "远程会话已关闭".to_string();

            loop {
                tokio::select! {
                    maybe_cmd = rx.recv() => {
                        match maybe_cmd {
                            Some(TerminalCommand::Input(data)) => {
                                if let Err(e) = channel.data(&data[..]).await {
                                    reason = format!("发送终端输入失败: {e}");
                                    break;
                                }
                            }
                            Some(TerminalCommand::Resize { cols, rows }) => {
                                let _ = channel.window_change(cols.max(20), rows.max(5), 0, 0).await;
                            }
                            Some(TerminalCommand::Close) | None => {
                                let _ = channel.close().await;
                                reason = "已主动关闭终端会话".to_string();
                                break;
                            }
                        }
                    }
                    maybe_msg = channel.wait() => {
                        match maybe_msg {
                            Some(ChannelMsg::Data { data }) => {
                                buffer.extend_from_slice(&data);
                                if buffer.len() >= FLUSH_BYTES_LIMIT {
                                    on_output(std::mem::take(&mut buffer));
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                buffer.extend_from_slice(&data);
                                if buffer.len() >= FLUSH_BYTES_LIMIT {
                                    on_output(std::mem::take(&mut buffer));
                                }
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                reason = format!("远程 Shell 已退出（状态码 {exit_status}）");
                            }
                            Some(ChannelMsg::Eof) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ = tick.tick() => {
                        if !buffer.is_empty() {
                            on_output(std::mem::take(&mut buffer));
                        }
                    }
                }
            }

            if !buffer.is_empty() {
                on_output(buffer);
            }
            let _ = handle
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            let _ = sid_for_task;
            on_closed(reason);
        });

        Ok(SshTerminalOpened {
            session_id,
            host_fingerprint: fingerprint,
        })
    }

    /// 向指定 SSH 终端会话写入按键字节。
    pub async fn write_input(&self, session_id: &str, data: Vec<u8>) -> OxiResult<()> {
        let tx = self
            .sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| OxiError::NotFound(format!("SSH 终端会话 {session_id}")))?;
        tx.send(TerminalCommand::Input(data))
            .map_err(|_| OxiError::Execution("终端会话已断开".to_string()))
    }

    /// 调整远程 PTY 窗口行列尺寸。
    pub async fn resize(&self, session_id: &str, cols: u32, rows: u32) -> OxiResult<()> {
        let tx = self
            .sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| OxiError::NotFound(format!("SSH 终端会话 {session_id}")))?;
        tx.send(TerminalCommand::Resize { cols, rows })
            .map_err(|_| OxiError::Execution("终端会话已断开".to_string()))
    }

    /// 关闭指定 SSH 终端会话并移除句柄。
    pub async fn close(&self, session_id: &str) -> OxiResult<()> {
        let tx = self.sessions.lock().await.remove(session_id);
        if let Some(sender) = tx {
            let _ = sender.send(TerminalCommand::Close);
        }
        Ok(())
    }

    /// 立即通知关闭全部活跃 SSH 交互终端会话（应用退出时非阻塞调用）。
    pub fn close_all_now(&self) {
        if let Ok(mut guard) = self.sessions.try_lock() {
            for (_, sender) in guard.drain() {
                let _ = sender.send(TerminalCommand::Close);
            }
        }
    }
}

/// 测试 SSH 连通性、获取主机指纹与系统版本。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<SshTestResult> {
    let start = Instant::now();
    let (handle, fingerprint) = connect_and_auth(conn_info, secret).await?;
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| OxiError::Execution(format!("打开测试通道失败: {e}")))?;
    channel
        .exec(true, "uname -srm || echo unknown")
        .await
        .map_err(|e| OxiError::Execution(format!("执行系统探测命令失败: {e}")))?;

    let mut out = Vec::new();
    while let Some(msg) = channel.wait().await {
        if let ChannelMsg::Data { data } = msg {
            out.extend_from_slice(&data);
        }
    }
    let _ = handle
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    let remote_os = String::from_utf8_lossy(&out).trim().to_string();
    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(SshTestResult {
        ok: true,
        host_fingerprint: fingerprint,
        remote_os: if remote_os.is_empty() {
            "unknown".to_string()
        } else {
            remote_os.clone()
        },
        elapsed_ms,
        message: format!("SSH 认证成功：{remote_os}"),
    })
}

/// 执行单次远程 Shell 命令并收集 stdout / stderr / exit_code。
pub async fn exec_command(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    command: &str,
) -> OxiResult<SshExecResult> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("执行命令不能为空".to_string()));
    }

    let start = Instant::now();
    let (handle, _) = acquire_pooled_handle(conn_info, secret).await?;
    let mut channel = match handle.channel_open_session().await {
        Ok(ch) => ch,
        Err(_) => {
            // 复用连接可能已被远端回收，淘汰后透明重连一次
            invalidate_ssh_pool(&conn_info.id);
            let (fresh_handle, _) = acquire_pooled_handle(conn_info, secret).await?;
            fresh_handle
                .channel_open_session()
                .await
                .map_err(|e| OxiError::Execution(format!("打开执行通道失败: {e}")))?
        }
    };
    channel
        .exec(true, trimmed)
        .await
        .map_err(|e| OxiError::Execution(format!("下发远程命令失败: {e}")))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: i32 = 0;

    let collect_res = tokio::time::timeout(EXEC_TIMEOUT, async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    if stdout.len() < 256 * 1024 {
                        stdout.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    if stderr.len() < 128 * 1024 {
                        stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    exit_code = exit_status as i32;
                }
                ChannelMsg::Eof => {}
                _ => {}
            }
        }
    })
    .await;

    let _ = channel.close().await;

    if collect_res.is_err() {
        invalidate_ssh_pool(&conn_info.id);
        return Err(OxiError::Execution(format!(
            "远程命令执行超时（{}秒）",
            EXEC_TIMEOUT.as_secs()
        )));
    }

    Ok(SshExecResult {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        exit_code,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

/// 无代理采集远端主机关键资源指标（仅执行一条只读 POSIX Shell 脚本）。
pub async fn fetch_host_metrics(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<HostMetricsSnapshot> {
    let script = concat!(
        "echo \"HOST=$(hostname 2>/dev/null)\";",
        "echo \"KERN=$(uname -r 2>/dev/null)\";",
        "echo \"UP=$(uptime -p 2>/dev/null || uptime 2>/dev/null | cut -d',' -f1)\";",
        "echo \"LOAD=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)\";",
        "echo \"CORES=$(nproc 2>/dev/null || echo 1)\";",
        "echo \"MEM=$(free -m 2>/dev/null | awk '/^Mem:/ {print $2\" \"$3}')\";",
        "echo \"DISK=$(df -h / 2>/dev/null | awk 'NR==2 {print $3\"/\"$2\" (\"$5\")\"}')\""
    );
    let res = exec_command(conn_info, secret, script).await?;
    Ok(parse_metrics_output(&res.stdout))
}

/// 解析主机只读采集脚本输出文本为结构化快照。
pub fn parse_metrics_output(stdout: &str) -> HostMetricsSnapshot {
    let mut hostname = "unknown".to_string();
    let mut kernel = "unknown".to_string();
    let mut uptime = "—".to_string();
    let mut load_avg = "—".to_string();
    let mut cpu_cores: u32 = 1;
    let mut mem_total_mb: u64 = 0;
    let mut mem_used_mb: u64 = 0;
    let mut disk_summary = "—".to_string();

    for line in stdout.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("HOST=") {
            if !v.is_empty() {
                hostname = v.to_string();
            }
        } else if let Some(v) = line.strip_prefix("KERN=") {
            if !v.is_empty() {
                kernel = v.to_string();
            }
        } else if let Some(v) = line.strip_prefix("UP=") {
            if !v.is_empty() {
                uptime = v.to_string();
            }
        } else if let Some(v) = line.strip_prefix("LOAD=") {
            if !v.is_empty() {
                load_avg = v.to_string();
            }
        } else if let Some(v) = line.strip_prefix("CORES=") {
            cpu_cores = v.trim().parse::<u32>().unwrap_or(1).max(1);
        } else if let Some(v) = line.strip_prefix("MEM=") {
            let mut parts = v.split_whitespace();
            mem_total_mb = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            mem_used_mb = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("DISK=") {
            if !v.is_empty() {
                disk_summary = v.to_string();
            }
        }
    }

    let collected_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    HostMetricsSnapshot {
        hostname,
        kernel,
        uptime,
        load_avg,
        cpu_cores,
        mem_total_mb,
        mem_used_mb,
        disk_summary,
        collected_at_ms,
    }
}
