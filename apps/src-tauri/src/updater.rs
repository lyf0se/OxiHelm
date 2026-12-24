//! 桌面端手动更新检查（GitHub Releases）与安全外部链接打开。
//!
//! 严格遵循零遥测原则：仅在用户主动点击「检查更新」时发起单次请求，
//! 不在后台自动联网上报任何信息。

use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

/// 下载单个数据块的最大等待时长，避免弱网或断流导致永久卡死。
const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
/// 进度事件节流间隔（毫秒），防止高频 IPC 拖慢前端渲染。
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
/// 校验和文件大小上限（防止异常响应耗尽内存）。
const MAX_CHECKSUMS_BYTES: usize = 256 * 1024;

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
    /// 与当前操作系统匹配的安装包文件名（如存在）。
    #[serde(default)]
    pub installer_name: Option<String>,
    /// 当前 Release 附带的 `SHA256SUMS.txt` 下载地址（如存在）。
    #[serde(default)]
    pub checksums_url: Option<String>,
    /// 面向用户的中文结果摘要。
    pub message: String,
}

/// 应用内更新下载与校验进度事件载荷（与前端 `AppUpdateProgress` 1:1 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateProgress {
    /// 阶段：`downloading` | `verifying` | `ready` | `cancelled` | `failed`。
    pub phase: String,
    /// 已下载字节数。
    pub downloaded_bytes: u64,
    /// 总字节数（响应头包含 `Content-Length` 时提供）。
    pub total_bytes: Option<u64>,
    /// 当前平均下载速度（字节/秒）。
    pub speed_bytes_per_sec: u64,
    /// 下载百分比（0..=100，未知总大小时为 `None`）。
    pub percent: Option<u8>,
    /// 面向用户的中文进度说明。
    pub message: String,
    /// 校验并落盘完成后的安装包绝对路径。
    pub saved_path: Option<String>,
    /// 是否已完成 `SHA256SUMS.txt` 校验且通过。
    pub sha256_verified: bool,
}

/// 应用内更新下载完成结果（与前端 `AppUpdateDownloadResult` 1:1 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateDownloadResult {
    /// 安装包落盘后的绝对路径。
    pub saved_path: String,
    /// 清洗后的安装包文件名。
    pub file_name: String,
    /// 安装包字节大小。
    pub size_bytes: u64,
    /// 计算得到的小写十六进制 SHA-256 摘要。
    pub sha256: String,
    /// 是否与官方 `SHA256SUMS.txt` 比对通过。
    pub sha256_verified: bool,
    /// 面向用户的中文结果说明。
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

/// 从 Release 资产列表 `(文件名, 下载链接)` 中挑选当前平台最优安装包 `(文件名, 下载链接)`。
pub fn pick_platform_installer(assets: &[(String, String)]) -> Option<(String, String)> {
    let candidates: Vec<(String, &str, &str)> = assets
        .iter()
        .filter(|(_, url)| is_allowed_external_url(url))
        .map(|(name, url)| (name.to_ascii_lowercase(), name.as_str(), url.as_str()))
        .collect();

    #[cfg(target_os = "windows")]
    let suffixes = ["setup.exe", ".msi", ".exe"];
    #[cfg(target_os = "macos")]
    let suffixes = [".dmg", ".app.tar.gz"];
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let suffixes = [".appimage", ".deb", ".rpm"];

    for suffix in suffixes {
        if let Some((_, raw_name, url)) = candidates
            .iter()
            .find(|(lower, _, _)| lower.ends_with(suffix))
        {
            return Some(((*raw_name).to_string(), (*url).to_string()));
        }
    }
    None
}

/// 从 Release 资产列表 `(文件名, 下载链接)` 中挑选当前平台最优安装包下载链接。
#[cfg(test)]
pub fn pick_platform_installer_url(assets: &[(String, String)]) -> Option<String> {
    pick_platform_installer(assets).map(|(_, url)| url)
}

/// 从 Release 资产列表中查找受信任的 `SHA256SUMS.txt` 校验和文件地址。
pub fn pick_checksums_url(assets: &[(String, String)]) -> Option<String> {
    assets
        .iter()
        .find(|(name, url)| {
            name.eq_ignore_ascii_case("SHA256SUMS.txt") && is_allowed_external_url(url)
        })
        .map(|(_, url)| url.clone())
}

/// 将字节数组编码为小写十六进制字符串。
fn to_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 判断文件名扩展名是否在受支持的安装包白名单内。
fn is_allowed_installer_extension(file_name: &str) -> bool {
    let lower = file_name.to_ascii_lowercase();
    [
        ".exe",
        ".msi",
        ".dmg",
        ".appimage",
        ".deb",
        ".rpm",
        ".tar.gz",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// 严格清洗安装包文件名，杜绝路径穿越、非法字符及非安装包扩展名。
pub fn sanitize_installer_filename(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("安装包文件名不能为空".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err("安装包文件名包含非法路径字符".to_string());
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err("安装包文件名包含不支持的字符".to_string());
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return Err("安装包文件名不合法".to_string()),
    }
    if !is_allowed_installer_extension(trimmed) {
        return Err("不支持的安装包文件格式".to_string());
    }
    Ok(trimmed.to_string())
}

/// 从 URL 末尾提取安装包文件名。
fn extract_filename_from_url(url: &str) -> Option<String> {
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    without_query
        .rsplit('/')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// 从 `SHA256SUMS.txt` 文本中解析指定文件名对应的 64 位小写 SHA-256 摘要。
pub fn parse_sha256_for_file(checksums_text: &str, file_name: &str) -> Option<String> {
    let target_lower = file_name.trim().to_ascii_lowercase();
    for line in checksums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let hash = parts.next()?.trim();
        let rest = parts.next()?.trim();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        // 兼容 `sha256sum` 常见的二进制标记 `*file` 与 `./file` 前缀
        let entry_name = rest
            .strip_prefix('*')
            .unwrap_or(rest)
            .trim()
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim();
        if entry_name.to_ascii_lowercase() == target_lower {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// 在 Windows 上去除 `canonicalize` 生成的 `\\?\` 扩展前缀，避免 `msiexec` 等工具拒收。
fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            if !stripped.starts_with(r"UNC\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path.to_path_buf()
}

/// 校验待启动的安装包是否位于 `<data_dir>/updates` 目录内且为合法安装包文件。
pub fn resolve_verified_update_file(
    updates_dir: &Path,
    saved_path: &str,
) -> Result<PathBuf, String> {
    let trimmed = saved_path.trim();
    if trimmed.is_empty() {
        return Err("安装包路径不能为空".to_string());
    }
    let canonical_dir = std::fs::canonicalize(updates_dir)
        .map_err(|_| "更新缓存目录不存在，请重新下载安装包".to_string())?;
    let canonical_file = std::fs::canonicalize(trimmed)
        .map_err(|_| "未找到已下载的安装包，请重新下载".to_string())?;
    if !canonical_file.starts_with(&canonical_dir) || canonical_file == canonical_dir {
        return Err("拒绝启动更新目录之外的文件".to_string());
    }
    if !canonical_file.is_file() {
        return Err("目标更新路径不是有效的安装包文件".to_string());
    }
    let file_name = canonical_file
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "无法读取安装包文件名".to_string())?;
    sanitize_installer_filename(file_name)?;
    Ok(strip_windows_verbatim_prefix(&canonical_file))
}

/// 格式化下载字节进度摘要。
fn format_download_message(downloaded: u64, total: Option<u64>, speed: u64) -> String {
    let to_mb = |b: u64| (b as f64) / (1024.0 * 1024.0);
    let speed_mb = to_mb(speed);
    match total {
        Some(t) if t > 0 => format!(
            "正在下载更新：{:.1} / {:.1} MB（{:.2} MB/s）",
            to_mb(downloaded),
            to_mb(t),
            speed_mb
        ),
        _ => format!(
            "正在下载更新：{:.1} MB（{:.2} MB/s）",
            to_mb(downloaded),
            speed_mb
        ),
    }
}

/// 计算进度百分比（上限 100）。
fn calc_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let t = total?;
    if t == 0 {
        return None;
    }
    Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
}

/// 安全移除临时 `.part` 文件（忽略不存在错误）。
async fn cleanup_part_file(path: &Path) {
    let _ = tokio::fs::remove_file(path).await;
}

/// 流式下载安装包、实时计算 SHA-256 并可选校验 `SHA256SUMS.txt`（公开入口强校验官方域名）。
pub async fn download_update_installer<F>(
    updates_dir: &Path,
    installer_url: &str,
    expected_file_name: Option<&str>,
    checksums_url: Option<&str>,
    cancel_rx: watch::Receiver<bool>,
    on_progress: F,
) -> Result<AppUpdateDownloadResult, String>
where
    F: FnMut(AppUpdateProgress),
{
    let trimmed_url = installer_url.trim();
    if !is_allowed_external_url(trimmed_url) {
        return Err("拒绝下载非官方仓库来源的安装包".to_string());
    }
    let trimmed_checksums = checksums_url.map(str::trim).filter(|s| !s.is_empty());
    if let Some(cs_url) = trimmed_checksums {
        if !is_allowed_external_url(cs_url) {
            return Err("拒绝读取非官方仓库来源的校验和文件".to_string());
        }
    }
    download_update_installer_inner(
        updates_dir,
        trimmed_url,
        expected_file_name,
        trimmed_checksums,
        cancel_rx,
        on_progress,
    )
    .await
}

/// 下载与校验核心实现（供单元测试使用本地回环地址做完整流式/哈希失败验证）。
async fn download_update_installer_inner<F>(
    updates_dir: &Path,
    installer_url: &str,
    expected_file_name: Option<&str>,
    checksums_url: Option<&str>,
    mut cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<AppUpdateDownloadResult, String>
where
    F: FnMut(AppUpdateProgress),
{
    let raw_name = expected_file_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| extract_filename_from_url(installer_url))
        .ok_or_else(|| "无法确定安装包文件名".to_string())?;
    let file_name = sanitize_installer_filename(&raw_name)?;

    if *cancel_rx.borrow() {
        let msg = "已取消下载更新".to_string();
        on_progress(AppUpdateProgress {
            phase: "cancelled".to_string(),
            downloaded_bytes: 0,
            total_bytes: None,
            speed_bytes_per_sec: 0,
            percent: None,
            message: msg.clone(),
            saved_path: None,
            sha256_verified: false,
        });
        return Err(msg);
    }

    tokio::fs::create_dir_all(updates_dir)
        .await
        .map_err(|e| format!("创建更新缓存目录失败：{e}"))?;

    let final_path = updates_dir.join(&file_name);
    let part_path = updates_dir.join(format!("{file_name}.part"));
    cleanup_part_file(&part_path).await;

    let current_version = normalize_version(env!("CARGO_PKG_VERSION"));
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .user_agent(format!("OxiHelm/{current_version}"))
        .build()
        .map_err(|e| format!("初始化下载客户端失败：{e}"))?;

    on_progress(AppUpdateProgress {
        phase: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes: None,
        speed_bytes_per_sec: 0,
        percent: Some(0),
        message: "正在连接下载源...".to_string(),
        saved_path: None,
        sha256_verified: false,
    });

    let mut resp = tokio::select! {
        res = client.get(installer_url).send() => {
            res.map_err(|e| format!("连接安装包下载地址失败：{e}"))?
        }
        _ = cancel_rx.changed() => {
            let msg = "已取消下载更新".to_string();
            on_progress(AppUpdateProgress {
                phase: "cancelled".to_string(),
                downloaded_bytes: 0,
                total_bytes: None,
                speed_bytes_per_sec: 0,
                percent: None,
                message: msg.clone(),
                saved_path: None,
                sha256_verified: false,
            });
            return Err(msg);
        }
    };

    if !resp.status().is_success() {
        let msg = format!("下载安装包失败（HTTP {}）", resp.status().as_u16());
        on_progress(AppUpdateProgress {
            phase: "failed".to_string(),
            downloaded_bytes: 0,
            total_bytes: None,
            speed_bytes_per_sec: 0,
            percent: None,
            message: msg.clone(),
            saved_path: None,
            sha256_verified: false,
        });
        return Err(msg);
    }

    let total_bytes = resp.content_length();
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("创建临时下载文件失败：{e}"))?;

    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    let started_at = Instant::now();
    let mut last_emit = Instant::now();

    on_progress(AppUpdateProgress {
        phase: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes,
        speed_bytes_per_sec: 0,
        percent: calc_percent(0, total_bytes),
        message: format_download_message(0, total_bytes, 0),
        saved_path: None,
        sha256_verified: false,
    });

    loop {
        let next_chunk = tokio::select! {
            chunk_res = tokio::time::timeout(CHUNK_TIMEOUT, resp.chunk()) => {
                match chunk_res {
                    Ok(Ok(opt)) => opt,
                    Ok(Err(e)) => {
                        cleanup_part_file(&part_path).await;
                        let msg = format!("下载数据流中断：{e}");
                        on_progress(AppUpdateProgress {
                            phase: "failed".to_string(),
                            downloaded_bytes,
                            total_bytes,
                            speed_bytes_per_sec: 0,
                            percent: calc_percent(downloaded_bytes, total_bytes),
                            message: msg.clone(),
                            saved_path: None,
                            sha256_verified: false,
                        });
                        return Err(msg);
                    }
                    Err(_) => {
                        cleanup_part_file(&part_path).await;
                        let msg = "下载数据块超时，请检查网络或代理设置后重试".to_string();
                        on_progress(AppUpdateProgress {
                            phase: "failed".to_string(),
                            downloaded_bytes,
                            total_bytes,
                            speed_bytes_per_sec: 0,
                            percent: calc_percent(downloaded_bytes, total_bytes),
                            message: msg.clone(),
                            saved_path: None,
                            sha256_verified: false,
                        });
                        return Err(msg);
                    }
                }
            }
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    drop(file);
                    cleanup_part_file(&part_path).await;
                    let msg = "已取消下载更新".to_string();
                    on_progress(AppUpdateProgress {
                        phase: "cancelled".to_string(),
                        downloaded_bytes,
                        total_bytes,
                        speed_bytes_per_sec: 0,
                        percent: calc_percent(downloaded_bytes, total_bytes),
                        message: msg.clone(),
                        saved_path: None,
                        sha256_verified: false,
                    });
                    return Err(msg);
                }
                continue;
            }
        };

        let Some(chunk) = next_chunk else {
            break;
        };

        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            cleanup_part_file(&part_path).await;
            let msg = format!("写入临时安装包失败：{e}");
            on_progress(AppUpdateProgress {
                phase: "failed".to_string(),
                downloaded_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                percent: calc_percent(downloaded_bytes, total_bytes),
                message: msg.clone(),
                saved_path: None,
                sha256_verified: false,
            });
            return Err(msg);
        }

        hasher.update(&chunk);
        downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);

        let done = total_bytes.is_some_and(|t| downloaded_bytes >= t);
        if done || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            let elapsed_secs = started_at.elapsed().as_secs_f64().max(0.05);
            let speed = ((downloaded_bytes as f64) / elapsed_secs) as u64;
            on_progress(AppUpdateProgress {
                phase: "downloading".to_string(),
                downloaded_bytes,
                total_bytes,
                speed_bytes_per_sec: speed,
                percent: calc_percent(downloaded_bytes, total_bytes),
                message: format_download_message(downloaded_bytes, total_bytes, speed),
                saved_path: None,
                sha256_verified: false,
            });
            last_emit = Instant::now();
        }
    }

    if let Err(e) = file.flush().await {
        drop(file);
        cleanup_part_file(&part_path).await;
        let msg = format!("刷新临时安装包缓冲失败：{e}");
        on_progress(AppUpdateProgress {
            phase: "failed".to_string(),
            downloaded_bytes,
            total_bytes,
            speed_bytes_per_sec: 0,
            percent: None,
            message: msg.clone(),
            saved_path: None,
            sha256_verified: false,
        });
        return Err(msg);
    }
    drop(file);

    if downloaded_bytes == 0 {
        cleanup_part_file(&part_path).await;
        let msg = "下载的安装包为空文件，请重试".to_string();
        on_progress(AppUpdateProgress {
            phase: "failed".to_string(),
            downloaded_bytes: 0,
            total_bytes,
            speed_bytes_per_sec: 0,
            percent: None,
            message: msg.clone(),
            saved_path: None,
            sha256_verified: false,
        });
        return Err(msg);
    }

    on_progress(AppUpdateProgress {
        phase: "verifying".to_string(),
        downloaded_bytes,
        total_bytes: total_bytes.or(Some(downloaded_bytes)),
        speed_bytes_per_sec: 0,
        percent: Some(100),
        message: "正在校验 SHA-256 完整性...".to_string(),
        saved_path: None,
        sha256_verified: false,
    });

    let actual_sha256 = to_hex_lower(&hasher.finalize());
    let mut sha256_verified = false;

    if let Some(cs_url) = checksums_url {
        let cs_resp = tokio::time::timeout(Duration::from_secs(15), client.get(cs_url).send())
            .await
            .map_err(|_| "获取 SHA256SUMS.txt 超时，已取消安装".to_string())
            .and_then(|r| r.map_err(|e| format!("获取 SHA256SUMS.txt 失败：{e}")));
        let cs_text = match cs_resp {
            Ok(r) if r.status().is_success() => {
                let bytes = r
                    .bytes()
                    .await
                    .map_err(|e| format!("读取 SHA256SUMS.txt 失败：{e}"));
                match bytes {
                    Ok(b) if b.len() <= MAX_CHECKSUMS_BYTES => {
                        Ok(String::from_utf8_lossy(&b).into_owned())
                    }
                    Ok(_) => Err("SHA256SUMS.txt 体积异常，已拒绝校验".to_string()),
                    Err(e) => Err(e),
                }
            }
            Ok(r) => Err(format!(
                "获取 SHA256SUMS.txt 失败（HTTP {}）",
                r.status().as_u16()
            )),
            Err(e) => Err(e),
        };

        let cs_text = match cs_text {
            Ok(t) => t,
            Err(msg) => {
                cleanup_part_file(&part_path).await;
                on_progress(AppUpdateProgress {
                    phase: "failed".to_string(),
                    downloaded_bytes,
                    total_bytes: total_bytes.or(Some(downloaded_bytes)),
                    speed_bytes_per_sec: 0,
                    percent: Some(100),
                    message: msg.clone(),
                    saved_path: None,
                    sha256_verified: false,
                });
                return Err(msg);
            }
        };

        if let Some(expected_hash) = parse_sha256_for_file(&cs_text, &file_name) {
            if expected_hash != actual_sha256 {
                cleanup_part_file(&part_path).await;
                let msg = "安装包 SHA-256 校验失败，已删除损坏文件，请重试或前往 GitHub 手动下载。"
                    .to_string();
                on_progress(AppUpdateProgress {
                    phase: "failed".to_string(),
                    downloaded_bytes,
                    total_bytes: total_bytes.or(Some(downloaded_bytes)),
                    speed_bytes_per_sec: 0,
                    percent: Some(100),
                    message: msg.clone(),
                    saved_path: None,
                    sha256_verified: false,
                });
                return Err(msg);
            }
            sha256_verified = true;
        }
    }

    // Windows 下 rename 不自动覆盖已存在目标，先清理同名旧安装包
    if final_path.exists() {
        let _ = tokio::fs::remove_file(&final_path).await;
    }
    if let Err(e) = tokio::fs::rename(&part_path, &final_path).await {
        cleanup_part_file(&part_path).await;
        let msg = format!("保存安装包失败：{e}");
        on_progress(AppUpdateProgress {
            phase: "failed".to_string(),
            downloaded_bytes,
            total_bytes: total_bytes.or(Some(downloaded_bytes)),
            speed_bytes_per_sec: 0,
            percent: None,
            message: msg.clone(),
            saved_path: None,
            sha256_verified: false,
        });
        return Err(msg);
    }

    let saved_path_str = strip_windows_verbatim_prefix(&final_path)
        .to_string_lossy()
        .into_owned();
    let done_msg = if sha256_verified {
        "下载完成并通过 SHA-256 完整性校验，可立即安装并重启。".to_string()
    } else {
        "下载完成（未匹配到 SHA256SUMS.txt 条目），请确认后启动安装。".to_string()
    };

    on_progress(AppUpdateProgress {
        phase: "ready".to_string(),
        downloaded_bytes,
        total_bytes: Some(downloaded_bytes),
        speed_bytes_per_sec: 0,
        percent: Some(100),
        message: done_msg.clone(),
        saved_path: Some(saved_path_str.clone()),
        sha256_verified,
    });

    Ok(AppUpdateDownloadResult {
        saved_path: saved_path_str,
        file_name,
        size_bytes: downloaded_bytes,
        sha256: actual_sha256,
        sha256_verified,
        message: done_msg,
    })
}

/// 返回 Windows 安装包无感覆盖升级参数列表（供启动器与单元测试复用）。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_installer_launch_args(file_name: &str) -> &'static [&'static str] {
    let lower = file_name.trim().to_ascii_lowercase();
    if lower.ends_with(".exe") {
        // Tauri 2 NSIS 内置参数：/P 跳过向导仅展示自动进度条，/UPDATE 原位覆盖不卸载，/R 升级完成自动重启新版
        &["/P", "/UPDATE", "/R"]
    } else if lower.ends_with(".msi") {
        &["/passive", "/norestart"]
    } else {
        &[]
    }
}

/// 校验并启动位于 `<data_dir>/updates` 目录中的安装包。
pub fn launch_update_installer(updates_dir: &Path, saved_path: &str) -> Result<String, String> {
    let target = resolve_verified_update_file(updates_dir, saved_path)?;
    let lower_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    #[cfg(target_os = "windows")]
    {
        let args = windows_installer_launch_args(&lower_name);
        if lower_name.ends_with(".msi") {
            std::process::Command::new("msiexec")
                .arg("/i")
                .arg(&target)
                .args(args)
                .spawn()
                .map_err(|e| format!("启动 MSI 安装程序失败：{e}"))?;
        } else if lower_name.ends_with(".exe") {
            std::process::Command::new(&target)
                .args(args)
                .spawn()
                .map_err(|e| format!("启动安装程序失败：{e}"))?;
        } else {
            return Err("当前 Windows 平台不支持启动该格式的安装包".to_string());
        }
        Ok("已启动无感覆盖升级（无需卸载），完成后将自动重启新版 OxiHelm".to_string())
    }

    #[cfg(target_os = "macos")]
    {
        if !(lower_name.ends_with(".dmg") || lower_name.ends_with(".tar.gz")) {
            return Err("当前 macOS 平台不支持打开该格式的安装包".to_string());
        }
        std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开安装包失败：{e}"))?;
        Ok("已打开安装包，请按系统提示完成更新".to_string())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if lower_name.ends_with(".appimage") {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&target)
                .map_err(|e| format!("读取安装包权限失败：{e}"))?
                .permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&target, perms)
                .map_err(|e| format!("赋予 AppImage 执行权限失败：{e}"))?;
            std::process::Command::new(&target)
                .spawn()
                .map_err(|e| format!("启动 AppImage 失败：{e}"))?;
            Ok("已启动新版本 AppImage".to_string())
        } else if lower_name.ends_with(".deb") || lower_name.ends_with(".rpm") {
            std::process::Command::new("xdg-open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("打开安装包失败：{e}"))?;
            Ok("已打开安装包，请按系统提示完成更新".to_string())
        } else {
            Err("当前 Linux 平台不支持打开该格式的安装包".to_string())
        }
    }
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
                    installer_name: None,
                    checksums_url: None,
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
    let picked_installer = pick_platform_installer(&assets);
    let (installer_name, installer_url) = match picked_installer {
        Some((name, url)) => (Some(name), Some(url)),
        None => (None, None),
    };
    let checksums_url = pick_checksums_url(&assets);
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
        installer_name,
        checksums_url,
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

    #[test]
    fn test_sanitize_installer_filename() {
        assert_eq!(
            sanitize_installer_filename("OxiHelm_0.2.0_x64-setup.exe").unwrap(),
            "OxiHelm_0.2.0_x64-setup.exe"
        );
        assert_eq!(
            sanitize_installer_filename("OxiHelm_0.2.0_x64_zh-CN.msi").unwrap(),
            "OxiHelm_0.2.0_x64_zh-CN.msi"
        );
        assert!(sanitize_installer_filename("").is_err());
        assert!(sanitize_installer_filename("../OxiHelm.exe").is_err());
        assert!(sanitize_installer_filename("sub/OxiHelm.exe").is_err());
        assert!(sanitize_installer_filename("sub\\OxiHelm.exe").is_err());
        assert!(sanitize_installer_filename("OxiHelm.bat").is_err());
        assert!(sanitize_installer_filename("OxiHelm setup.exe").is_err());
    }

    #[test]
    fn test_parse_sha256_for_file() {
        let h1 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let h2 = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
        let text = format!(
            "# 注释行\n{h1}  OxiHelm_0.2.0_x64-setup.exe\n{h2} *./dir/OxiHelm_0.2.0_x64_zh-CN.msi\ninvalid OxiHelm.exe\n"
        );
        assert_eq!(
            parse_sha256_for_file(&text, "OxiHelm_0.2.0_x64-setup.exe"),
            Some(h1.to_string())
        );
        assert_eq!(
            parse_sha256_for_file(&text, "OxiHelm_0.2.0_x64_zh-CN.msi"),
            Some(h2.to_ascii_lowercase())
        );
        assert_eq!(parse_sha256_for_file(&text, "missing.exe"), None);
    }

    #[test]
    fn test_resolve_verified_update_file_boundary() {
        let root = std::env::temp_dir().join(format!("oxihelm-upd-bnd-{}", uuid::Uuid::new_v4()));
        let updates = root.join("updates");
        std::fs::create_dir_all(&updates).unwrap();
        let valid_file = updates.join("OxiHelm_0.2.0_x64-setup.exe");
        std::fs::write(&valid_file, b"ok").unwrap();
        let outside_file = root.join("outside.exe");
        std::fs::write(&outside_file, b"bad").unwrap();
        let bad_ext_file = updates.join("script.ps1");
        std::fs::write(&bad_ext_file, b"bad").unwrap();

        assert!(resolve_verified_update_file(&updates, valid_file.to_str().unwrap()).is_ok());
        assert!(resolve_verified_update_file(&updates, outside_file.to_str().unwrap()).is_err());
        assert!(resolve_verified_update_file(&updates, bad_ext_file.to_str().unwrap()).is_err());
        assert!(resolve_verified_update_file(&updates, updates.to_str().unwrap()).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_download_update_loopback_ok_and_hash_mismatch() {
        let payload = b"OxiHelm-installer-payload-0123456789".repeat(64);
        let expected_hash = to_hex_lower(&Sha256::digest(&payload));
        let bad_hash = "0".repeat(64);
        let file_name = "OxiHelm_0.2.0_x64-setup.exe";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();
        let good_cs = format!("{expected_hash}  {file_name}\n");
        let bad_cs = format!("{bad_hash}  {file_name}\n");

        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let (mut sock, _) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                let mut buf = [0u8; 2048];
                let n = tokio::io::AsyncReadExt::read(&mut sock, &mut buf)
                    .await
                    .unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("/good-sums.txt") {
                    good_cs.as_bytes().to_vec()
                } else if first_line.contains("/bad-sums.txt") {
                    bad_cs.as_bytes().to_vec()
                } else {
                    payload_srv.clone()
                };
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
                let _ = sock.write_all(&body).await;
                let _ = sock.shutdown().await;
            }
        });

        let updates = std::env::temp_dir().join(format!("oxihelm-upd-dl-{}", uuid::Uuid::new_v4()));
        let installer_url = format!("http://{addr}/{file_name}");
        let good_cs_url = format!("http://{addr}/good-sums.txt");
        let bad_cs_url = format!("http://{addr}/bad-sums.txt");

        let (_tx1, rx1) = watch::channel(false);
        let mut phases = Vec::new();
        let ok_res = download_update_installer_inner(
            &updates,
            &installer_url,
            Some(file_name),
            Some(&good_cs_url),
            rx1,
            |p| phases.push(p.phase),
        )
        .await
        .unwrap();
        assert!(ok_res.sha256_verified);
        assert_eq!(ok_res.sha256, expected_hash);
        assert_eq!(ok_res.size_bytes, payload.len() as u64);
        assert!(phases.contains(&"downloading".to_string()));
        assert!(phases.contains(&"verifying".to_string()));
        assert_eq!(phases.last().map(String::as_str), Some("ready"));
        assert!(Path::new(&ok_res.saved_path).is_file());
        assert!(!updates.join(format!("{file_name}.part")).exists());

        // 哈希不匹配时必须返回错误并清理 `.part`
        let _ = std::fs::remove_file(&ok_res.saved_path);
        let (_tx2, rx2) = watch::channel(false);
        let mut bad_phases = Vec::new();
        let err = download_update_installer_inner(
            &updates,
            &installer_url,
            Some(file_name),
            Some(&bad_cs_url),
            rx2,
            |p| bad_phases.push(p.phase),
        )
        .await
        .unwrap_err();
        assert!(err.contains("校验失败"));
        assert_eq!(bad_phases.last().map(String::as_str), Some("failed"));
        assert!(!updates.join(format!("{file_name}.part")).exists());
        assert!(!updates.join(file_name).exists());

        let _ = server.await;
        let _ = std::fs::remove_dir_all(&updates);
    }

    #[test]
    fn test_windows_installer_launch_args_passive_in_place_update() {
        assert_eq!(
            windows_installer_launch_args("OxiHelm_0.1.3_x64-setup.exe"),
            &["/P", "/UPDATE", "/R"]
        );
        assert_eq!(
            windows_installer_launch_args("OxiHelm_0.1.3_x64_zh-CN.msi"),
            &["/passive", "/norestart"]
        );
        assert!(windows_installer_launch_args("OxiHelm_0.1.3_aarch64.dmg").is_empty());
    }
}
