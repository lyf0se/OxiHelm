//! 桌面端自更新检查、下载、取消与安装 IPC 命令。

#[cfg(target_os = "windows")]
use std::sync::atomic::Ordering;

use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;
use crate::state::UpdateCancelGuard;
use crate::updater;
use crate::updater::{
    check_update, download_update_installer, launch_update_installer, AppUpdateCheckResult,
    AppUpdateDownloadResult,
};

#[tauri::command]
pub(crate) async fn check_app_update(
    state: State<'_, AppState>,
) -> Result<AppUpdateCheckResult, String> {
    let custom_source = state
        .desktop_settings
        .lock()
        .ok()
        .and_then(|s| s.update_source_url.clone());
    check_update(env!("CARGO_PKG_VERSION"), custom_source.as_deref()).await
}

#[tauri::command]
pub(crate) async fn download_app_update(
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
pub(crate) fn cancel_app_update_download(state: State<'_, AppState>) -> Result<bool, String> {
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
pub(crate) async fn install_app_update(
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
