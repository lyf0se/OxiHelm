//! 本地离线工具箱（端口、TOTP、哈希、网络诊断、微信等）IPC 命令。

use oxihelm_types::{
    HashDigestResult, HttpSpeedTestResult, JwtDecodeResult, KillProcessInput, KillProcessResult,
    NetworkDiagnoseResult, NetworkEgressInfo, ParsedOtpAuthUri, PasswordGenOptions,
    PortProcessInfo, SaveTotpInput, TcpProbeResult, TotpAccountView, TotpCodeSnapshot,
    TotpEphemeralResult, UrlTimingResult, WechatActionResult, WechatLaunchInput, WechatStatusInfo,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) fn toolbox_list_ports(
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
pub(crate) fn toolbox_kill_process(
    state: State<'_, AppState>,
    input: KillProcessInput,
) -> Result<KillProcessResult, String> {
    state
        .core
        .toolbox_kill_process(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_list_totp_codes(
    state: State<'_, AppState>,
) -> Result<Vec<TotpCodeSnapshot>, String> {
    state
        .core
        .toolbox_list_totp_codes()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_save_totp(
    state: State<'_, AppState>,
    input: SaveTotpInput,
) -> Result<TotpAccountView, String> {
    state
        .core
        .toolbox_save_totp(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_delete_totp(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .toolbox_delete_totp(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_parse_otpauth_uri(
    state: State<'_, AppState>,
    uri: String,
) -> Result<ParsedOtpAuthUri, String> {
    state
        .core
        .toolbox_parse_otpauth_uri(&uri)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_decode_jwt(
    state: State<'_, AppState>,
    token: String,
) -> Result<JwtDecodeResult, String> {
    state
        .core
        .toolbox_decode_jwt(&token)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_compute_hashes(state: State<'_, AppState>, text: String) -> HashDigestResult {
    state.core.toolbox_compute_hashes(&text)
}

#[tauri::command]
pub(crate) fn toolbox_generate_passwords(
    state: State<'_, AppState>,
    opts: PasswordGenOptions,
) -> Result<Vec<String>, String> {
    state
        .core
        .toolbox_generate_passwords(opts)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_generate_uuids(state: State<'_, AppState>, count: usize) -> Vec<String> {
    state.core.toolbox_generate_uuids(count)
}

#[tauri::command]
pub(crate) async fn toolbox_probe_tcp(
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
pub(crate) fn toolbox_wechat_status(state: State<'_, AppState>) -> WechatStatusInfo {
    state.core.toolbox_wechat_status()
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
pub(crate) async fn toolbox_wechat_pick_exe(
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
pub(crate) fn toolbox_wechat_launch(
    state: State<'_, AppState>,
    input: WechatLaunchInput,
) -> Result<WechatActionResult, String> {
    state
        .core
        .toolbox_wechat_launch(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_wechat_close_all(
    state: State<'_, AppState>,
    confirmed: bool,
) -> Result<WechatActionResult, String> {
    state
        .core
        .toolbox_wechat_close_all(confirmed)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toolbox_compute_totp_ephemeral(
    state: State<'_, AppState>,
    raw_input: String,
) -> Result<TotpEphemeralResult, String> {
    state
        .core
        .toolbox_compute_totp_ephemeral(&raw_input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn toolbox_network_egress(
    state: State<'_, AppState>,
) -> Result<NetworkEgressInfo, String> {
    state
        .core
        .toolbox_network_egress()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn toolbox_network_diagnose(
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
pub(crate) async fn toolbox_http_speed_test(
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
pub(crate) async fn toolbox_url_timing(
    state: State<'_, AppState>,
    url: String,
) -> Result<UrlTimingResult, String> {
    state
        .core
        .toolbox_url_timing(&url)
        .await
        .map_err(|e| e.to_string())
}
