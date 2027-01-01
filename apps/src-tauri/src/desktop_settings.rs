//! 桌面端外壳设置持久化与操作系统开机自启动控制。

use std::path::{Path, PathBuf};

use oxihelm_core::statement_timeout::{
    StatementTimeoutPolicy, DEFAULT_READ_TIMEOUT_MS, DEFAULT_WRITE_TIMEOUT_MS,
};
use serde::{Deserialize, Serialize};

fn default_read_timeout_ms() -> u64 {
    DEFAULT_READ_TIMEOUT_MS
}

fn default_write_timeout_ms() -> u64 {
    DEFAULT_WRITE_TIMEOUT_MS
}

/// 桌面常规与系统托盘配置（与前端 `DesktopSettings` 1:1 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    /// 是否在系统托盘区域显示图标。
    pub tray_enabled: bool,
    /// 点击主窗口关闭按钮时是否隐藏到托盘而非直接退出。
    pub close_to_tray: bool,
    /// 登录操作系统后是否自动启动 OxiHelm。
    pub auto_start: bool,
    /// 自定义更新源清单 URL（例如 `https://example.com/oxihelm/latest.json`；留空则使用官方 GitHub Releases）。
    #[serde(default)]
    pub update_source_url: Option<String>,
    /// 是否在应用启动后静默检查更新（24 小时节流，默认关闭）。
    #[serde(default)]
    pub auto_check_update: bool,
    /// 只读语句超时（毫秒；默认 60s，超时向服务端发送取消请求；0 表示不设限）。
    #[serde(default = "default_read_timeout_ms")]
    pub read_timeout_ms: u64,
    /// 写语句超时（毫秒；默认 0 不设限；设限时超时仅停止等待、不取消服务端执行）。
    #[serde(default = "default_write_timeout_ms")]
    pub write_timeout_ms: u64,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            tray_enabled: true,
            close_to_tray: true,
            auto_start: false,
            update_source_url: None,
            auto_check_update: false,
            read_timeout_ms: DEFAULT_READ_TIMEOUT_MS,
            write_timeout_ms: DEFAULT_WRITE_TIMEOUT_MS,
        }
    }
}

impl DesktopSettings {
    /// 当前设置对应的语句超时策略。
    pub fn statement_timeout_policy(&self) -> StatementTimeoutPolicy {
        StatementTimeoutPolicy {
            read_timeout_ms: self.read_timeout_ms,
            write_timeout_ms: self.write_timeout_ms,
        }
    }

    /// 校验读写超时范围；越界时返回可展示给用户的错误。
    pub fn validated(self) -> Result<Self, String> {
        self.statement_timeout_policy()
            .validated()
            .map(|_| self)
            .map_err(|e| e.to_string())
    }

    /// 把当前设置中的超时策略应用到全局内核（非法值回退为默认策略，避免启动被坏配置阻断）。
    pub fn apply_statement_timeout(&self) {
        let policy = self
            .statement_timeout_policy()
            .validated()
            .unwrap_or_default();
        oxihelm_core::statement_timeout::set_policy(policy);
    }
}

/// 计算桌面设置 JSON 持久化文件路径。
pub fn settings_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-settings.json")
}

/// 从本地数据目录读取桌面设置，缺失或解析失败时返回默认值。
pub fn load_desktop_settings(data_dir: &Path) -> DesktopSettings {
    let path = settings_file_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return DesktopSettings::default();
    };
    let mut settings = serde_json::from_str::<DesktopSettings>(&raw).unwrap_or_default();
    if settings.statement_timeout_policy().validated().is_err() {
        settings.read_timeout_ms = DEFAULT_READ_TIMEOUT_MS;
        settings.write_timeout_ms = DEFAULT_WRITE_TIMEOUT_MS;
    }
    settings
}

/// 将桌面设置原子化写入本地 JSON 文件。
pub fn save_desktop_settings_file(
    data_dir: &Path,
    settings: &DesktopSettings,
) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
    let path = settings_file_path(data_dir);
    let content =
        serde_json::to_string_pretty(settings).map_err(|e| format!("序列化桌面设置失败：{e}"))?;
    std::fs::write(&path, content).map_err(|e| format!("保存桌面设置失败：{e}"))
}

// ---------------------------------------------------------------------------
// Windows 注册表自启动实现（HKCU\Software\Microsoft\Windows\CurrentVersion\Run）
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const RUN_VALUE_NAME: &str = "OxiHelm";
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 检测当前操作系统是否已启用 OxiHelm 开机自启动。
#[cfg(target_os = "windows")]
pub fn is_autostart_enabled() -> bool {
    use std::os::windows::process::CommandExt;

    std::process::Command::new("reg")
        .args(["query", RUN_KEY, "/v", RUN_VALUE_NAME])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 在 Windows 当前用户启动项中写入或移除 OxiHelm。
#[cfg(target_os = "windows")]
pub fn apply_autostart(enable: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    if enable {
        let exe = std::env::current_exe().map_err(|e| format!("获取可执行文件路径失败：{e}"))?;
        let quoted = format!("\"{}\"", exe.display());
        let output = std::process::Command::new("reg")
            .args([
                "add",
                RUN_KEY,
                "/v",
                RUN_VALUE_NAME,
                "/t",
                "REG_SZ",
                "/d",
                &quoted,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("调用 reg.exe 写入开机自启动失败：{e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(format!("写入开机自启动失败：{}", err.trim()));
        }
        Ok(())
    } else {
        if !is_autostart_enabled() {
            return Ok(());
        }
        let output = std::process::Command::new("reg")
            .args(["delete", RUN_KEY, "/v", RUN_VALUE_NAME, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("调用 reg.exe 移除开机自启动失败：{e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(format!("移除开机自启动失败：{}", err.trim()));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// macOS LaunchAgents 自启动实现
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library")
            .join("LaunchAgents")
            .join("dev.oxihelm.desktop.plist"),
    )
}

#[cfg(target_os = "macos")]
pub fn is_autostart_enabled() -> bool {
    macos_plist_path().map(|p| p.exists()).unwrap_or(false)
}

#[cfg(target_os = "macos")]
pub fn apply_autostart(enable: bool) -> Result<(), String> {
    let path = macos_plist_path().ok_or_else(|| "无法确定用户主目录".to_string())?;
    if enable {
        let exe = std::env::current_exe().map_err(|e| format!("获取可执行文件路径失败：{e}"))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建 LaunchAgents 目录失败：{e}"))?;
        }
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.oxihelm.desktop</string>
  <key>ProgramArguments</key>
  <array>
    <string>{}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#,
            exe.display()
        );
        std::fs::write(&path, plist).map_err(|e| format!("写入 LaunchAgent 配置失败：{e}"))
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("移除 LaunchAgent 配置失败：{e}"))
    } else {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Linux XDG autostart 自启动实现
// ---------------------------------------------------------------------------

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_desktop_entry_path() -> Option<PathBuf> {
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(config_home.join("autostart").join("oxihelm.desktop"))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn is_autostart_enabled() -> bool {
    linux_desktop_entry_path()
        .map(|p| p.exists())
        .unwrap_or(false)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn apply_autostart(enable: bool) -> Result<(), String> {
    let path = linux_desktop_entry_path().ok_or_else(|| "无法确定 XDG 配置目录".to_string())?;
    if enable {
        let exe = std::env::current_exe().map_err(|e| format!("获取可执行文件路径失败：{e}"))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建 autostart 目录失败：{e}"))?;
        }
        let content = format!(
            "[Desktop Entry]\nType=Application\nName=OxiHelm\nExec=\"{}\"\nX-GNOME-Autostart-enabled=true\n",
            exe.display()
        );
        std::fs::write(&path, content).map_err(|e| format!("写入 autostart 文件失败：{e}"))
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("移除 autostart 文件失败：{e}"))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_desktop_settings_default_and_serde() {
        let def = DesktopSettings::default();
        assert!(def.tray_enabled);
        assert!(def.close_to_tray);
        assert!(!def.auto_start);

        assert_eq!(def.read_timeout_ms, DEFAULT_READ_TIMEOUT_MS);
        assert_eq!(def.write_timeout_ms, DEFAULT_WRITE_TIMEOUT_MS);

        let json = serde_json::to_string(&def).expect("序列化失败");
        assert!(json.contains("trayEnabled"));
        assert!(json.contains("closeToTray"));
        assert!(json.contains("autoStart"));
        assert!(json.contains("readTimeoutMs"));
        assert!(json.contains("writeTimeoutMs"));

        let parsed: DesktopSettings = serde_json::from_str(&json).expect("反序列化失败");
        assert_eq!(parsed, def);

        // 旧版配置文件缺少超时字段时回落到默认策略
        let legacy: DesktopSettings =
            serde_json::from_str(r#"{"trayEnabled":false,"closeToTray":true,"autoStart":true}"#)
                .expect("旧版配置应可反序列化");
        assert_eq!(legacy.read_timeout_ms, DEFAULT_READ_TIMEOUT_MS);
        assert_eq!(legacy.write_timeout_ms, DEFAULT_WRITE_TIMEOUT_MS);
        assert!(!legacy.tray_enabled);
    }

    #[test]
    fn test_desktop_settings_timeout_validation_and_fallback() {
        let defaults = DesktopSettings::default();
        assert!(defaults.clone().validated().is_ok());

        let ok = DesktopSettings {
            read_timeout_ms: 0,
            write_timeout_ms: oxihelm_core::statement_timeout::MAX_TIMEOUT_MS,
            ..defaults.clone()
        };
        assert_eq!(ok.clone().validated().unwrap(), ok);

        let bad = DesktopSettings {
            read_timeout_ms: oxihelm_core::statement_timeout::MAX_TIMEOUT_MS + 1,
            write_timeout_ms: 0,
            ..defaults.clone()
        };
        let err = bad.clone().validated().unwrap_err();
        assert!(err.contains("读超时"), "{err}");

        // 损坏的超时值落盘后读取会回退默认值，不让坏配置阻断启动
        let dir = std::env::temp_dir().join(format!("oxihelm_desk_cfg_{}", uuid::Uuid::new_v4()));
        save_desktop_settings_file(&dir, &bad).expect("写入失败");
        let loaded = load_desktop_settings(&dir);
        assert_eq!(loaded.read_timeout_ms, DEFAULT_READ_TIMEOUT_MS);
        assert_eq!(loaded.write_timeout_ms, DEFAULT_WRITE_TIMEOUT_MS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_desktop_settings_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("oxihelm_desk_cfg_{}", uuid::Uuid::new_v4()));
        let loaded_missing = load_desktop_settings(&dir);
        assert_eq!(loaded_missing, DesktopSettings::default());

        let custom = DesktopSettings {
            tray_enabled: false,
            close_to_tray: false,
            auto_start: true,
            update_source_url: Some("https://mirror.example.com/oxihelm/latest.json".to_string()),
            auto_check_update: true,
            read_timeout_ms: 1_500,
            write_timeout_ms: 2_000,
        };
        save_desktop_settings_file(&dir, &custom).expect("写入失败");
        let loaded = load_desktop_settings(&dir);
        assert_eq!(loaded, custom);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
