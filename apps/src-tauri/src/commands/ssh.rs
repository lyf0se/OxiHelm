//! SSH 终端会话与主机监控 IPC 命令。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use oxihelm_types::{
    HostMetricsSnapshot, LocalSshKeyInfo, SshExecInput, SshExecResult, SshTerminalOpened,
    SshTestResult,
};
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;
use crate::state::SshOutputGate;

/// 解析当前用户的 `~/.ssh` 目录路径（Windows 优先 USERPROFILE）。
fn resolve_user_ssh_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    Some(home.join(".ssh"))
}

/// 扫描本机 `~/.ssh` 目录下的潜在私钥文件清单（仅返回元信息，不读取内容）。
#[tauri::command]
pub(crate) fn ssh_list_local_keys() -> Result<Vec<LocalSshKeyInfo>, String> {
    const MAX_KEY_BYTES: u64 = 65_536;
    let Some(ssh_dir) = resolve_user_ssh_dir() else {
        return Ok(Vec::new());
    };
    if !ssh_dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries = std::fs::read_dir(&ssh_dir).map_err(|e| format!("读取 ~/.ssh 目录失败: {e}"))?;
    let mut keys = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_KEY_BYTES {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".pub")
            || lower == "config"
            || lower.starts_with("known_hosts")
            || lower.starts_with("authorized_keys")
        {
            continue;
        }
        keys.push(LocalSshKeyInfo {
            name: name.to_string(),
            path: path.to_string_lossy().into_owned(),
            size_bytes: meta.len(),
        });
    }
    keys.sort_by_key(|a| a.name.to_lowercase());
    Ok(keys)
}

/// 安全读取 `~/.ssh` 目录下的单个私钥文本文件（严格防路径穿越并限制 64 KB）。
#[tauri::command]
pub(crate) fn ssh_read_local_key(file_name: String) -> Result<String, String> {
    const MAX_KEY_BYTES: u64 = 65_536;
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("无效的私钥文件名".to_string());
    }
    let ssh_dir = resolve_user_ssh_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let canonical_dir =
        std::fs::canonicalize(&ssh_dir).map_err(|e| format!("访问 ~/.ssh 目录失败: {e}"))?;
    let target = canonical_dir.join(trimmed);
    let canonical_target =
        std::fs::canonicalize(&target).map_err(|e| format!("读取私钥文件失败: {e}"))?;
    if !canonical_target.starts_with(&canonical_dir) {
        return Err("已拦截越界路径访问".to_string());
    }
    let meta =
        std::fs::metadata(&canonical_target).map_err(|e| format!("获取私钥文件信息失败: {e}"))?;
    if !meta.is_file() {
        return Err("目标不是有效文件".to_string());
    }
    if meta.len() > MAX_KEY_BYTES {
        return Err("私钥文件超过 64 KB 大小上限".to_string());
    }
    std::fs::read_to_string(&canonical_target)
        .map_err(|e| format!("私钥文件不是有效 UTF-8 文本: {e}"))
}

#[tauri::command]
pub(crate) async fn ssh_test_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<SshTestResult, String> {
    state
        .core
        .ssh_test_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ssh_open_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    cols: u32,
    rows: u32,
) -> Result<SshTerminalOpened, String> {
    // 提前创建共享会话事件名称槽与早期输出缓冲闸门，避免前端订阅建立前丢失 MOTD 欢迎页
    let sid_slot: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());
    let gate: Arc<Mutex<SshOutputGate>> = Arc::new(Mutex::new(SshOutputGate::default()));

    let app_out = app.clone();
    let sid_out = sid_slot.clone();
    let gate_out = gate.clone();
    let on_output = Arc::new(move |chunk: Vec<u8>| {
        if let Ok(mut g) = gate_out.lock() {
            let sid = sid_out.get();
            g.push_or_emit(chunk, sid.is_some(), |bytes| {
                if let Some(id) = sid {
                    let _ = app_out.emit(&format!("ssh-output://{id}"), B64.encode(bytes));
                }
            });
        }
    });

    let app_close = app.clone();
    let sid_close = sid_slot.clone();
    let gate_close = gate.clone();
    let on_closed = Arc::new(move |reason: String| {
        if let Ok(mut g) = gate_close.lock() {
            let sid = sid_close.get();
            g.mark_closed_or_emit(reason, sid.is_some(), |r| {
                if let Some(id) = sid {
                    let _ = app_close.emit(&format!("ssh-closed://{id}"), r);
                }
            });
        }
    });

    let opened = state
        .core
        .ssh_open_terminal(&connection_id, cols, rows, on_output, on_closed)
        .await
        .map_err(|e| e.to_string())?;
    let _ = sid_slot.set(opened.session_id.clone());
    if let Ok(mut buffers) = state.ssh_output_buffers.lock() {
        buffers.insert(opened.session_id.clone(), gate);
    }
    Ok(opened)
}

#[tauri::command]
pub(crate) fn ssh_attach_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let gate = state
        .ssh_output_buffers
        .lock()
        .map_err(|_| "SSH 输出缓冲锁异常".to_string())?
        .remove(&session_id);
    if let Some(gate) = gate {
        let mut g = gate.lock().map_err(|_| "SSH 输出闸门锁异常".to_string())?;
        g.attach_and_flush(
            |chunk| {
                let _ = app.emit(&format!("ssh-output://{session_id}"), B64.encode(chunk));
            },
            |reason| {
                let _ = app.emit(&format!("ssh-closed://{session_id}"), reason);
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn ssh_write_terminal(
    state: State<'_, AppState>,
    session_id: String,
    data_b64: String,
) -> Result<(), String> {
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| format!("终端输入 Base64 解码失败: {e}"))?;
    state
        .core
        .ssh_write_terminal(&session_id, bytes)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ssh_resize_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    state
        .core
        .ssh_resize_terminal(&session_id, cols, rows)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ssh_close_terminal(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    if let Ok(mut buffers) = state.ssh_output_buffers.lock() {
        buffers.remove(&session_id);
    }
    state
        .core
        .ssh_close_terminal(&session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ssh_exec_command(
    state: State<'_, AppState>,
    input: SshExecInput,
) -> Result<SshExecResult, String> {
    state
        .core
        .ssh_exec_command(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ssh_host_metrics(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<HostMetricsSnapshot, String> {
    state
        .core
        .ssh_host_metrics(&connection_id)
        .await
        .map_err(|e| e.to_string())
}
