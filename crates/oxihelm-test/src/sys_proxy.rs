//! Windows 系统代理可选接管（含崩溃安全备份与还原）及当前用户根 CA 一键信任。
//!
//! 安全边界：
//! - 仅在用户显式勾选「接管系统代理」或点击「一键信任根 CA」时调用；
//! - 接管前先原子备份原 `HKCU\...\Internet Settings` 代理配置到 `<ca_dir>/mitm_proxy_backup.json`；
//! - 代理停止、`Drop`、`shutdown_all()` 以及下次启动初始化时都会自动检查并还原备份，杜绝异常退出断网；
//! - CA 信任严格写入当前用户 `CurrentUser\Root` 存储（无需管理员提权），Windows 子进程均附带 `CREATE_NO_WINDOW`。

use std::fs;
use std::path::{Path, PathBuf};

use oxihelm_types::{OxiError, OxiResult};
use serde::{Deserialize, Serialize};

/// 系统代理接管前持久化的原始配置快照（用于正常停止或崩溃重启后精确还原）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyBackup {
    /// 原 `ProxyEnable` 值（0 或 1）。
    pub proxy_enable: u32,
    /// 原 `ProxyServer` 字符串。
    pub proxy_server: String,
    /// 原 `ProxyOverride` 绕过列表字符串。
    pub proxy_override: String,
    /// 本次接管监听的本地端口。
    pub taken_over_port: u16,
}

/// 返回系统代理备份文件路径。
pub fn backup_file_path(ca_dir: &Path) -> PathBuf {
    ca_dir.join("mitm_proxy_backup.json")
}

/// 在用户显式授权下开启系统代理并备份原始设置（支持崩溃后自愈还原）。
pub fn enable_system_proxy(ca_dir: &Path, port: u16) -> OxiResult<()> {
    #[cfg(target_os = "windows")]
    {
        fs::create_dir_all(ca_dir)
            .map_err(|e| OxiError::Execution(format!("创建 MITM 配置目录失败: {e}")))?;

        let backup_path = backup_file_path(ca_dir);
        if !backup_path.exists() {
            let current = read_windows_inet_proxy()?;
            let snapshot = SystemProxyBackup {
                proxy_enable: current.0,
                proxy_server: current.1,
                proxy_override: current.2,
                taken_over_port: port,
            };
            let json = serde_json::to_string_pretty(&snapshot)
                .map_err(|e| OxiError::Storage(format!("序列化系统代理备份失败: {e}")))?;
            fs::write(&backup_path, json)
                .map_err(|e| OxiError::Storage(format!("写入系统代理备份文件失败: {e}")))?;
        }

        let proxy_server = format!("127.0.0.1:{port}");
        let proxy_override = "localhost;127.*;10.*;172.16.*;192.168.*;<local>";
        if let Err(err) = apply_windows_inet_proxy(1, &proxy_server, proxy_override) {
            let _ = restore_system_proxy_if_needed(ca_dir);
            return Err(err);
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (ca_dir, port);
        Err(OxiError::Validation(
            "当前操作系统暂不支持自动接管系统代理，请使用上方代理变量命令或系统网络偏好手动接入"
                .to_string(),
        ))
    }
}

/// 若存在未还原的系统代理备份文件（正常停止或上次进程异常退出残留），立即精确还原并删除备份。
pub fn restore_system_proxy_if_needed(ca_dir: &Path) -> OxiResult<bool> {
    let backup_path = backup_file_path(ca_dir);
    if !backup_path.is_file() {
        return Ok(false);
    }

    let raw = fs::read_to_string(&backup_path)
        .map_err(|e| OxiError::Storage(format!("读取系统代理备份文件失败: {e}")))?;
    let snapshot: SystemProxyBackup = serde_json::from_str(&raw)
        .map_err(|e| OxiError::Storage(format!("解析系统代理备份文件失败: {e}")))?;

    #[cfg(target_os = "windows")]
    {
        apply_windows_inet_proxy(
            snapshot.proxy_enable,
            &snapshot.proxy_server,
            &snapshot.proxy_override,
        )?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = snapshot;
    }

    let _ = fs::remove_file(&backup_path);
    Ok(true)
}

/// 将 OxiHelm 本地根 CA 一键安装到当前用户受信任根证书存储（无需管理员提权）。
pub fn install_ca_to_current_user_trust(ca_cert_path: &Path) -> OxiResult<String> {
    if !ca_cert_path.is_file() {
        return Err(OxiError::NotFound(format!(
            "未找到根 CA 证书文件：{}",
            ca_cert_path.display()
        )));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let output = Command::new("certutil")
            .args([
                "-user",
                "-addstore",
                "Root",
                &ca_cert_path.to_string_lossy(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x0800_0000)
            .output()
            .map_err(|e| OxiError::Execution(format!("调用 certutil 安装根证书失败: {e}")))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = if !stderr.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            return Err(OxiError::Execution(format!(
                "导入当前用户受信任根证书失败（可能被取消或拦截）: {detail}"
            )));
        }

        Ok(
            "已将 OxiHelm 私有根 CA 导入当前用户受信任根证书存储，重启浏览器后即可解密 HTTPS 抓包"
                .to_string(),
        )
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        let home = std::env::var("HOME").unwrap_or_default();
        let keychain = format!("{home}/Library/Keychains/login.keychain-db");
        let output = Command::new("security")
            .args([
                "add-trusted-cert",
                "-r",
                "trustRoot",
                "-k",
                &keychain,
                &ca_cert_path.to_string_lossy(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| OxiError::Execution(format!("调用 security 安装根证书失败: {e}")))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(OxiError::Execution(format!(
                "导入登录钥匙串根证书失败: {}",
                err.trim()
            )));
        }
        Ok("已将 OxiHelm 私有根 CA 导入 macOS 登录钥匙串".to_string())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Ok(format!(
            "Linux 请使用命令行或浏览器证书管理导入根证书：{}",
            ca_cert_path.display()
        ))
    }
}

#[cfg(target_os = "windows")]
fn read_windows_inet_proxy() -> OxiResult<(u32, String, String)> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let ps = r#"
$p = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$item = Get-ItemProperty -Path $p -ErrorAction SilentlyContinue
$en = if ($null -ne $item.ProxyEnable) { [int]$item.ProxyEnable } else { 0 }
$srv = if ($null -ne $item.ProxyServer) { [string]$item.ProxyServer } else { '' }
$ovr = if ($null -ne $item.ProxyOverride) { [string]$item.ProxyOverride } else { '' }
[Console]::Out.Write((@{ enable=$en; server=$srv; override=$ovr } | ConvertTo-Json -Compress))
"#;
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", ps])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| OxiError::Execution(format!("读取 Windows 系统代理设置失败: {e}")))?;
    if !output.status.success() {
        return Ok((0, String::new(), String::new()));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let val = serde_json::from_str::<serde_json::Value>(text.trim()).unwrap_or_default();
    let enable = val.get("enable").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let server = val
        .get("server")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let override_str = val
        .get("override")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok((enable, server, override_str))
}

#[cfg(target_os = "windows")]
fn apply_windows_inet_proxy(enable: u32, server: &str, override_str: &str) -> OxiResult<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let ps = r#"
$ErrorActionPreference = 'Stop'
$p = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
Set-ItemProperty -Path $p -Name ProxyEnable -Value ([int]$env:OXI_PROXY_ENABLE)
if ([string]::IsNullOrEmpty($env:OXI_PROXY_SERVER)) {
  Remove-ItemProperty -Path $p -Name ProxyServer -ErrorAction SilentlyContinue
} else {
  Set-ItemProperty -Path $p -Name ProxyServer -Value $env:OXI_PROXY_SERVER
}
if ([string]::IsNullOrEmpty($env:OXI_PROXY_OVERRIDE)) {
  Remove-ItemProperty -Path $p -Name ProxyOverride -ErrorAction SilentlyContinue
} else {
  Set-ItemProperty -Path $p -Name ProxyOverride -Value $env:OXI_PROXY_OVERRIDE
}
try {
  Add-Type -Namespace OxiInet -Name WinInet -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError=true)]
public static extern bool InternetSetOption(System.IntPtr hInternet, int dwOption, System.IntPtr lpBuffer, int dwBufferLength);
'@ -ErrorAction SilentlyContinue
  [OxiInet.WinInet]::InternetSetOption([System.IntPtr]::Zero, 39, [System.IntPtr]::Zero, 0) | Out-Null
  [OxiInet.WinInet]::InternetSetOption([System.IntPtr]::Zero, 37, [System.IntPtr]::Zero, 0) | Out-Null
} catch {}
"#;
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", ps])
        .env("OXI_PROXY_ENABLE", enable.to_string())
        .env("OXI_PROXY_SERVER", server)
        .env("OXI_PROXY_OVERRIDE", override_str)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| OxiError::Execution(format!("写入 Windows 系统代理设置失败: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(OxiError::Execution(format!(
            "更新 Windows 系统代理失败: {}",
            stderr.trim()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_system_proxy_backup_roundtrip_and_noop_restore() {
        let tmp =
            std::env::temp_dir().join(format!("oxihelm-sysproxy-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        assert!(!restore_system_proxy_if_needed(&tmp).unwrap());

        let snap = SystemProxyBackup {
            proxy_enable: 0,
            proxy_server: String::new(),
            proxy_override: "<local>".to_string(),
            taken_over_port: 9090,
        };
        let raw = serde_json::to_string(&snap).unwrap();
        let parsed: SystemProxyBackup = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed, snap);

        let _ = fs::remove_dir_all(&tmp);
    }
}
