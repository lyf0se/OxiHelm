//! 系统原生文件/目录选择对话框 IPC 命令（Windows 使用 COM IFileDialog）。

#[tauri::command]
pub(crate) async fn pick_open_file(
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
pub(crate) async fn pick_save_file(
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

#[cfg(target_os = "windows")]
fn pick_directory_win32(
    parent_hwnd: Option<isize>,
    title: &str,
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
    unsafe { dialog.SetTitle(&HSTRING::from(title)) }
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

/// 在后台阻塞线程中唤起系统原生目录选择框（Windows STA `IFileOpenDialog` + `FOS_PICKFOLDERS`，可选中空目录）。
async fn pick_directory_async(
    window: tauri::WebviewWindow,
    title: String,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let parent_hwnd: Option<isize> = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || {
            let handle = std::thread::spawn(move || {
                pick_directory_win32(parent_hwnd, &title, initial_dir.as_deref())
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
        let _ = (window, title, initial_dir);
        Ok(None)
    }
}

/// 唤起操作系统原生置顶目录选择对话框（软件安装目录，标题固定）。
#[tauri::command]
pub(crate) async fn runtime_pick_directory(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    pick_directory_async(window, "选择软件安装目录".to_string(), initial_dir).await
}

/// 通用原生目录选择对话框（可自定义标题与初始目录；Windows 使用 `FOS_PICKFOLDERS` 支持选中空目录）。
#[tauri::command]
pub(crate) async fn pick_directory(
    window: tauri::WebviewWindow,
    title: Option<String>,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = title.unwrap_or_else(|| "选择目录".to_string());
    pick_directory_async(window, dialog_title, initial_dir).await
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
