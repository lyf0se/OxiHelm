//! 语言运行时全局 PATH 版本激活与实时环境探测（纯 Rust，Windows 零闪窗）。
//!
//! - Windows：原子更新 `HKCU\Environment` 的 `Path`（及 Java 的 `JAVA_HOME` / Go 的 `GOROOT`），
//!   并通过 `SendMessageTimeoutW` 异步广播 `WM_SETTINGCHANGE`，让新开终端立即生效；
//! - Unix：向 `~/.oxihelm_env.sh` 写入幂等围栏块（`# >>> OxiHelm runtime <id> >>>`）。

use std::path::Path;

use oxihelm_types::{OxiError, OxiResult};

/// 判断指定软件 ID 是否属于可全局切换 PATH 的语言运行时工具链。
pub fn supports_path_activation(software_id: &str) -> bool {
    matches!(
        software_id,
        "nodejs"
            | "java"
            | "go"
            | "python"
            | "php"
            | "bun"
            | "deno"
            | "rust"
            | "zig"
            | "ruby"
            | "perl"
            | "gradle"
            | "dotnet"
            | "flutter"
    )
}

/// 规范化路径用于对比去重（统一分隔符并去除尾部分隔符）。
fn normalize_path_key(raw: &str, case_insensitive: bool) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let replaced = trimmed.replace('\\', "/");
    let stripped = replaced.trim_end_matches('/');
    if case_insensitive {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

/// 计算切换语言版本后的新 PATH 字符串：
/// 移除同一运行时由 OxiHelm 托管的旧版本目录与重复项，并将新 `bin_dir` 置顶。
pub fn compute_updated_path(
    current_path: &str,
    managed_software_root: &str,
    new_bin_dir: &str,
    sep: char,
    case_insensitive: bool,
) -> String {
    let root_key = normalize_path_key(managed_software_root, case_insensitive);
    let root_prefix = if root_key.is_empty() {
        String::new()
    } else {
        format!("{root_key}/")
    };
    let new_key = normalize_path_key(new_bin_dir, case_insensitive);

    let mut entries: Vec<String> = Vec::new();
    let trimmed_new = new_bin_dir.trim();
    if !trimmed_new.is_empty() {
        entries.push(trimmed_new.to_string());
    }

    for part in current_path.split(sep) {
        let item = part.trim();
        if item.is_empty() {
            continue;
        }
        let key = normalize_path_key(item, case_insensitive);
        if key.is_empty() || key == new_key {
            continue;
        }
        if !root_key.is_empty() && (key == root_key || key.starts_with(&root_prefix)) {
            continue;
        }
        if !entries
            .iter()
            .any(|existing| normalize_path_key(existing, case_insensitive) == key)
        {
            entries.push(item.to_string());
        }
    }

    entries.join(&sep.to_string())
}

/// 生成或幂等更新 `~/.oxihelm_env.sh` 中的受管运行时围栏块。
pub fn render_unix_env_block(
    existing: &str,
    software_id: &str,
    bin_dir: &str,
    extra_exports: &[(&str, &str)],
) -> String {
    let begin_marker = format!("# >>> OxiHelm runtime {software_id} >>>");
    let end_marker = format!("# <<< OxiHelm runtime {software_id} <<<");

    let mut block = String::new();
    block.push_str(&begin_marker);
    block.push('\n');
    for (k, v) in extra_exports {
        block.push_str(&format!("export {k}=\"{}\"\n", v.replace('"', "\\\"")));
    }
    block.push_str(&format!(
        "export PATH=\"{}:$PATH\"\n",
        bin_dir.replace('"', "\\\"")
    ));
    block.push_str(&end_marker);

    if let (Some(start), Some(end)) = (existing.find(&begin_marker), existing.find(&end_marker)) {
        if end >= start {
            let after_end = end + end_marker.len();
            let mut out = String::with_capacity(existing.len() + block.len());
            out.push_str(&existing[..start]);
            out.push_str(&block);
            out.push_str(&existing[after_end..]);
            return out;
        }
    }

    let mut out = existing.trim_end().to_string();
    if !out.is_empty() {
        out.push_str("\n\n");
    }
    out.push_str(&block);
    out.push('\n');
    out
}

/// 读取操作系统最新生效的 PATH（Windows 直接读取注册表 User+Machine，无需重启应用即可感知切版）。
pub fn read_live_system_path() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let script = concat!(
            "$u = [Environment]::GetEnvironmentVariable('Path', 'User');",
            "$m = [Environment]::GetEnvironmentVariable('Path', 'Machine');",
            "$parts = @($u, $m) | Where-Object { $_ -and $_.Trim().Length -gt 0 };",
            "[Console]::Out.Write(($parts -join ';'))"
        );
        let output = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .output()
            .ok()?;
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !text.is_empty() {
                return Some(text);
            }
        }
        std::env::var("PATH").ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("PATH").ok()
    }
}

/// 将指定语言运行时版本的可执行目录设为当前用户默认 PATH，并返回友好提示文本。
pub fn activate_runtime_path(
    software_id: &str,
    managed_software_root: &Path,
    bin_dir: &Path,
    home_root: Option<&Path>,
) -> OxiResult<String> {
    if !supports_path_activation(software_id) {
        return Err(OxiError::Validation(format!(
            "软件 `{software_id}` 不属于可切换全局 PATH 的语言运行时"
        )));
    }
    if !bin_dir.is_dir() {
        return Err(OxiError::NotFound(format!(
            "未找到有效可执行目录：{}",
            bin_dir.display()
        )));
    }

    let bin_str = bin_dir.to_string_lossy().to_string();
    let root_str = managed_software_root.to_string_lossy().to_string();
    let extra_env_key = match software_id {
        "java" => Some("JAVA_HOME"),
        "go" => Some("GOROOT"),
        _ => None,
    };
    let extra_env_val = extra_env_key
        .and(home_root)
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().to_string());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let read_out = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::Out.Write([Environment]::GetEnvironmentVariable('Path', 'User'))",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x0800_0000)
            .output()
            .map_err(|e| OxiError::Execution(format!("读取用户环境变量 PATH 失败: {e}")))?;
        let current_user_path = String::from_utf8_lossy(&read_out.stdout).to_string();
        let updated_path = compute_updated_path(&current_user_path, &root_str, &bin_str, ';', true);

        let ps_apply = r#"
$ErrorActionPreference = 'Stop'
[Environment]::SetEnvironmentVariable('Path', $env:OXI_NEW_PATH, 'User')
if ($env:OXI_EXTRA_KEY -and $env:OXI_EXTRA_VAL) {
  [Environment]::SetEnvironmentVariable($env:OXI_EXTRA_KEY, $env:OXI_EXTRA_VAL, 'User')
}
try {
  Add-Type -Namespace OxiWin32 -Name NativeMethods -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError=true, CharSet=System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(
  System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);
'@ -ErrorAction SilentlyContinue
  $res = [System.UIntPtr]::Zero
  [OxiWin32.NativeMethods]::SendMessageTimeout([System.IntPtr]0xffff, 0x001A, [System.UIntPtr]::Zero, 'Environment', 0x0002, 2000, [ref]$res) | Out-Null
} catch {}
"#;
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", ps_apply])
            .env("OXI_NEW_PATH", &updated_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x0800_0000);
        if let (Some(k), Some(v)) = (extra_env_key, extra_env_val.as_deref()) {
            cmd.env("OXI_EXTRA_KEY", k).env("OXI_EXTRA_VAL", v);
        }
        let apply_out = cmd
            .output()
            .map_err(|e| OxiError::Execution(format!("写入用户环境变量 PATH 失败: {e}")))?;
        if !apply_out.status.success() {
            let err_msg = String::from_utf8_lossy(&apply_out.stderr)
                .trim()
                .to_string();
            return Err(OxiError::Execution(format!(
                "写入用户环境变量 PATH 失败: {err_msg}"
            )));
        }

        let extra_note = match (extra_env_key, extra_env_val.as_deref()) {
            (Some(k), Some(v)) => format!("，并已同步设置 {k}={v}"),
            _ => String::new(),
        };
        Ok(format!(
            "已将 {bin_str} 设为默认 PATH{extra_note}（新打开终端即刻生效）"
        ))
    }

    #[cfg(not(target_os = "windows"))]
    {
        use std::fs;
        use std::path::PathBuf;

        let _ = root_str;
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| OxiError::Execution("未检测到 HOME 环境变量".to_string()))?;
        let env_file = home.join(".oxihelm_env.sh");
        let existing = fs::read_to_string(&env_file).unwrap_or_default();
        let mut extras: Vec<(&str, &str)> = Vec::new();
        if let (Some(k), Some(v)) = (extra_env_key, extra_env_val.as_deref()) {
            extras.push((k, v));
        }
        let updated = render_unix_env_block(&existing, software_id, &bin_str, &extras);
        fs::write(&env_file, updated)
            .map_err(|e| OxiError::Execution(format!("写入 {} 失败: {e}", env_file.display())))?;
        Ok(format!(
            "已写入 {}，执行 `source ~/.oxihelm_env.sh` 即可在当前终端生效",
            env_file.display()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_updated_path_replaces_old_managed_version_and_deduplicates() {
        let current = r"C:\Windows\System32;D:\Apps\soft\nodejs\20.19.0;D:\Tools\bin;D:\Apps\soft\nodejs\22.14.0\";
        let next = compute_updated_path(
            current,
            r"D:\Apps\soft\nodejs",
            r"D:\Apps\soft\nodejs\22.14.0",
            ';',
            true,
        );
        assert_eq!(
            next,
            r"D:\Apps\soft\nodejs\22.14.0;C:\Windows\System32;D:\Tools\bin"
        );
    }

    #[test]
    fn test_render_unix_env_block_is_idempotent_and_preserves_siblings() {
        let initial =
            render_unix_env_block("# user header\n", "nodejs", "/opt/oxi/nodejs/22/bin", &[]);
        let with_java = render_unix_env_block(
            &initial,
            "java",
            "/opt/oxi/java/21/bin",
            &[("JAVA_HOME", "/opt/oxi/java/21")],
        );
        let updated_node =
            render_unix_env_block(&with_java, "nodejs", "/opt/oxi/nodejs/24/bin", &[]);
        assert!(updated_node.contains("/opt/oxi/nodejs/24/bin"));
        assert!(!updated_node.contains("/opt/oxi/nodejs/22/bin"));
        assert!(updated_node.contains("export JAVA_HOME=\"/opt/oxi/java/21\""));
        assert!(updated_node.contains("# user header"));
    }
}
