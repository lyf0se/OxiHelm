//! 应用外壳、桌面设置与窗口外观相关 IPC 命令。

use oxihelm_types::AppOverview;
use tauri::{AppHandle, State};

use crate::desktop_settings::apply_autostart;
use crate::desktop_settings::is_autostart_enabled;
use crate::desktop_settings::save_desktop_settings_file;
use crate::desktop_settings::DesktopSettings;
use crate::state::AppState;
use crate::updater::open_external_url_safe;
use crate::window::show_main_window;

#[tauri::command]
pub(crate) fn get_desktop_settings(state: State<'_, AppState>) -> Result<DesktopSettings, String> {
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
pub(crate) fn save_desktop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DesktopSettings,
) -> Result<DesktopSettings, String> {
    let input = input.validated()?;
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
    oxihelm_core::statement_timeout::try_set_policy(input.statement_timeout_policy())
        .map_err(|e| e.to_string())?;
    let mut guard = state
        .desktop_settings
        .lock()
        .map_err(|_| "桌面设置状态锁异常".to_string())?;
    *guard = input.clone();
    Ok(input)
}

#[tauri::command]
pub(crate) fn open_external_url(url: String) -> Result<(), String> {
    open_external_url_safe(&url)
}

#[tauri::command]
pub(crate) fn get_app_overview(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.core.overview().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn set_window_theme(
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
pub(crate) fn show_app_window(app: AppHandle) -> Result<(), String> {
    show_main_window(&app);
    Ok(())
}
