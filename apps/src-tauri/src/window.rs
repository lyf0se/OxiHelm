//! 主窗口唤醒与 Windows 多屏异 DPI 缩放护栏。

use tauri::{AppHandle, Manager};

/// 唤醒并置顶聚焦主窗口。
pub(crate) fn show_main_window(app: &AppHandle) {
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

/// 判断 `WM_MOVE` 是否属于 Windows 最小化停泊（-32000, -32000）导致的无效位移。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn should_suppress_minimized_wm_move(is_iconic: bool, x: i32, y: i32) -> bool {
    is_iconic || x <= -16000 || y <= -16000
}

/// 判断是否需要下发新的 WebView2 栅格化缩放比例，忽略非法值与微小浮点抖动。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn should_update_rasterization_scale(prev: Option<f64>, next: f64) -> bool {
    if !next.is_finite() || next <= 0.0 {
        return false;
    }
    match prev {
        Some(old) => (old - next).abs() > 0.001,
        None => true,
    }
}

#[cfg(target_os = "windows")]
pub(crate) mod win_webview_dpi {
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
