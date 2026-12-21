//! 本机微信多开检测、选择与安全启停（仅 Windows 桌面端支持真实进程操作）。

#[cfg(target_os = "windows")]
use std::path::Path;
#[cfg(target_os = "windows")]
use std::time::Duration;

use oxihelm_types::{OxiError, OxiResult, WechatActionResult, WechatStatusInfo};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 校验传入路径是否为合法的微信主程序路径（仅允许 `Weixin.exe` 或 `WeChat.exe`）。
pub fn is_valid_wechat_exe_path(raw: &str) -> bool {
    if raw.chars().any(|c| c.is_control()) {
        return false;
    }
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return false;
    }
    let file_name = trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(file_name.as_str(), "weixin.exe" | "wechat.exe")
}

/// 检测本机微信安装路径及当前正在运行的实例数量。
pub fn detect_wechat_status() -> WechatStatusInfo {
    #[cfg(target_os = "windows")]
    {
        let (running_count, running_paths) = query_running_wechat_processes();
        let installed_path = running_paths
            .iter()
            .find(|p| is_valid_wechat_exe_path(p) && Path::new(p).is_file())
            .cloned()
            .or_else(find_wechat_path_from_registry)
            .or_else(find_wechat_path_from_common_dirs);

        let detected_hint = if let Some(ref p) = installed_path {
            if running_paths.iter().any(|rp| rp.eq_ignore_ascii_case(p)) {
                "已从当前运行中的微信进程识别到路径".to_string()
            } else {
                "已识别到本机微信安装路径".to_string()
            }
        } else {
            "未检测到微信安装路径，请点击「选择文件」手动定位 Weixin.exe 或 WeChat.exe".to_string()
        };

        WechatStatusInfo {
            installed_path,
            running_count,
            running_paths,
            detected_hint,
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        WechatStatusInfo {
            installed_path: None,
            running_count: 0,
            running_paths: Vec::new(),
            detected_hint: "微信多开仅支持 Windows 桌面环境".to_string(),
        }
    }
}

/// 弹出 Windows 原生文件选择框定位微信主程序。
pub fn pick_wechat_exe_dialog() -> OxiResult<Option<String>> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        let script = concat!(
            "Add-Type -AssemblyName System.Windows.Forms; ",
            "$dlg = New-Object System.Windows.Forms.OpenFileDialog; ",
            "$dlg.Title = '选择微信主程序'; ",
            "$dlg.Filter = '微信程序 (Weixin.exe;WeChat.exe)|Weixin.exe;WeChat.exe|可执行文件 (*.exe)|*.exe'; ",
            "$dlg.CheckFileExists = $true; ",
            "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }"
        );

        let output = Command::new("powershell.exe")
            .args(["-STA", "-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| OxiError::Execution(format!("打开文件选择框失败: {e}")))?;

        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        if !is_valid_wechat_exe_path(&selected) {
            return Err(OxiError::Validation(
                "仅允许选择 Weixin.exe 或 WeChat.exe".to_string(),
            ));
        }
        Ok(Some(selected))
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(OxiError::Validation(
            "微信多开仅支持 Windows 桌面环境".to_string(),
        ))
    }
}

/// 一键关闭本机全部正在运行的微信进程。
pub fn close_all_wechat() -> OxiResult<WechatActionResult> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        let (before_count, _) = query_running_wechat_processes();
        for image in ["Weixin.exe", "WeChat.exe"] {
            let _ = Command::new("taskkill")
                .args(["/F", "/IM", image, "/T"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
        std::thread::sleep(Duration::from_millis(250));
        let (after_count, _) = query_running_wechat_processes();
        let closed_count = before_count.saturating_sub(after_count);
        let message = if before_count == 0 {
            "当前没有正在运行的微信实例".to_string()
        } else if after_count == 0 {
            format!("已关闭全部 {closed_count} 个微信实例")
        } else {
            format!("已尝试关闭 {closed_count} 个实例，仍有 {after_count} 个在运行（可能权限更高）")
        };

        Ok(WechatActionResult {
            launched_count: 0,
            closed_count,
            message,
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(OxiError::Validation(
            "微信多开仅支持 Windows 桌面环境".to_string(),
        ))
    }
}

/// 一键多开指定数量（1~10）的微信客户端实例。
pub fn launch_wechat_instances(
    exe_path: &str,
    count: u32,
    close_existing_first: bool,
) -> OxiResult<WechatActionResult> {
    if !(1..=10).contains(&count) {
        return Err(OxiError::Validation(
            "多开数量须在 1 至 10 之间".to_string(),
        ));
    }
    let cleaned = exe_path.trim().trim_matches('"');
    if !is_valid_wechat_exe_path(cleaned) {
        return Err(OxiError::Validation(
            "微信程序路径无效，仅允许 Weixin.exe 或 WeChat.exe".to_string(),
        ));
    }

    #[cfg(target_os = "windows")]
    {
        use std::process::Command;

        let path = Path::new(cleaned);
        if !path.is_file() {
            return Err(OxiError::Validation(format!(
                "找不到微信可执行文件：{cleaned}"
            )));
        }

        let mut closed_count = 0;
        if close_existing_first {
            closed_count = close_all_wechat()?.closed_count;
            std::thread::sleep(Duration::from_millis(600));
        }

        let parent = path.parent();
        let mut launched_count = 0;
        // 连续快速拉起多个进程，利用窗口互斥锁初始化前的时间窗口实现免改包多开
        for _ in 0..count {
            let mut cmd = Command::new(path);
            if let Some(dir) = parent {
                cmd.current_dir(dir);
            }
            cmd.spawn()
                .map_err(|e| OxiError::Execution(format!("启动微信实例失败: {e}")))?;
            launched_count += 1;
        }

        let message = if close_existing_first {
            format!("已先关闭 {closed_count} 个旧实例，并成功拉起 {launched_count} 个微信")
        } else {
            format!("已成功拉起 {launched_count} 个微信实例")
        };

        Ok(WechatActionResult {
            launched_count,
            closed_count,
            message,
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (cleaned, close_existing_first);
        Err(OxiError::Validation(
            "微信多开仅支持 Windows 桌面环境".to_string(),
        ))
    }
}

#[cfg(target_os = "windows")]
fn query_running_wechat_processes() -> (u32, Vec<String>) {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let script = concat!(
        "$procs = @(Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue); ",
        "Write-Output $procs.Count; ",
        "$procs | ForEach-Object { if ($_.Path) { Write-Output $_.Path } }"
    );
    let output = match Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(o) => o,
        Err(_) => return (0, Vec::new()),
    };

    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let count = lines
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);

    let mut paths = Vec::new();
    for line in lines {
        if is_valid_wechat_exe_path(line)
            && !paths.iter().any(|p: &String| p.eq_ignore_ascii_case(line))
        {
            paths.push(line.to_string());
        }
    }
    (count, paths)
}

#[cfg(target_os = "windows")]
fn find_wechat_path_from_registry() -> Option<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let candidates = [
        ("HKCU\\Software\\Tencent\\Weixin", "Weixin.exe"),
        ("HKCU\\Software\\Tencent\\WeChat", "WeChat.exe"),
        ("HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\Weixin", "Weixin.exe"),
        ("HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\WeChat", "WeChat.exe"),
    ];

    for (key, exe_name) in candidates {
        let output = Command::new("reg")
            .args(["query", key, "/v", "InstallPath"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !output.status.success() {
            continue;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if line.contains("InstallPath") {
                if let Some(idx) = line.find("REG_SZ") {
                    let dir = line[idx + 6..].trim().trim_matches('"');
                    let candidate = Path::new(dir).join(exe_name);
                    if candidate.is_file() {
                        return Some(candidate.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn find_wechat_path_from_common_dirs() -> Option<String> {
    let drives = ["C:", "D:", "E:", "F:"];
    let suffixes = [
        r"\Program Files\Tencent\Weixin\Weixin.exe",
        r"\Program Files (x86)\Tencent\Weixin\Weixin.exe",
        r"\Apps\Weixin\Weixin.exe",
        r"\Tencent\Weixin\Weixin.exe",
        r"\Program Files\Tencent\WeChat\WeChat.exe",
        r"\Program Files (x86)\Tencent\WeChat\WeChat.exe",
        r"\Apps\WeChat\WeChat.exe",
        r"\Tencent\WeChat\WeChat.exe",
    ];
    for drive in drives {
        for suffix in suffixes {
            let full = format!("{drive}{suffix}");
            if Path::new(&full).is_file() {
                return Some(full);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_valid_wechat_exe_path() {
        assert!(is_valid_wechat_exe_path(r"D:\Apps\Weixin\Weixin.exe"));
        assert!(is_valid_wechat_exe_path(
            r"C:\Program Files\Tencent\WeChat\WeChat.exe"
        ));
        assert!(is_valid_wechat_exe_path(r#""d:/apps/weixin.exe""#));
        assert!(!is_valid_wechat_exe_path(""));
        assert!(!is_valid_wechat_exe_path(r"C:\Windows\System32\cmd.exe"));
        assert!(!is_valid_wechat_exe_path(r"D:\Apps\Weixin.exe\r\n"));
        assert!(!is_valid_wechat_exe_path("D:\\Apps\\Weixin.exe\n"));
    }
}
