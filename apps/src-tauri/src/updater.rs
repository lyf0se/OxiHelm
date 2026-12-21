//! 桌面端手动更新检查（GitHub Releases）与安全外部链接打开。
//!
//! 严格遵循零遥测原则：仅在用户主动点击「检查更新」时发起单次请求，
//! 不在后台自动联网上报任何信息。

use std::cmp::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// OxiHelm 官方 GitHub 仓库地址（用于外链白名单校验）。
pub const GITHUB_REPO_URL: &str = "https://github.com/lyf0se/OxiHelm";
/// GitHub Releases 页面地址。
pub const GITHUB_RELEASES_PAGE: &str = "https://github.com/lyf0se/OxiHelm/releases";
/// 获取最新正式版 Release 的 GitHub REST API 地址。
const GITHUB_LATEST_API: &str = "https://api.github.com/repos/lyf0se/OxiHelm/releases/latest";
/// 无正式版时回退查询最近发布列表（含预发布版本）。
const GITHUB_RELEASES_LIST_API: &str =
    "https://api.github.com/repos/lyf0se/OxiHelm/releases?per_page=10";

/// 返回给前端的更新检查结果（字段与前端 `AppUpdateCheckResult` 1:1 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateCheckResult {
    /// 当前客户端版本号（去除前导 `v`）。
    pub current_version: String,
    /// 检测到的最新版本号（去除前导 `v`）。
    pub latest_version: String,
    /// 是否存在比当前版本更新的发布版本。
    pub has_update: bool,
    /// Release 标题。
    pub release_name: String,
    /// Release 更新说明（Markdown 原文）。
    pub release_notes: String,
    /// Release 发布时间（ISO 8601）。
    pub published_at: Option<String>,
    /// Release 详情页或列表页跳转链接。
    pub download_url: String,
    /// 与当前操作系统匹配的直链安装包下载地址（如存在）。
    pub installer_url: Option<String>,
    /// 面向用户的中文结果摘要。
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

/// 标准化版本字符串：去除首尾空白及前导 `v`/`V`。
fn normalize_version(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
}

/// 拆分 SemVer 核心版本与预发布段（忽略 `+build` 元数据）。
fn split_semver(raw: &str) -> ([u64; 3], Option<&str>) {
    let clean = normalize_version(raw);
    let no_build = clean.split('+').next().unwrap_or(clean);
    let (core_str, pre) = match no_build.split_once('-') {
        Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
        Some((core, _)) => (core, None),
        None => (no_build, None),
    };
    let mut parts = [0u64; 3];
    for (idx, seg) in core_str.split('.').take(3).enumerate() {
        parts[idx] = seg.parse::<u64>().unwrap_or(0);
    }
    (parts, pre)
}

/// 比较两个 SemVer 预发布标识串。
fn compare_prerelease(a: &str, b: &str) -> Ordering {
    let segs_a: Vec<&str> = a.split('.').collect();
    let segs_b: Vec<&str> = b.split('.').collect();

    for (sa, sb) in segs_a.iter().zip(segs_b.iter()) {
        if sa == sb {
            continue;
        }
        let na = sa.parse::<u64>().ok();
        let nb = sb.parse::<u64>().ok();
        match (na, nb) {
            (Some(va), Some(vb)) => return va.cmp(&vb),
            // 根据 SemVer 2.0.0：纯数字段优先级低于包含字母或连字符的非数字段
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            (None, None) => return sa.cmp(sb),
        }
    }

    segs_a.len().cmp(&segs_b.len())
}

/// 按 SemVer 2.0.0 规则比较版本号 `a` 与 `b`。
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (core_a, pre_a) = split_semver(a);
    let (core_b, pre_b) = split_semver(b);

    match core_a.cmp(&core_b) {
        Ordering::Equal => match (pre_a, pre_b) {
            (None, None) => Ordering::Equal,
            // 正式版高于同核心版本的预发布版
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(pa), Some(pb)) => compare_prerelease(pa, pb),
        },
        other => other,
    }
}

/// 严格校验外链是否属于官方 GitHub 仓库且不含危险字符。
pub fn is_allowed_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let in_repo = trimmed == GITHUB_REPO_URL
        || trimmed
            .strip_prefix(GITHUB_REPO_URL)
            .is_some_and(|rest| rest.starts_with('/'));
    if !in_repo {
        return false;
    }
    !trimmed.chars().any(|ch| {
        ch.is_whitespace()
            || ch.is_control()
            || matches!(
                ch,
                '"' | '\'' | '<' | '>' | '|' | '&' | '^' | '`' | ';' | '$' | '(' | ')'
            )
    })
}

/// 从 Release 资产列表 `(文件名, 下载链接)` 中挑选当前平台最优安装包。
pub fn pick_platform_installer_url(assets: &[(String, String)]) -> Option<String> {
    let candidates: Vec<(String, &str)> = assets
        .iter()
        .filter(|(_, url)| is_allowed_external_url(url))
        .map(|(name, url)| (name.to_ascii_lowercase(), url.as_str()))
        .collect();

    #[cfg(target_os = "windows")]
    let suffixes = ["setup.exe", ".msi", ".exe"];
    #[cfg(target_os = "macos")]
    let suffixes = [".dmg", ".app.tar.gz"];
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let suffixes = [".appimage", ".deb", ".rpm"];

    for suffix in suffixes {
        if let Some((_, url)) = candidates.iter().find(|(name, _)| name.ends_with(suffix)) {
            return Some((*url).to_string());
        }
    }
    None
}

/// 通过 GitHub Releases API 检查是否存在新版本。
pub async fn check_github_update(current_version: &str) -> Result<AppUpdateCheckResult, String> {
    let normalized_current = normalize_version(current_version).to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(format!("OxiHelm/{normalized_current}"))
        .build()
        .map_err(|e| format!("初始化更新检查客户端失败：{e}"))?;

    let latest_resp = client
        .get(GITHUB_LATEST_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("连接 GitHub 更新服务失败，请检查网络或代理设置：{e}"))?;

    let status = latest_resp.status();
    let release = if status == reqwest::StatusCode::NOT_FOUND {
        // 仓库尚无正式版 Release 时，回退检索列表中的最新非草稿发布（兼容预发布版）
        let list_resp = client
            .get(GITHUB_RELEASES_LIST_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format!("查询 GitHub 发布列表失败，请检查网络或代理设置：{e}"))?;
        let list_status = list_resp.status();
        if list_status == reqwest::StatusCode::FORBIDDEN {
            return Err(
                "GitHub API 请求频率受限，请稍后再试或直接前往 Releases 页面查看。".to_string(),
            );
        }
        if !list_status.is_success() {
            return Err(format!(
                "查询 GitHub 发布列表失败（HTTP {}）",
                list_status.as_u16()
            ));
        }
        let releases: Vec<GithubRelease> = list_resp
            .json()
            .await
            .map_err(|e| format!("解析 GitHub 发布列表失败：{e}"))?;
        match releases.into_iter().find(|item| !item.draft) {
            Some(found) => found,
            None => {
                return Ok(AppUpdateCheckResult {
                    current_version: normalized_current.clone(),
                    latest_version: normalized_current,
                    has_update: false,
                    release_name: String::new(),
                    release_notes: String::new(),
                    published_at: None,
                    download_url: GITHUB_RELEASES_PAGE.to_string(),
                    installer_url: None,
                    message: "当前已是最新版本（GitHub 仓库暂未发布新版本）".to_string(),
                });
            }
        }
    } else if status == reqwest::StatusCode::FORBIDDEN {
        return Err(
            "GitHub API 请求频率受限，请稍后再试或直接前往 Releases 页面查看。".to_string(),
        );
    } else if !status.is_success() {
        return Err(format!(
            "检查更新失败（GitHub 返回 HTTP {}）",
            status.as_u16()
        ));
    } else {
        latest_resp
            .json::<GithubRelease>()
            .await
            .map_err(|e| format!("解析 GitHub Release 信息失败：{e}"))?
    };

    let latest_version = normalize_version(&release.tag_name).to_string();
    let has_update = compare_versions(&latest_version, &normalized_current) == Ordering::Greater;
    let release_name = release
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&release.tag_name)
        .to_string();
    let release_notes = release.body.unwrap_or_default().trim().to_string();
    let download_url = release
        .html_url
        .filter(|u| is_allowed_external_url(u))
        .unwrap_or_else(|| GITHUB_RELEASES_PAGE.to_string());
    let assets: Vec<(String, String)> = release
        .assets
        .into_iter()
        .map(|a| (a.name, a.browser_download_url))
        .collect();
    let installer_url = pick_platform_installer_url(&assets);
    let message = if has_update {
        format!("发现新版本 v{latest_version}（当前版本 v{normalized_current}）")
    } else {
        format!("当前已是最新版本（v{normalized_current}）")
    };

    Ok(AppUpdateCheckResult {
        current_version: normalized_current,
        latest_version,
        has_update,
        release_name,
        release_notes,
        published_at: release.published_at,
        download_url,
        installer_url,
        message,
    })
}

/// 在系统默认浏览器中安全打开受信任的外部链接。
pub fn open_external_url_safe(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !is_allowed_external_url(trimmed) {
        return Err("不允许打开非受信任的外部链接".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开默认浏览器失败：{e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("打开默认浏览器失败：{e}"))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("打开默认浏览器失败：{e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compare_versions_semver() {
        assert_eq!(
            compare_versions("0.1.0", "0.1.0-alpha.0"),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("v0.1.0-alpha.1", "0.1.0-alpha.0"),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.1.0-alpha.10", "0.1.0-alpha.2"),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.1.0-beta.0", "0.1.0-alpha.9"),
            Ordering::Greater
        );
        assert_eq!(compare_versions("0.2.0", "0.1.0"), Ordering::Greater);
        assert_eq!(
            compare_versions("v0.1.0-alpha.0", "0.1.0-alpha.0"),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("0.1.0-alpha.0+build.1", "0.1.0-alpha.0"),
            Ordering::Equal
        );
        assert_eq!(compare_versions("0.0.9", "0.1.0-alpha.0"), Ordering::Less);
    }

    #[test]
    fn test_is_allowed_external_url() {
        assert!(is_allowed_external_url("https://github.com/lyf0se/OxiHelm"));
        assert!(is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.0"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0/OxiHelm_0.2.0_x64-setup.exe"
        ));

        assert!(!is_allowed_external_url(""));
        assert!(!is_allowed_external_url(
            "http://github.com/lyf0se/OxiHelm/releases"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm-evil/releases"
        ));
        assert!(!is_allowed_external_url("https://evil.example.com/OxiHelm"));
        assert!(!is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm/releases&calc"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm/releases|whoami"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/lyf0se/OxiHelm/releases\"test"
        ));
    }

    #[test]
    fn test_pick_platform_installer_url() {
        #[cfg(target_os = "windows")]
        {
            let base = "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0";
            let assets = vec![
                (
                    "OxiHelm_0.2.0_x64_zh-CN.msi".to_string(),
                    format!("{base}/OxiHelm_0.2.0_x64_zh-CN.msi"),
                ),
                (
                    "OxiHelm_0.2.0_x64-setup.exe".to_string(),
                    format!("{base}/OxiHelm_0.2.0_x64-setup.exe"),
                ),
                (
                    "OxiHelm_0.2.0_x64-evil.exe".to_string(),
                    "https://evil.example.com/a-setup.exe".to_string(),
                ),
            ];
            assert_eq!(
                pick_platform_installer_url(&assets),
                Some(format!("{base}/OxiHelm_0.2.0_x64-setup.exe"))
            );
            let only_msi = vec![(
                "OxiHelm_0.2.0_x64_zh-CN.msi".to_string(),
                format!("{base}/OxiHelm_0.2.0_x64_zh-CN.msi"),
            )];
            assert_eq!(
                pick_platform_installer_url(&only_msi),
                Some(format!("{base}/OxiHelm_0.2.0_x64_zh-CN.msi"))
            );
        }
        #[cfg(not(target_os = "windows"))]
        {
            let assets = vec![
                (
                    "untrusted.dmg".to_string(),
                    "https://evil.example.com/a.dmg".to_string(),
                ),
                (
                    "untrusted.AppImage".to_string(),
                    "https://evil.example.com/a.AppImage".to_string(),
                ),
            ];
            assert_eq!(pick_platform_installer_url(&assets), None);
        }
    }
}
