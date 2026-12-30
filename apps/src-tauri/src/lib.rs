//! OxiHelm Tauri 2 桌面端薄壳。
//!
//! 本模块只负责窗口启动、事件推流与 IPC 命令转发，所有业务逻辑、加密保险库与风控规则
//! 均下沉在 `oxihelm-core` 中，确保桌面端、CLI 与 MCP 共享完全一致的内核。

mod desktop_settings;
mod updater;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use desktop_settings::{
    apply_autostart, is_autostart_enabled, load_desktop_settings, save_desktop_settings_file,
    DesktopSettings,
};
use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    AiChatInput, AiChatReply, AiChatStreamChunk, AiConfigView, AppOverview, AuditLogEntry,
    CapturedHttpDetail, CapturedHttpSummary, ConnectionSummary, DbBatchTxInput, DbBatchTxResult,
    DbDumpSqlInput, DbDumpSqlResult, DbImportSqlInput, DbImportSqlResult, DbQueryInput,
    DbQueryResult, DbSchemaTree, DbTableNode, DbTableStructure, DbTestResult, DeploySiteInput,
    DeploySiteResult, DockerContainerActionInput, DockerContainerLogsInput,
    DockerContainerLogsResult, DockerContainerSummary, DockerImageSummary, DockerOverview,
    DockerRemoveImageInput, GenerateTestCasesInput, GenerateTestCasesResult, HashDigestResult,
    HostMetricsSnapshot, HttpRequestInput, HttpResponseResult, HttpSpeedTestResult,
    IntranetTunnelOverview, IssueSslCertInput, IssueSslCertResult, JwtDecodeResult,
    KillProcessInput, KillProcessResult, LoadTestInput, LoadTestResult, LocalRuntimeInfo,
    LocalSshKeyInfo, ManagedServiceConfig, ManagedServiceStatus, McpClientConfigInfo, MitmCaInfo,
    MitmListFilter, MitmProxyStatus, MitmStartInput, NetworkDiagnoseResult, NetworkEgressInfo,
    ParsedOtpAuthUri, PasswordGenOptions, PortProcessInfo, RedisCommandInput, RedisCommandResult,
    RedisDeleteKeyInput, RedisKeyDetail, RedisKeyEntry, RedisSaveKeyInput, RedisScanInput,
    RegisterServiceConnectionInput, RemoteSitesOverview, RiskAssessInput, RiskAssessment,
    RunTestSuiteInput, RuntimeDeleteServiceInput, RuntimeServiceActionInput,
    RuntimeServiceLogsResult, SaveAiConfigInput, SaveConnectionInput, SaveHttpRequestInput,
    SaveIntranetTunnelInput, SaveManagedServiceInput, SaveMonitorChannelInput, SaveTotpInput,
    SaveWebMonitorInput, SavedHttpRequest, ServiceTemplateItem, SftpChmodInput, SftpDeleteInput,
    SftpListResult, SftpRenameInput, SftpWriteTextInput, SoftwareCatalogItem, SoftwareConfigFile,
    SoftwareInstallDirInfo, SoftwareInstallInput, SoftwareInstallResult, SoftwareInstallTaskState,
    SoftwareLogsResult, SshExecInput, SshExecResult, SshTerminalOpened, SshTestResult, SslCertInfo,
    TcpProbeResult, TestSuiteRunResult, TotpAccountView, TotpCodeSnapshot, TotpEphemeralResult,
    UrlTimingResult, VaultChangePasswordInput, VaultExportResult, VaultImportInput,
    VaultImportResult, VaultStatus, WebMonitorSnapshot, WechatActionResult, WechatLaunchInput,
    WechatStatusInfo,
};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use updater::{
    check_update, download_update_installer, launch_update_installer, open_external_url_safe,
    AppUpdateCheckResult, AppUpdateDownloadResult,
};

/// 更新下载任务取消槽位自动清理守卫，确保异常退出或提前返回时释放占用。
struct UpdateCancelGuard<'a>(&'a Mutex<Option<tokio::sync::watch::Sender<bool>>>);

impl Drop for UpdateCancelGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = None;
        }
    }
}

/// SSH 终端前端订阅就绪前允许缓存在内存中的最大输出字节数（512 KB）。
const SSH_PENDING_BUFFER_MAX_BYTES: usize = 512 * 1024;

/// SSH 早期输出缓冲闸门：在前端 `listen` 建立完成前暂存 MOTD 等首包输出，
/// 通过 `ssh_attach_terminal` 按 FIFO 顺序原子冲刷并切换直出模式，根治欢迎页丢失竞态。
#[derive(Default)]
pub struct SshOutputGate {
    ready: bool,
    pending: Vec<Vec<u8>>,
    pending_bytes: usize,
    closed_reason: Option<String>,
}

impl SshOutputGate {
    fn push_or_emit<F: FnMut(&[u8])>(&mut self, chunk: Vec<u8>, has_sid: bool, mut emit: F) {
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

    fn mark_closed_or_emit<F: FnMut(&str)>(&mut self, reason: String, has_sid: bool, mut emit: F) {
        if self.ready && has_sid {
            emit(&reason);
            return;
        }
        self.closed_reason = Some(reason);
    }

    fn attach_and_flush<FO, FC>(&mut self, mut emit_output: FO, mut emit_closed: FC)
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

/// 判断 `WM_MOVE` 是否属于 Windows 最小化停泊（-32000, -32000）导致的无效位移。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn should_suppress_minimized_wm_move(is_iconic: bool, x: i32, y: i32) -> bool {
    is_iconic || x <= -16000 || y <= -16000
}

/// 判断是否需要下发新的 WebView2 栅格化缩放比例，忽略非法值与微小浮点抖动。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn should_update_rasterization_scale(prev: Option<f64>, next: f64) -> bool {
    if !next.is_finite() || next <= 0.0 {
        return false;
    }
    match prev {
        Some(old) => (old - next).abs() > 0.001,
        None => true,
    }
}

#[cfg(target_os = "windows")]
mod win_webview_dpi {
    use super::should_suppress_minimized_wm_move;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller3, COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS,
    };
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, WM_MOVE, WM_MOVING, WM_NCDESTROY};
    use windows_core::Interface;

    const MINIMIZE_DPI_GUARD_SUBCLASS_ID: usize = 0x4F58_4948;

    unsafe extern "system" fn minimize_dpi_guard_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        uid_subclass: usize,
        _dw_ref_data: usize,
    ) -> LRESULT {
        match msg {
            // Windows 最小化时将窗口停泊至 (-32000, -32000) 并派发 WM_MOVE；
            // 在左侧存在高 DPI 副屏的多屏环境下，该坐标最近显示器是高 DPI 副屏，
            // 拦截此处的 WM_MOVE 可阻止 wry 调用 NotifyParentWindowPositionChanged 触发 WebView2 误缩放。
            WM_MOVE => {
                let x = (lparam.0 & 0xFFFF) as i16 as i32;
                let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                if should_suppress_minimized_wm_move(IsIconic(hwnd).as_bool(), x, y) {
                    return LRESULT(0);
                }
            }
            WM_MOVING => {
                if IsIconic(hwnd).as_bool() {
                    return LRESULT(0);
                }
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(
                    hwnd,
                    Some(minimize_dpi_guard_subclass_proc),
                    uid_subclass,
                );
            }
            _ => {}
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// 在主窗口 WebView2 初始化完成后安装最小化防误切 DPI 护栏，并改由窗口权威 scale_factor 驱动缩放。
    pub fn install_guard(window: &tauri::WebviewWindow, initial_scale: f64) {
        let raw_hwnd = window.hwnd().ok().map(|h| h.0 as isize);
        let _ = window.with_webview(move |webview| {
            if let Some(raw) = raw_hwnd {
                let hwnd = HWND(raw as *mut core::ffi::c_void);
                unsafe {
                    let _ = SetWindowSubclass(
                        hwnd,
                        Some(minimize_dpi_guard_subclass_proc),
                        MINIMIZE_DPI_GUARD_SUBCLASS_ID,
                        0,
                    );
                }
            }
            let controller = webview.controller();
            if let Ok(controller3) = controller.cast::<ICoreWebView2Controller3>() {
                unsafe {
                    // 禁用 WebView2 自动按屏幕坐标猜 DPI，彻底根治最小化到 (-32000,-32000) 还原时整页由小到大跳变
                    let _ = controller3.SetShouldDetectMonitorScaleChanges(false);
                    let _ = controller3.SetBoundsMode(COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS);
                    if initial_scale.is_finite() && initial_scale > 0.0 {
                        let _ = controller3.SetRasterizationScale(initial_scale);
                    }
                }
            }
        });
    }

    /// 按窗口权威缩放比例同步 WebView2 栅格化倍率（用于跨屏拖拽或显示器变更）。
    pub fn apply_scale(window: &tauri::WebviewWindow, scale: f64) {
        if !scale.is_finite() || scale <= 0.0 {
            return;
        }
        let _ = window.with_webview(move |webview| {
            let controller = webview.controller();
            if let Ok(controller3) = controller.cast::<ICoreWebView2Controller3>() {
                unsafe {
                    let _ = controller3.SetRasterizationScale(scale);
                }
            }
        });
    }
}

/// 唤醒并置顶聚焦主窗口。
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 仅窗口确实处于最小化状态时才还原，避免冷启动或托盘唤醒触发多余的 Win32 SW_RESTORE 动画与尺寸跳变
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        if !window.is_visible().unwrap_or(false) {
            let _ = window.show();
        }
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn get_desktop_settings(state: State<'_, AppState>) -> Result<DesktopSettings, String> {
    let mut cfg = state
        .desktop_settings
        .lock()
        .map_err(|_| "桌面设置状态锁异常".to_string())?
        .clone();
    // 启动时与操作系统真实自启动状态对齐，防止外部手动删除启动项导致不同步
    cfg.auto_start = is_autostart_enabled();
    Ok(cfg)
}

#[tauri::command]
fn save_desktop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DesktopSettings,
) -> Result<DesktopSettings, String> {
    let prev_autostart = state
        .desktop_settings
        .lock()
        .map_err(|_| "桌面设置状态锁异常".to_string())?
        .auto_start;

    if input.auto_start != prev_autostart {
        apply_autostart(input.auto_start)?;
    }

    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(input.tray_enabled);
    }

    save_desktop_settings_file(&state.data_dir, &input)?;
    let mut guard = state
        .desktop_settings
        .lock()
        .map_err(|_| "桌面设置状态锁异常".to_string())?;
    *guard = input.clone();
    Ok(input)
}

#[tauri::command]
async fn check_app_update(state: State<'_, AppState>) -> Result<AppUpdateCheckResult, String> {
    let custom_source = state
        .desktop_settings
        .lock()
        .ok()
        .and_then(|s| s.update_source_url.clone());
    check_update(env!("CARGO_PKG_VERSION"), custom_source.as_deref()).await
}

#[tauri::command]
async fn download_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    installer_url: String,
    file_name: Option<String>,
    checksums_url: Option<String>,
) -> Result<AppUpdateDownloadResult, String> {
    let allowed_source = state
        .desktop_settings
        .lock()
        .ok()
        .and_then(|s| s.update_source_url.clone())
        .unwrap_or_else(|| updater::DEFAULT_MIRROR_MANIFEST_URL.to_string());
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut slot = state
            .update_download_cancel
            .lock()
            .map_err(|_| "更新下载状态锁异常".to_string())?;
        if slot.is_some() {
            return Err("已有正在进行的更新下载任务，请等待完成或先取消".to_string());
        }
        *slot = Some(cancel_tx);
    }
    let _guard = UpdateCancelGuard(&state.update_download_cancel);
    let updates_dir = state.data_dir.join("updates");
    let app_for_emit = app.clone();
    download_update_installer(
        &updates_dir,
        &installer_url,
        file_name.as_deref(),
        checksums_url.as_deref(),
        Some(allowed_source.as_str()),
        cancel_rx,
        move |progress| {
            let _ = app_for_emit.emit("app-update-progress", &progress);
        },
    )
    .await
}

#[tauri::command]
fn cancel_app_update_download(state: State<'_, AppState>) -> Result<bool, String> {
    let slot = state
        .update_download_cancel
        .lock()
        .map_err(|_| "更新下载状态锁异常".to_string())?;
    if let Some(tx) = slot.as_ref() {
        let _ = tx.send(true);
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
async fn install_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_path: String,
) -> Result<String, String> {
    let updates_dir = state.data_dir.join("updates");
    let msg = launch_update_installer(&updates_dir, &saved_path)?;
    #[cfg(target_os = "windows")]
    {
        // Windows 需尽快退出当前进程以释放 exe 句柄，配合 NSIS /P /UPDATE /R 原位覆盖并自动拉起新版
        state.quitting.store(true, Ordering::SeqCst);
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            app_handle.exit(0);
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
    Ok(msg)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_external_url_safe(&url)
}

#[tauri::command]
fn get_app_overview(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.core.overview().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_window_theme(
    window: tauri::Window,
    state: State<'_, AppState>,
    mode: String,
) -> Result<(), String> {
    // 根据前端主题明暗模式同步原生窗口标题栏配色，并去重相同模式避免无意义触发 Win32 边框重绘
    let normalized = match mode.trim().to_lowercase().as_str() {
        "light" => Some("light"),
        "dark" => Some("dark"),
        _ => None,
    };
    {
        let guard = state
            .last_window_theme
            .lock()
            .map_err(|_| "窗口主题状态锁异常".to_string())?;
        if guard.as_deref() == normalized {
            return Ok(());
        }
    }
    let theme = match normalized {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    };
    window.set_theme(theme).map_err(|e| e.to_string())?;
    let mut guard = state
        .last_window_theme
        .lock()
        .map_err(|_| "窗口主题状态锁异常".to_string())?;
    *guard = normalized.map(str::to_string);
    Ok(())
}

#[tauri::command]
fn show_app_window(app: AppHandle) -> Result<(), String> {
    show_main_window(&app);
    Ok(())
}

#[tauri::command]
fn vault_initialize(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_initialize(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_unlock(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_unlock(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_lock(state: State<'_, AppState>) -> Result<VaultStatus, String> {
    state.core.vault_lock().map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_export_bundle(
    state: State<'_, AppState>,
    backup_password: String,
) -> Result<VaultExportResult, String> {
    state
        .core
        .vault_export_bundle(&backup_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_import_bundle(
    state: State<'_, AppState>,
    input: VaultImportInput,
) -> Result<VaultImportResult, String> {
    state
        .core
        .vault_import_bundle(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mcp_client_config(state: State<'_, AppState>) -> Result<McpClientConfigInfo, String> {
    state.core.mcp_client_config().map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_change_password(
    state: State<'_, AppState>,
    input: VaultChangePasswordInput,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_change_password(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn audit_list_logs(state: State<'_, AppState>, limit: usize) -> Result<Vec<AuditLogEntry>, String> {
    state.core.audit_list_logs(limit).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_connections(state: State<'_, AppState>) -> Result<Vec<ConnectionSummary>, String> {
    state.core.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_connection(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<ConnectionSummary, String> {
    state.core.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_connection_draft(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<DbTestResult, String> {
    state
        .core
        .test_connection_draft(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_connection(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    state
        .core
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn assess_command_risk(state: State<'_, AppState>, input: RiskAssessInput) -> RiskAssessment {
    state.core.assess_risk(input)
}

#[tauri::command]
async fn db_test_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbTestResult, String> {
    state
        .core
        .db_test_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_schema_tree(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbSchemaTree, String> {
    state
        .core
        .db_schema_tree(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_list_database_tables(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<Vec<DbTableNode>, String> {
    state
        .core
        .db_list_database_tables(&connection_id, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_table_structure(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    table: String,
) -> Result<DbTableStructure, String> {
    state
        .core
        .db_table_structure(&connection_id, database.as_deref(), &table)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_execute_query(
    state: State<'_, AppState>,
    input: DbQueryInput,
    query_id: Option<String>,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_execute_query_with_id(input, query_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn db_cancel_query(state: State<'_, AppState>, query_id: String) -> bool {
    state.core.db_cancel_query(&query_id)
}

#[tauri::command]
async fn db_dump_sql(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbDumpSqlInput,
    task_id: String,
) -> Result<DbDumpSqlResult, String> {
    state
        .core
        .db_dump_sql(input, task_id, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_import_sql(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbImportSqlInput,
    task_id: String,
) -> Result<DbImportSqlResult, String> {
    state
        .core
        .db_import_sql(input, task_id, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn db_cancel_sql_io(state: State<'_, AppState>, task_id: String) -> bool {
    state.core.db_cancel_sql_io(&task_id)
}

#[tauri::command]
async fn pick_open_file(
    window: tauri::WebviewWindow,
    title: Option<String>,
    filter_name: Option<String>,
    filter_spec: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = title.unwrap_or_else(|| "选择文件".to_string());
    let f_name = filter_name.unwrap_or_else(|| "所有文件 (*.*)".to_string());
    let f_spec = filter_spec.unwrap_or_else(|| "*.*".to_string());
    #[cfg(target_os = "windows")]
    {
        let parent_hwnd: Option<isize> = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || {
            let handle = std::thread::spawn(move || {
                pick_open_file_win32(parent_hwnd, &dialog_title, &f_name, &f_spec)
            });
            handle
                .join()
                .map_err(|_| "文件选择线程异常中断".to_string())?
        })
        .await
        .map_err(|e| format!("文件选择任务异常: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, dialog_title, f_name, f_spec);
        Ok(None)
    }
}

#[tauri::command]
async fn pick_save_file(
    window: tauri::WebviewWindow,
    title: Option<String>,
    default_name: Option<String>,
    filter_name: Option<String>,
    filter_spec: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = title.unwrap_or_else(|| "保存文件".to_string());
    let def_name = default_name.unwrap_or_else(|| "dump.sql".to_string());
    let f_name = filter_name.unwrap_or_else(|| "SQL 脚本 (*.sql)".to_string());
    let f_spec = filter_spec.unwrap_or_else(|| "*.sql".to_string());
    #[cfg(target_os = "windows")]
    {
        let parent_hwnd: Option<isize> = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || {
            let handle = std::thread::spawn(move || {
                pick_save_file_win32(parent_hwnd, &dialog_title, &def_name, &f_name, &f_spec)
            });
            handle
                .join()
                .map_err(|_| "保存文件选择线程异常中断".to_string())?
        })
        .await
        .map_err(|e| format!("保存文件选择任务异常: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, dialog_title, def_name, f_name, f_spec);
        Ok(None)
    }
}

#[tauri::command]
async fn db_execute_batch_tx(
    state: State<'_, AppState>,
    input: DbBatchTxInput,
) -> Result<DbBatchTxResult, String> {
    state
        .core
        .db_execute_batch_tx(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_scan_keys(
    state: State<'_, AppState>,
    input: RedisScanInput,
) -> Result<Vec<RedisKeyEntry>, String> {
    state
        .core
        .redis_scan_keys(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_key_detail(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    db: Option<i64>,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_key_detail_in_db(&connection_id, &key, db)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_execute_command(
    state: State<'_, AppState>,
    input: RedisCommandInput,
) -> Result<RedisCommandResult, String> {
    state
        .core
        .redis_execute_command(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_save_key(
    state: State<'_, AppState>,
    input: RedisSaveKeyInput,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_save_key(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_delete_key(
    state: State<'_, AppState>,
    input: RedisDeleteKeyInput,
) -> Result<u64, String> {
    state
        .core
        .redis_delete_key(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn http_send_request(
    state: State<'_, AppState>,
    input: HttpRequestInput,
) -> Result<HttpResponseResult, String> {
    state
        .core
        .http_send_request(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn http_parse_curl(state: State<'_, AppState>, raw: String) -> Result<HttpRequestInput, String> {
    state.core.http_parse_curl(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
fn http_export_curl(state: State<'_, AppState>, input: HttpRequestInput) -> String {
    state.core.http_export_curl(&input)
}

#[tauri::command]
fn list_http_requests(state: State<'_, AppState>) -> Result<Vec<SavedHttpRequest>, String> {
    state.core.list_http_requests().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_http_request(
    state: State<'_, AppState>,
    input: SaveHttpRequestInput,
) -> Result<SavedHttpRequest, String> {
    state
        .core
        .save_http_request(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_http_request(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .delete_http_request(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_run_load_test(
    state: State<'_, AppState>,
    input: LoadTestInput,
) -> Result<LoadTestResult, String> {
    state
        .core
        .test_run_load_test(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn test_stop_load_test(state: State<'_, AppState>) -> Result<bool, String> {
    state.core.test_stop_load_test().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地 MITM HTTPS 抓包与一键回放 IPC 命令（Phase 2.4）
// ---------------------------------------------------------------------------

#[tauri::command]
fn mitm_status(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_status().map_err(|e| e.to_string())
}

#[tauri::command]
async fn mitm_start(
    state: State<'_, AppState>,
    input: MitmStartInput,
) -> Result<MitmProxyStatus, String> {
    state
        .core
        .mitm_start(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_stop(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_stop().map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_regenerate_ca(state: State<'_, AppState>) -> Result<MitmCaInfo, String> {
    state.core.mitm_regenerate_ca().map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_install_ca_cert(
    state: State<'_, AppState>,
    confirmed: bool,
    confirm_phrase: Option<String>,
) -> Result<String, String> {
    state
        .core
        .mitm_install_ca_cert(confirmed, confirm_phrase.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_list_entries(
    state: State<'_, AppState>,
    filter: Option<MitmListFilter>,
) -> Vec<CapturedHttpSummary> {
    state.core.mitm_list_entries(filter)
}

#[tauri::command]
fn mitm_get_entry_detail(
    state: State<'_, AppState>,
    id: String,
) -> Result<CapturedHttpDetail, String> {
    state
        .core
        .mitm_get_entry_detail(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_clear_entries(state: State<'_, AppState>) -> usize {
    state.core.mitm_clear_entries()
}

// ---------------------------------------------------------------------------
// AI / 离线自动化测试用例生成与断言执行 IPC 命令（Phase 2.5）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn test_generate_cases(
    state: State<'_, AppState>,
    input: GenerateTestCasesInput,
) -> Result<GenerateTestCasesResult, String> {
    state
        .core
        .test_generate_cases(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_run_suite(
    state: State<'_, AppState>,
    input: RunTestSuiteInput,
) -> Result<TestSuiteRunResult, String> {
    state
        .core
        .test_run_suite(input)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地软件服务管理与本机环境巡检 IPC 命令（Phase 3.1）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn runtime_detect_environments(
    state: State<'_, AppState>,
) -> Result<Vec<LocalRuntimeInfo>, String> {
    Ok(state.core.runtime_detect_environments().await)
}

#[tauri::command]
fn runtime_service_templates(state: State<'_, AppState>) -> Vec<ServiceTemplateItem> {
    state.core.runtime_service_templates()
}

#[tauri::command]
async fn runtime_list_services(
    state: State<'_, AppState>,
) -> Result<Vec<ManagedServiceStatus>, String> {
    state
        .core
        .runtime_list_services()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_save_service(
    state: State<'_, AppState>,
    input: SaveManagedServiceInput,
) -> Result<ManagedServiceConfig, String> {
    state
        .core
        .runtime_save_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_service_action(
    state: State<'_, AppState>,
    input: RuntimeServiceActionInput,
) -> Result<String, String> {
    state
        .core
        .runtime_service_action(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_delete_service(
    state: State<'_, AppState>,
    input: RuntimeDeleteServiceInput,
) -> Result<String, String> {
    state
        .core
        .runtime_delete_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_service_logs(
    state: State<'_, AppState>,
    service_id: String,
    tail: usize,
) -> RuntimeServiceLogsResult {
    state.core.runtime_service_logs(&service_id, tail)
}

#[tauri::command]
fn runtime_register_connection(
    state: State<'_, AppState>,
    input: RegisterServiceConnectionInput,
) -> Result<ConnectionSummary, String> {
    state
        .core
        .runtime_register_connection(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_software_catalog(
    state: State<'_, AppState>,
) -> Result<Vec<SoftwareCatalogItem>, String> {
    Ok(state.core.runtime_software_catalog().await)
}

#[tauri::command]
fn runtime_get_install_dir(state: State<'_, AppState>) -> SoftwareInstallDirInfo {
    state.core.runtime_get_install_dir()
}

#[tauri::command]
fn runtime_set_install_dir(
    state: State<'_, AppState>,
    install_dir: String,
) -> Result<SoftwareInstallDirInfo, String> {
    state
        .core
        .runtime_set_install_dir(&install_dir)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_open_install_dir(state: State<'_, AppState>) -> Result<(), String> {
    state
        .core
        .runtime_open_install_dir()
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_install_software(
    state: State<'_, AppState>,
    input: SoftwareInstallInput,
) -> Result<SoftwareInstallResult, String> {
    state
        .core
        .runtime_install_software(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_read_software_config(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<SoftwareConfigFile, String> {
    state
        .core
        .runtime_read_software_config(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_write_software_config(
    state: State<'_, AppState>,
    software_id: String,
    content: String,
) -> Result<SoftwareConfigFile, String> {
    state
        .core
        .runtime_write_software_config(&software_id, &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_open_homepage(state: State<'_, AppState>, software_id: String) -> Result<(), String> {
    state
        .core
        .runtime_open_homepage(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_open_software_dir(
    state: State<'_, AppState>,
    software_id: String,
    scope: String,
) -> Result<(), String> {
    state
        .core
        .runtime_open_software_dir(&software_id, &scope)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_software_logs(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<SoftwareLogsResult, String> {
    state
        .core
        .runtime_software_logs(&software_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_clear_software_logs(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<(), String> {
    state
        .core
        .runtime_clear_software_logs(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_uninstall_software_version(
    state: State<'_, AppState>,
    software_id: String,
    version: String,
) -> Result<(), String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        OxiHelmCore::uninstall_software_version_at(&data_dir, &software_id, &version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("卸载任务异常: {e}"))?
}

#[tauri::command]
async fn runtime_quick_start_software(
    state: State<'_, AppState>,
    software_id: String,
    version: Option<String>,
    port: Option<u16>,
) -> Result<ManagedServiceStatus, String> {
    state
        .core
        .runtime_quick_start_software(&software_id, version.as_deref(), port)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_activate_software_version(
    state: State<'_, AppState>,
    software_id: String,
    version: String,
) -> Result<String, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        OxiHelmCore::activate_software_version_at(&data_dir, &software_id, &version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("切换全局默认版本异常: {e}"))?
}

/// 启动后台非阻塞软件下载/安装任务并立即返回初始状态快照。
#[tauri::command]
async fn runtime_start_software_install(
    state: State<'_, AppState>,
    input: SoftwareInstallInput,
) -> Result<SoftwareInstallTaskState, String> {
    state
        .core
        .runtime_start_software_install(input)
        .map_err(|e| e.to_string())
}

/// 取消指定软件正在进行的后台下载/安装任务。
#[tauri::command]
fn runtime_cancel_software_install(state: State<'_, AppState>, software_id: String) -> bool {
    state.core.runtime_cancel_software_install(&software_id)
}

/// 列出全部后台软件下载/安装任务快照。
#[tauri::command]
fn runtime_list_install_tasks(state: State<'_, AppState>) -> Vec<SoftwareInstallTaskState> {
    state.core.runtime_list_install_tasks()
}

/// 关闭并清理已结束的软件安装任务状态提示。
#[tauri::command]
fn runtime_dismiss_install_task(state: State<'_, AppState>, software_id: String) {
    state.core.runtime_dismiss_install_task(&software_id);
}

#[cfg(target_os = "windows")]
fn pick_directory_win32(
    parent_hwnd: Option<isize>,
    initial_dir: Option<&str>,
) -> Result<Option<String>, String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let _guard = ComGuard(hr.is_ok());

    let dialog: IFileOpenDialog =
        unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("初始化系统目录选择框失败: {e}"))?;

    let opts =
        unsafe { dialog.GetOptions() }.map_err(|e| format!("读取目录选择框选项失败: {e}"))?;
    unsafe { dialog.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR) }
        .map_err(|e| format!("配置目录选择框选项失败: {e}"))?;
    unsafe { dialog.SetTitle(&HSTRING::from("选择软件安装目录")) }
        .map_err(|e| format!("设置目录选择框标题失败: {e}"))?;

    if let Some(raw) = initial_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let mut candidate = std::path::PathBuf::from(raw);
        while !candidate.is_dir() {
            if let Some(parent) = candidate.parent() {
                candidate = parent.to_path_buf();
            } else {
                break;
            }
        }
        if candidate.is_dir() {
            let wide = HSTRING::from(candidate.to_string_lossy().as_ref());
            if let Ok(item) =
                unsafe { SHCreateItemFromParsingName::<_, _, IShellItem>(&wide, None) }
            {
                let _ = unsafe { dialog.SetFolder(&item) };
            }
        }
    }

    let owner = parent_hwnd
        .filter(|&h| h != 0)
        .map(|h| HWND(h as *mut core::ffi::c_void));

    match unsafe { dialog.Show(owner) } {
        Ok(()) => {
            let result_item =
                unsafe { dialog.GetResult() }.map_err(|e| format!("读取所选目录结果失败: {e}"))?;
            let pwstr = unsafe { result_item.GetDisplayName(SIGDN_FILESYSPATH) }
                .map_err(|e| format!("读取目录路径失败: {e}"))?;
            let path =
                unsafe { pwstr.to_string() }.map_err(|e| format!("解析目录路径编码失败: {e}"))?;
            unsafe {
                CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            }
            if path.trim().is_empty() {
                Ok(None)
            } else {
                Ok(Some(path))
            }
        }
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
        Err(e) => Err(format!("打开目录选择框失败: {e}")),
    }
}

/// 唤起操作系统原生置顶目录选择对话框（Windows 使用 IFileOpenDialog 并绑定主窗口 HWND 作为 owner）。
#[tauri::command]
async fn runtime_pick_directory(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let parent_hwnd: Option<isize> = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || {
            let handle = std::thread::spawn(move || {
                pick_directory_win32(parent_hwnd, initial_dir.as_deref())
            });
            handle
                .join()
                .map_err(|_| "目录选择线程异常中断".to_string())?
        })
        .await
        .map_err(|e| format!("目录选择任务异常: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, initial_dir);
        Ok(None)
    }
}

// ---------------------------------------------------------------------------
// SSH 终端、SFTP 文件管理与主机监控 IPC 命令（Phase 1.2）
// ---------------------------------------------------------------------------

/// 解析当前用户的 `~/.ssh` 目录路径（Windows 优先 USERPROFILE）。
fn resolve_user_ssh_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    Some(home.join(".ssh"))
}

/// 扫描本机 `~/.ssh` 目录下的潜在私钥文件清单（仅返回元信息，不读取内容）。
#[tauri::command]
fn ssh_list_local_keys() -> Result<Vec<LocalSshKeyInfo>, String> {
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
fn ssh_read_local_key(file_name: String) -> Result<String, String> {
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
async fn ssh_test_connection(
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
async fn ssh_open_terminal(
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
fn ssh_attach_terminal(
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
async fn ssh_write_terminal(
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
async fn ssh_resize_terminal(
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
async fn ssh_close_terminal(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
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
async fn ssh_exec_command(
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
async fn ssh_host_metrics(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<HostMetricsSnapshot, String> {
    state
        .core
        .ssh_host_metrics(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_list_dir(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<SftpListResult, String> {
    state
        .core
        .sftp_list_dir(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_read_text_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<String, String> {
    state
        .core
        .sftp_read_text_file(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_write_text_file(
    state: State<'_, AppState>,
    input: SftpWriteTextInput,
) -> Result<(), String> {
    state
        .core
        .sftp_write_text_file(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_upload_file(
    state: State<'_, AppState>,
    connection_id: String,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_upload_file(&connection_id, &local_path, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_download_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
    local_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_download_file(&connection_id, &remote_path, &local_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_mkdir(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .core
        .sftp_mkdir(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_delete(state: State<'_, AppState>, input: SftpDeleteInput) -> Result<(), String> {
    state
        .core
        .sftp_delete(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_rename(state: State<'_, AppState>, input: SftpRenameInput) -> Result<(), String> {
    state
        .core
        .sftp_rename(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_chmod(state: State<'_, AppState>, input: SftpChmodInput) -> Result<(), String> {
    state
        .core
        .sftp_chmod(input)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// BYOK AI 助手配置与对话 IPC 命令（Phase 1.2）
// ---------------------------------------------------------------------------

#[tauri::command]
fn ai_get_config(state: State<'_, AppState>) -> Result<AiConfigView, String> {
    state.core.ai_get_config().map_err(|e| e.to_string())
}

#[tauri::command]
fn ai_save_config(
    state: State<'_, AppState>,
    input: SaveAiConfigInput,
) -> Result<AiConfigView, String> {
    state.core.ai_save_config(input).map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_test_config(state: State<'_, AppState>) -> Result<String, String> {
    state.core.ai_test_config().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_chat(state: State<'_, AppState>, input: AiChatInput) -> Result<AiChatReply, String> {
    state.core.ai_chat(input).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_chat_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: String,
    input: AiChatInput,
) -> Result<AiChatReply, String> {
    let sid = stream_id.trim().to_string();
    if sid.is_empty() {
        return Err("流式对话标识不能为空".to_string());
    }
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut map = state
            .ai_stream_cancels
            .lock()
            .map_err(|_| "AI 流式状态锁异常".to_string())?;
        map.insert(sid.clone(), cancel_tx);
    }

    let event_name = format!("ai-chat-stream://{sid}");
    let app_for_emit = app.clone();
    let sid_for_emit = sid.clone();
    let res = state
        .core
        .ai_chat_stream(input, Some(cancel_rx), move |kind, text, model| {
            let payload = AiChatStreamChunk {
                stream_id: sid_for_emit.clone(),
                kind: kind.to_string(),
                text: text.to_string(),
                model: model.map(str::to_string),
            };
            let _ = app_for_emit.emit(&event_name, &payload);
        })
        .await;

    if let Ok(mut map) = state.ai_stream_cancels.lock() {
        map.remove(&sid);
    }
    res.map_err(|e| e.to_string())
}

#[tauri::command]
fn ai_chat_cancel_stream(state: State<'_, AppState>, stream_id: String) -> bool {
    let sid = stream_id.trim();
    if sid.is_empty() {
        return false;
    }
    if let Ok(map) = state.ai_stream_cancels.lock() {
        if let Some(tx) = map.get(sid) {
            return tx.send(true).is_ok();
        }
    }
    false
}

// ---------------------------------------------------------------------------
// 本地离线工具箱 IPC 命令（Phase 2.1）
// ---------------------------------------------------------------------------

#[tauri::command]
fn toolbox_list_ports(
    state: State<'_, AppState>,
    filter_port: Option<u16>,
    query: Option<String>,
) -> Result<Vec<PortProcessInfo>, String> {
    state
        .core
        .toolbox_list_ports(filter_port, query.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_kill_process(
    state: State<'_, AppState>,
    input: KillProcessInput,
) -> Result<KillProcessResult, String> {
    state
        .core
        .toolbox_kill_process(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_list_totp_codes(state: State<'_, AppState>) -> Result<Vec<TotpCodeSnapshot>, String> {
    state
        .core
        .toolbox_list_totp_codes()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_save_totp(
    state: State<'_, AppState>,
    input: SaveTotpInput,
) -> Result<TotpAccountView, String> {
    state
        .core
        .toolbox_save_totp(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_delete_totp(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .toolbox_delete_totp(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_parse_otpauth_uri(
    state: State<'_, AppState>,
    uri: String,
) -> Result<ParsedOtpAuthUri, String> {
    state
        .core
        .toolbox_parse_otpauth_uri(&uri)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_decode_jwt(
    state: State<'_, AppState>,
    token: String,
) -> Result<JwtDecodeResult, String> {
    state
        .core
        .toolbox_decode_jwt(&token)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_compute_hashes(state: State<'_, AppState>, text: String) -> HashDigestResult {
    state.core.toolbox_compute_hashes(&text)
}

#[tauri::command]
fn toolbox_generate_passwords(
    state: State<'_, AppState>,
    opts: PasswordGenOptions,
) -> Result<Vec<String>, String> {
    state
        .core
        .toolbox_generate_passwords(opts)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_generate_uuids(state: State<'_, AppState>, count: usize) -> Vec<String> {
    state.core.toolbox_generate_uuids(count)
}

#[tauri::command]
async fn toolbox_probe_tcp(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    timeout_ms: u64,
) -> Result<TcpProbeResult, String> {
    state
        .core
        .toolbox_probe_tcp(&host, port, timeout_ms)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_wechat_status(state: State<'_, AppState>) -> WechatStatusInfo {
    state.core.toolbox_wechat_status()
}

#[cfg(target_os = "windows")]
fn pick_open_file_win32(
    parent_hwnd: Option<isize>,
    title: &str,
    filter_name: &str,
    filter_spec: &str,
) -> Result<Option<String>, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
        SIGDN_FILESYSPATH,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let _guard = ComGuard(hr.is_ok());

    let dialog: IFileOpenDialog =
        unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("初始化系统文件选择框失败: {e}"))?;
    let opts =
        unsafe { dialog.GetOptions() }.map_err(|e| format!("读取文件选择框选项失败: {e}"))?;
    unsafe { dialog.SetOptions(opts | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR) }
        .map_err(|e| format!("配置文件选择框选项失败: {e}"))?;
    let _ = unsafe { dialog.SetTitle(&HSTRING::from(title)) };

    let h_name = HSTRING::from(filter_name);
    let h_spec = HSTRING::from(filter_spec);
    let h_all_name = HSTRING::from("所有文件 (*.*)");
    let h_all_spec = HSTRING::from("*.*");
    let filters = [
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(h_name.as_ptr()),
            pszSpec: PCWSTR(h_spec.as_ptr()),
        },
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(h_all_name.as_ptr()),
            pszSpec: PCWSTR(h_all_spec.as_ptr()),
        },
    ];
    let _ = unsafe { dialog.SetFileTypes(&filters) };

    let owner = parent_hwnd
        .filter(|&h| h != 0)
        .map(|h| HWND(h as *mut core::ffi::c_void));
    match unsafe { dialog.Show(owner) } {
        Ok(()) => {
            let item =
                unsafe { dialog.GetResult() }.map_err(|e| format!("读取所选文件结果失败: {e}"))?;
            let pwstr = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }
                .map_err(|e| format!("读取文件路径失败: {e}"))?;
            let path =
                unsafe { pwstr.to_string() }.map_err(|e| format!("解析文件路径编码失败: {e}"))?;
            unsafe {
                CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            }
            Ok(if path.trim().is_empty() {
                None
            } else {
                Some(path)
            })
        }
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
        Err(e) => Err(format!("打开文件选择框失败: {e}")),
    }
}

#[cfg(target_os = "windows")]
fn pick_save_file_win32(
    parent_hwnd: Option<isize>,
    title: &str,
    default_name: &str,
    filter_name: &str,
    filter_spec: &str,
) -> Result<Option<String>, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_OVERWRITEPROMPT,
        SIGDN_FILESYSPATH,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let _guard = ComGuard(hr.is_ok());

    let dialog: IFileSaveDialog =
        unsafe { CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("初始化保存文件对话框失败: {e}"))?;
    let opts =
        unsafe { dialog.GetOptions() }.map_err(|e| format!("读取保存对话框选项失败: {e}"))?;
    unsafe {
        dialog.SetOptions(opts | FOS_OVERWRITEPROMPT | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR)
    }
    .map_err(|e| format!("配置保存对话框选项失败: {e}"))?;
    let _ = unsafe { dialog.SetTitle(&HSTRING::from(title)) };
    let _ = unsafe { dialog.SetFileName(&HSTRING::from(default_name)) };

    let h_name = HSTRING::from(filter_name);
    let h_spec = HSTRING::from(filter_spec);
    let h_all_name = HSTRING::from("所有文件 (*.*)");
    let h_all_spec = HSTRING::from("*.*");
    let filters = [
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(h_name.as_ptr()),
            pszSpec: PCWSTR(h_spec.as_ptr()),
        },
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(h_all_name.as_ptr()),
            pszSpec: PCWSTR(h_all_spec.as_ptr()),
        },
    ];
    let _ = unsafe { dialog.SetFileTypes(&filters) };

    let owner = parent_hwnd
        .filter(|&h| h != 0)
        .map(|h| HWND(h as *mut core::ffi::c_void));
    match unsafe { dialog.Show(owner) } {
        Ok(()) => {
            let item =
                unsafe { dialog.GetResult() }.map_err(|e| format!("读取保存路径失败: {e}"))?;
            let pwstr = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }
                .map_err(|e| format!("读取保存路径文本失败: {e}"))?;
            let path =
                unsafe { pwstr.to_string() }.map_err(|e| format!("解析保存路径编码失败: {e}"))?;
            unsafe {
                CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            }
            Ok(if path.trim().is_empty() {
                None
            } else {
                Some(path)
            })
        }
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
        Err(e) => Err(format!("打开保存对话框失败: {e}")),
    }
}

#[cfg(target_os = "windows")]
fn pick_exe_win32(parent_hwnd: Option<isize>) -> Result<Option<String>, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
        SIGDN_FILESYSPATH,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let _guard = ComGuard(hr.is_ok());

    let dialog: IFileOpenDialog =
        unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("初始化系统文件选择框失败: {e}"))?;

    let opts =
        unsafe { dialog.GetOptions() }.map_err(|e| format!("读取文件选择框选项失败: {e}"))?;
    unsafe { dialog.SetOptions(opts | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR) }
        .map_err(|e| format!("配置文件选择框选项失败: {e}"))?;
    unsafe { dialog.SetTitle(&HSTRING::from("选择微信主程序")) }
        .map_err(|e| format!("设置文件选择框标题失败: {e}"))?;

    // 保持 HSTRING 存活覆盖 SetFileTypes 调用，确保 PCWSTR 指针不悬垂
    let name_wx = HSTRING::from("微信程序 (Weixin.exe;WeChat.exe)");
    let spec_wx = HSTRING::from("Weixin.exe;WeChat.exe");
    let name_exe = HSTRING::from("可执行文件 (*.exe)");
    let spec_exe = HSTRING::from("*.exe");
    let filters = [
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(name_wx.as_ptr()),
            pszSpec: PCWSTR(spec_wx.as_ptr()),
        },
        COMDLG_FILTERSPEC {
            pszName: PCWSTR(name_exe.as_ptr()),
            pszSpec: PCWSTR(spec_exe.as_ptr()),
        },
    ];
    let _ = unsafe { dialog.SetFileTypes(&filters) };

    let owner = parent_hwnd
        .filter(|&h| h != 0)
        .map(|h| HWND(h as *mut core::ffi::c_void));

    match unsafe { dialog.Show(owner) } {
        Ok(()) => {
            let result_item =
                unsafe { dialog.GetResult() }.map_err(|e| format!("读取所选文件结果失败: {e}"))?;
            let pwstr = unsafe { result_item.GetDisplayName(SIGDN_FILESYSPATH) }
                .map_err(|e| format!("读取文件路径失败: {e}"))?;
            let path =
                unsafe { pwstr.to_string() }.map_err(|e| format!("解析文件路径编码失败: {e}"))?;
            unsafe {
                CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            }
            if path.trim().is_empty() {
                Ok(None)
            } else {
                Ok(Some(path))
            }
        }
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
        Err(e) => Err(format!("打开文件选择框失败: {e}")),
    }
}

#[tauri::command]
async fn toolbox_wechat_pick_exe(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = state;
        let parent_hwnd: Option<isize> = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || {
            let handle = std::thread::spawn(move || pick_exe_win32(parent_hwnd));
            handle
                .join()
                .map_err(|_| "文件选择线程异常中断".to_string())?
        })
        .await
        .map_err(|e| format!("文件选择任务异常: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        state
            .core
            .toolbox_wechat_pick_exe()
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn toolbox_wechat_launch(
    state: State<'_, AppState>,
    input: WechatLaunchInput,
) -> Result<WechatActionResult, String> {
    state
        .core
        .toolbox_wechat_launch(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_wechat_close_all(
    state: State<'_, AppState>,
    confirmed: bool,
) -> Result<WechatActionResult, String> {
    state
        .core
        .toolbox_wechat_close_all(confirmed)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_compute_totp_ephemeral(
    state: State<'_, AppState>,
    raw_input: String,
) -> Result<TotpEphemeralResult, String> {
    state
        .core
        .toolbox_compute_totp_ephemeral(&raw_input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toolbox_network_egress(state: State<'_, AppState>) -> Result<NetworkEgressInfo, String> {
    state
        .core
        .toolbox_network_egress()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toolbox_network_diagnose(
    state: State<'_, AppState>,
    host: String,
    port: Option<u16>,
) -> Result<NetworkDiagnoseResult, String> {
    state
        .core
        .toolbox_network_diagnose(&host, port)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toolbox_http_speed_test(
    state: State<'_, AppState>,
    url: String,
) -> Result<HttpSpeedTestResult, String> {
    state
        .core
        .toolbox_http_speed_test(&url)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toolbox_url_timing(
    state: State<'_, AppState>,
    url: String,
) -> Result<UrlTimingResult, String> {
    state
        .core
        .toolbox_url_timing(&url)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地 Docker 容器与镜像运维 IPC 命令（Phase 2.2）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn docker_overview(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<DockerOverview, String> {
    state
        .core
        .docker_overview_target(connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_list_containers(
    state: State<'_, AppState>,
    include_all: bool,
    query: Option<String>,
    connection_id: Option<String>,
) -> Result<Vec<DockerContainerSummary>, String> {
    state
        .core
        .docker_list_containers_target(include_all, query.as_deref(), connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_inspect_container(
    state: State<'_, AppState>,
    container_id: String,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_inspect_container(&container_id, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_container_logs(
    state: State<'_, AppState>,
    input: DockerContainerLogsInput,
    connection_id: Option<String>,
) -> Result<DockerContainerLogsResult, String> {
    state
        .core
        .docker_container_logs_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_container_action(
    state: State<'_, AppState>,
    input: DockerContainerActionInput,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_container_action_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_list_images(
    state: State<'_, AppState>,
    query: Option<String>,
    connection_id: Option<String>,
) -> Result<Vec<DockerImageSummary>, String> {
    state
        .core
        .docker_list_images_target(query.as_deref(), connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_remove_image(
    state: State<'_, AppState>,
    input: DockerRemoveImageInput,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_remove_image_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 运维扩展 IPC 命令：网站部署 / SSL 证书 / 网页监控 / 内网穿透
// ---------------------------------------------------------------------------

#[tauri::command]
async fn ops_list_remote_sites(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<RemoteSitesOverview, String> {
    state
        .core
        .ops_list_remote_sites(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_deploy_site(
    state: State<'_, AppState>,
    input: DeploySiteInput,
) -> Result<DeploySiteResult, String> {
    state
        .core
        .ops_deploy_site(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_inspect_domain_ssl(
    state: State<'_, AppState>,
    domain: String,
    port: Option<u16>,
) -> Result<SslCertInfo, String> {
    state
        .core
        .ops_inspect_domain_ssl(&domain, port)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_list_remote_certs(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<SslCertInfo>, String> {
    state
        .core
        .ops_list_remote_certs(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_issue_or_renew_cert(
    state: State<'_, AppState>,
    input: IssueSslCertInput,
) -> Result<IssueSslCertResult, String> {
    state
        .core
        .ops_issue_or_renew_cert(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_monitor_snapshot(state: State<'_, AppState>) -> Result<WebMonitorSnapshot, String> {
    state.core.ops_monitor_snapshot().map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_monitor_save_task(
    state: State<'_, AppState>,
    input: SaveWebMonitorInput,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_save_task(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_monitor_delete_task(
    state: State<'_, AppState>,
    id: String,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_delete_task(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_monitor_save_channel(
    state: State<'_, AppState>,
    input: SaveMonitorChannelInput,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_save_channel(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_monitor_delete_channel(
    state: State<'_, AppState>,
    id: String,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_delete_channel(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_monitor_test_channel(
    state: State<'_, AppState>,
    id: String,
) -> Result<String, String> {
    state
        .core
        .ops_monitor_test_channel(&id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ops_monitor_check_now(
    state: State<'_, AppState>,
    task_id: Option<String>,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_check_now(task_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_tunnel_overview(state: State<'_, AppState>) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_overview().map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_tunnel_save(
    state: State<'_, AppState>,
    input: SaveIntranetTunnelInput,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_save(input).map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_tunnel_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_delete(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_tunnel_start(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_start(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn ops_tunnel_stop(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_stop(&id).map_err(|e| e.to_string())
}

/// 启动 Tauri 2 桌面应用运行时。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let core = OxiHelmCore::open_default().expect("初始化 OxiHelm 本地内核失败");
    let data_dir = core
        .vault_status()
        .map(|s| PathBuf::from(s.data_dir))
        .unwrap_or_else(|_| PathBuf::from("./oxihelm-data"));
    let mut initial_settings = load_desktop_settings(&data_dir);
    initial_settings.auto_start = is_autostart_enabled();
    let initial_tray_visible = initial_settings.tray_enabled;

    tauri::Builder::default()
        .manage(AppState {
            core,
            data_dir,
            desktop_settings: Mutex::new(initial_settings),
            quitting: AtomicBool::new(false),
            ai_stream_cancels: Mutex::new(HashMap::new()),
            update_download_cancel: Mutex::new(None),
            ssh_output_buffers: Mutex::new(HashMap::new()),
            // 与 tauri.conf.json 默认 "theme": "Light" 对齐，首帧浅色模式跳过重复 set_theme
            last_window_theme: Mutex::new(Some("light".to_string())),
            last_scale_factor: Mutex::new(None),
        })
        .setup(move |app| {
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 OxiHelm", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("OxiHelm")
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => show_main_window(app_handle),
                    "quit" => {
                        let state = app_handle.state::<AppState>();
                        state.quitting.store(true, Ordering::SeqCst);
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            let tray = tray_builder.build(app)?;
            let _ = tray.set_visible(initial_tray_visible);

            // Windows 多屏异 DPI 最小化/还原防缩放跳变护栏
            #[cfg(target_os = "windows")]
            if let Some(main_win) = app.get_webview_window("main") {
                let initial_scale = main_win.scale_factor().unwrap_or(1.0);
                if let Ok(mut guard) = app.state::<AppState>().last_scale_factor.lock() {
                    *guard = Some(initial_scale);
                }
                win_webview_dpi::install_guard(&main_win, initial_scale);
            }

            // 启动兜底：若前端首帧异常未能及时唤醒窗口，1500ms 后自动显示主窗口避免隐身
            let fallback_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                if let Some(w) = fallback_handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        show_main_window(&fallback_handle);
                    }
                }
            });

            // 后台转发 MITM 实时抓包请求事件到前端 WebView
            let app_handle_mitm = app.handle().clone();
            let mut mitm_rx = app.state::<AppState>().core.subscribe_mitm_captures();
            tauri::async_runtime::spawn(async move {
                loop {
                    match mitm_rx.recv().await {
                        Ok(summary) => {
                            let _ = app_handle_mitm.emit("mitm-entry-captured", &summary);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // 后台转发软件下载/安装流式进度事件到前端 WebView
            let app_handle = app.handle().clone();
            let mut install_rx = app
                .state::<AppState>()
                .core
                .subscribe_software_install_events();
            tauri::async_runtime::spawn(async move {
                loop {
                    match install_rx.recv().await {
                        Ok(evt) => {
                            let _ = app_handle.emit("software-install-progress", &evt);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<AppState>();
                let quitting = state.quitting.load(Ordering::SeqCst);
                let should_hide = state
                    .desktop_settings
                    .lock()
                    .map(|cfg| cfg.tray_enabled && cfg.close_to_tray)
                    .unwrap_or(false);
                if !quitting && should_hide {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            #[cfg(target_os = "windows")]
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                // 仅窗口处于非最小化状态时同步真实跨屏 DPI 缩放
                if !window.is_minimized().unwrap_or(false) {
                    let state = window.state::<AppState>();
                    let mut should_apply = false;
                    if let Ok(mut guard) = state.last_scale_factor.lock() {
                        if should_update_rasterization_scale(*guard, *scale_factor) {
                            *guard = Some(*scale_factor);
                            should_apply = true;
                        }
                    }
                    if should_apply {
                        if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                            win_webview_dpi::apply_scale(&wv, *scale_factor);
                        }
                    }
                }
            }
            #[cfg(target_os = "windows")]
            WindowEvent::Resized(size) => {
                // 还原窗口后核对真实缩放倍率（同屏还原不触发任何变更，避免闪烁）
                if size.width > 0 && size.height > 0 && !window.is_minimized().unwrap_or(false) {
                    if let Ok(scale) = window.scale_factor() {
                        let state = window.state::<AppState>();
                        let mut should_apply = false;
                        if let Ok(mut guard) = state.last_scale_factor.lock() {
                            if should_update_rasterization_scale(*guard, scale) {
                                *guard = Some(scale);
                                should_apply = true;
                            }
                        }
                        if should_apply {
                            if let Some(wv) = window.app_handle().get_webview_window(window.label())
                            {
                                win_webview_dpi::apply_scale(&wv, scale);
                            }
                        }
                    }
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_app_overview,
            set_window_theme,
            show_app_window,
            get_desktop_settings,
            save_desktop_settings,
            check_app_update,
            download_app_update,
            cancel_app_update_download,
            install_app_update,
            open_external_url,
            vault_initialize,
            vault_unlock,
            vault_lock,
            vault_export_bundle,
            vault_import_bundle,
            vault_change_password,
            audit_list_logs,
            mcp_client_config,
            list_connections,
            save_connection,
            test_connection_draft,
            delete_connection,
            assess_command_risk,
            db_test_connection,
            db_schema_tree,
            db_list_database_tables,
            db_table_structure,
            db_execute_query,
            db_cancel_query,
            db_execute_batch_tx,
            db_dump_sql,
            db_import_sql,
            db_cancel_sql_io,
            pick_open_file,
            pick_save_file,
            redis_scan_keys,
            redis_key_detail,
            redis_execute_command,
            redis_save_key,
            redis_delete_key,
            http_send_request,
            http_parse_curl,
            http_export_curl,
            list_http_requests,
            save_http_request,
            delete_http_request,
            test_run_load_test,
            test_stop_load_test,
            mitm_status,
            mitm_start,
            mitm_stop,
            mitm_regenerate_ca,
            mitm_install_ca_cert,
            mitm_list_entries,
            mitm_get_entry_detail,
            mitm_clear_entries,
            test_generate_cases,
            test_run_suite,
            ssh_list_local_keys,
            ssh_read_local_key,
            ssh_test_connection,
            ssh_open_terminal,
            ssh_attach_terminal,
            ssh_write_terminal,
            ssh_resize_terminal,
            ssh_close_terminal,
            ssh_exec_command,
            ssh_host_metrics,
            sftp_list_dir,
            sftp_read_text_file,
            sftp_write_text_file,
            sftp_upload_file,
            sftp_download_file,
            sftp_mkdir,
            sftp_delete,
            sftp_rename,
            sftp_chmod,
            ai_get_config,
            ai_save_config,
            ai_test_config,
            ai_chat,
            ai_chat_stream,
            ai_chat_cancel_stream,
            toolbox_list_ports,
            toolbox_kill_process,
            toolbox_list_totp_codes,
            toolbox_save_totp,
            toolbox_delete_totp,
            toolbox_parse_otpauth_uri,
            toolbox_decode_jwt,
            toolbox_compute_hashes,
            toolbox_generate_passwords,
            toolbox_generate_uuids,
            toolbox_probe_tcp,
            toolbox_wechat_status,
            toolbox_wechat_pick_exe,
            toolbox_wechat_launch,
            toolbox_wechat_close_all,
            toolbox_compute_totp_ephemeral,
            toolbox_network_egress,
            toolbox_network_diagnose,
            toolbox_http_speed_test,
            toolbox_url_timing,
            docker_overview,
            docker_list_containers,
            docker_inspect_container,
            docker_container_logs,
            docker_container_action,
            docker_list_images,
            docker_remove_image,
            ops_list_remote_sites,
            ops_deploy_site,
            ops_inspect_domain_ssl,
            ops_list_remote_certs,
            ops_issue_or_renew_cert,
            ops_monitor_snapshot,
            ops_monitor_save_task,
            ops_monitor_delete_task,
            ops_monitor_save_channel,
            ops_monitor_delete_channel,
            ops_monitor_test_channel,
            ops_monitor_check_now,
            ops_tunnel_overview,
            ops_tunnel_save,
            ops_tunnel_delete,
            ops_tunnel_start,
            ops_tunnel_stop,
            runtime_detect_environments,
            runtime_service_templates,
            runtime_list_services,
            runtime_save_service,
            runtime_service_action,
            runtime_delete_service,
            runtime_service_logs,
            runtime_register_connection,
            runtime_software_catalog,
            runtime_get_install_dir,
            runtime_set_install_dir,
            runtime_open_install_dir,
            runtime_install_software,
            runtime_start_software_install,
            runtime_cancel_software_install,
            runtime_list_install_tasks,
            runtime_dismiss_install_task,
            runtime_read_software_config,
            runtime_write_software_config,
            runtime_open_homepage,
            runtime_open_software_dir,
            runtime_software_logs,
            runtime_clear_software_logs,
            runtime_uninstall_software_version,
            runtime_quick_start_software,
            runtime_activate_software_version,
            runtime_pick_directory,
        ])
        .build(tauri::generate_context!())
        .expect("构建 OxiHelm 桌面客户端失败")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.core.shutdown_all();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ssh_output_gate_buffers_then_flushes_in_fifo_order() {
        let mut gate = SshOutputGate::default();
        let mut emitted: Vec<Vec<u8>> = Vec::new();
        let mut closed: Vec<String> = Vec::new();

        // 未获得 sid 且未就绪时必须缓冲，不丢失 MOTD 首包
        gate.push_or_emit(b"Welcome ".to_vec(), false, |b| emitted.push(b.to_vec()));
        gate.push_or_emit(b"to Ubuntu".to_vec(), true, |b| emitted.push(b.to_vec()));
        gate.mark_closed_or_emit("eof".to_string(), true, |r| closed.push(r.to_string()));
        assert!(emitted.is_empty());
        assert!(closed.is_empty());

        // 前端监听就绪后按 FIFO 顺序冲刷缓冲并补发关闭事件
        gate.attach_and_flush(|b| emitted.push(b.to_vec()), |r| closed.push(r.to_string()));
        assert_eq!(emitted, vec![b"Welcome ".to_vec(), b"to Ubuntu".to_vec()]);
        assert_eq!(closed, vec!["eof".to_string()]);

        // 就绪后后续输出直接透传
        gate.push_or_emit(b"prompt$ ".to_vec(), true, |b| emitted.push(b.to_vec()));
        assert_eq!(emitted.last().map(Vec::as_slice), Some(&b"prompt$ "[..]));
    }

    #[test]
    fn test_ssh_output_gate_enforces_buffer_limit() {
        let mut gate = SshOutputGate::default();
        let big_first = vec![b'A'; SSH_PENDING_BUFFER_MAX_BYTES - 10];
        let second = vec![b'B'; 64];

        gate.push_or_emit(big_first, true, |_| {});
        gate.push_or_emit(second.clone(), true, |_| {});
        assert!(gate.pending_bytes <= SSH_PENDING_BUFFER_MAX_BYTES);

        let mut flushed = Vec::new();
        gate.attach_and_flush(|b| flushed.extend_from_slice(b), |_| {});
        assert_eq!(flushed, second);
    }

    #[test]
    fn test_minimize_wm_move_guard_and_scale_dedupe() {
        // 最小化停泊坐标 (-32000, -32000) 或已最小化状态必须拦截
        assert!(should_suppress_minimized_wm_move(true, 272, 70));
        assert!(should_suppress_minimized_wm_move(false, -32000, -32000));
        // 左侧副屏正常坐标 (-1200, 120) 与主屏正常坐标 (272, 70) 必须放行
        assert!(!should_suppress_minimized_wm_move(false, -1200, 120));
        assert!(!should_suppress_minimized_wm_move(false, 272, 70));

        // 缩放比例去重：首次应用、跨屏变化触发更新；同屏与非法值跳过
        assert!(should_update_rasterization_scale(None, 1.0));
        assert!(!should_update_rasterization_scale(Some(1.0), 1.0));
        assert!(!should_update_rasterization_scale(Some(1.0), 1.0004));
        assert!(should_update_rasterization_scale(Some(1.0), 1.5));
        assert!(!should_update_rasterization_scale(Some(1.0), 0.0));
        assert!(!should_update_rasterization_scale(Some(1.0), f64::NAN));
    }
}
