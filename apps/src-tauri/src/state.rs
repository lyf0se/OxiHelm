//! 桌面端共享运行时状态：应用状态包装、更新取消守卫与 SSH 终端早期输出闸门。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use oxihelm_core::OxiHelmCore;

use crate::desktop_settings::DesktopSettings;

/// 更新下载任务取消槽位自动清理守卫，确保异常退出或提前返回时释放占用。
pub(crate) struct UpdateCancelGuard<'a>(
    pub(crate) &'a Mutex<Option<tokio::sync::watch::Sender<bool>>>,
);

impl Drop for UpdateCancelGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = None;
        }
    }
}

/// SSH 终端前端订阅就绪前允许缓存在内存中的最大输出字节数（512 KB）。
pub(crate) const SSH_PENDING_BUFFER_MAX_BYTES: usize = 512 * 1024;

/// SSH 早期输出缓冲闸门：在前端 `listen` 建立完成前暂存 MOTD 等首包输出，
/// 通过 `ssh_attach_terminal` 按 FIFO 顺序原子冲刷并切换直出模式，根治欢迎页丢失竞态。
#[derive(Default)]
pub struct SshOutputGate {
    ready: bool,
    pending: Vec<Vec<u8>>,
    pub(crate) pending_bytes: usize,
    closed_reason: Option<String>,
}

impl SshOutputGate {
    pub(crate) fn push_or_emit<F: FnMut(&[u8])>(
        &mut self,
        chunk: Vec<u8>,
        has_sid: bool,
        mut emit: F,
    ) {
        if self.ready && has_sid {
            emit(&chunk);
            return;
        }
        if chunk.is_empty() {
            return;
        }
        // 超出上限时优先丢弃最旧数据块，避免异常输出耗尽内存
        if chunk.len() >= SSH_PENDING_BUFFER_MAX_BYTES {
            self.pending.clear();
            let tail_start = chunk.len() - SSH_PENDING_BUFFER_MAX_BYTES;
            let tail = chunk[tail_start..].to_vec();
            self.pending_bytes = tail.len();
            self.pending.push(tail);
            return;
        }
        while self.pending_bytes + chunk.len() > SSH_PENDING_BUFFER_MAX_BYTES
            && !self.pending.is_empty()
        {
            let dropped = self.pending.remove(0);
            self.pending_bytes = self.pending_bytes.saturating_sub(dropped.len());
        }
        self.pending_bytes += chunk.len();
        self.pending.push(chunk);
    }

    pub(crate) fn mark_closed_or_emit<F: FnMut(&str)>(
        &mut self,
        reason: String,
        has_sid: bool,
        mut emit: F,
    ) {
        if self.ready && has_sid {
            emit(&reason);
            return;
        }
        self.closed_reason = Some(reason);
    }

    pub(crate) fn attach_and_flush<FO, FC>(&mut self, mut emit_output: FO, mut emit_closed: FC)
    where
        FO: FnMut(&[u8]),
        FC: FnMut(&str),
    {
        for chunk in self.pending.drain(..) {
            emit_output(&chunk);
        }
        self.pending_bytes = 0;
        if let Some(reason) = self.closed_reason.take() {
            emit_closed(&reason);
        }
        self.ready = true;
    }
}

/// 共享应用状态包装。
pub struct AppState {
    pub core: OxiHelmCore,
    pub data_dir: PathBuf,
    pub desktop_settings: Mutex<DesktopSettings>,
    pub quitting: AtomicBool,
    pub ai_stream_cancels: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    pub update_download_cancel: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    pub ssh_output_buffers: Mutex<HashMap<String, Arc<Mutex<SshOutputGate>>>>,
    pub last_window_theme: Mutex<Option<String>>,
    pub last_scale_factor: Mutex<Option<f64>>,
}
