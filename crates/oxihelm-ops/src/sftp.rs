//! SFTP 远程文件浏览器与安全读写引擎（基于 `russh-sftp`）。

use std::sync::Arc;

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult, SftpFileEntry, SftpListResult};
use russh::client::Handle;
use russh_sftp::client::SftpSession;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::auth::{acquire_pooled_handle, invalidate_ssh_pool, OxiSshHandler};

/// 在线编辑文本文件体积上限（512 KB），防止误打开超大二进制文件拖垮界面。
const MAX_EDITABLE_BYTES: usize = 512 * 1024;
/// SFTP 上传/下载流式分块大小（256 KB），避免大文件整包进内存引发 OOM。
const STREAM_CHUNK_BYTES: usize = 256 * 1024;

async fn open_sftp(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<(Arc<Handle<OxiSshHandler>>, SftpSession)> {
    let (handle, _) = acquire_pooled_handle(conn_info, secret).await?;
    let (handle, channel) = match handle.channel_open_session().await {
        Ok(ch) => (handle, ch),
        Err(_) => {
            invalidate_ssh_pool(&conn_info.id);
            let (fresh, _) = acquire_pooled_handle(conn_info, secret).await?;
            let ch = fresh
                .channel_open_session()
                .await
                .map_err(|e| OxiError::Execution(format!("打开 SFTP 通道失败: {e}")))?;
            (fresh, ch)
        }
    };
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| OxiError::Execution(format!("启动 SFTP 子系统失败: {e}")))?;

    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| OxiError::Execution(format!("初始化 SFTP 会话失败: {e}")))?;
    Ok((handle, sftp))
}

/// 列出指定远程目录内容（空路径自动解析为用户家目录）。
pub async fn list_dir(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    path: &str,
) -> OxiResult<SftpListResult> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let target = if path.trim().is_empty() {
        "."
    } else {
        path.trim()
    };
    let cwd = sftp
        .canonicalize(target)
        .await
        .unwrap_or_else(|_| target.to_string());

    let raw_entries = sftp
        .read_dir(&cwd)
        .await
        .map_err(|e| OxiError::Execution(format!("读取远程目录 `{cwd}` 失败: {e}")))?;

    let mut entries = Vec::new();
    for entry in raw_entries {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = entry.metadata();
        let is_dir = meta.is_dir();
        let full_path = join_remote_path(&cwd, &name);
        let raw_mode = meta.permissions.unwrap_or(0);

        entries.push(SftpFileEntry {
            name,
            path: full_path,
            is_dir,
            size: meta.size.unwrap_or(0),
            permissions: format_unix_permissions(is_dir, raw_mode),
            modified_ts: meta.mtime.unwrap_or(0) as i64,
        });
    }

    // 目录优先、按名称忽略大小写排序
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    let _ = sftp.close().await;
    drop(handle);

    Ok(SftpListResult { cwd, entries })
}

/// 读取远程文本文件内容（上限 512 KB）。
pub async fn read_text_file(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
) -> OxiResult<String> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let mut file = sftp
        .open(remote_path)
        .await
        .map_err(|e| OxiError::Execution(format!("打开远程文件失败: {e}")))?;

    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| OxiError::Execution(format!("读取远程文件失败: {e}")))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_EDITABLE_BYTES {
            let _ = sftp.close().await;
            drop(handle);
            return Err(OxiError::Validation(format!(
                "文件超过 {} KB，不支持在线文本预览，请使用下载功能",
                MAX_EDITABLE_BYTES / 1024
            )));
        }
    }

    let _ = sftp.close().await;
    drop(handle);

    String::from_utf8(buf)
        .map_err(|_| OxiError::Validation("该文件似乎为二进制文件，不支持在线文本编辑".to_string()))
}

/// 在线覆盖写入远程文本文件。
pub async fn write_text_file(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
    content: &str,
) -> OxiResult<()> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let mut file = sftp
        .create(remote_path)
        .await
        .map_err(|e| OxiError::Execution(format!("打开远程文件写入失败: {e}")))?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| OxiError::Execution(format!("写入远程文件内容失败: {e}")))?;
    file.flush()
        .await
        .map_err(|e| OxiError::Execution(format!("刷新远程文件失败: {e}")))?;

    let _ = sftp.close().await;
    drop(handle);
    Ok(())
}

/// 按 256 KB 分块流式上传本地文件到远程路径（低内存占用）。
pub async fn upload_file(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    local_path: &str,
    remote_path: &str,
) -> OxiResult<u64> {
    let mut local = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| OxiError::Execution(format!("读取本地文件失败 ({local_path}): {e}")))?;

    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let mut remote = sftp
        .create(remote_path)
        .await
        .map_err(|e| OxiError::Execution(format!("创建远程文件失败 ({remote_path}): {e}")))?;

    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let n = local
            .read(&mut buf)
            .await
            .map_err(|e| OxiError::Execution(format!("读取本地文件块失败: {e}")))?;
        if n == 0 {
            break;
        }
        remote
            .write_all(&buf[..n])
            .await
            .map_err(|e| OxiError::Execution(format!("上传文件内容失败: {e}")))?;
        total += n as u64;
    }
    remote
        .flush()
        .await
        .map_err(|e| OxiError::Execution(format!("刷新上传缓冲区失败: {e}")))?;

    let _ = sftp.close().await;
    drop(handle);
    Ok(total)
}

/// 按 256 KB 分块流式从远程路径下载文件到本地路径（低内存占用）。
pub async fn download_file(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
    local_path: &str,
) -> OxiResult<u64> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let mut remote = sftp
        .open(remote_path)
        .await
        .map_err(|e| OxiError::Execution(format!("打开远程文件失败 ({remote_path}): {e}")))?;
    let mut local = tokio::fs::File::create(local_path)
        .await
        .map_err(|e| OxiError::Execution(format!("创建本地文件失败 ({local_path}): {e}")))?;

    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let n = remote
            .read(&mut buf)
            .await
            .map_err(|e| OxiError::Execution(format!("下载远程文件失败: {e}")))?;
        if n == 0 {
            break;
        }
        local
            .write_all(&buf[..n])
            .await
            .map_err(|e| OxiError::Execution(format!("写入本地文件失败 ({local_path}): {e}")))?;
        total += n as u64;
    }
    local
        .flush()
        .await
        .map_err(|e| OxiError::Execution(format!("刷新本地文件失败 ({local_path}): {e}")))?;

    let _ = sftp.close().await;
    drop(handle);
    Ok(total)
}

/// 创建远程目录。
pub async fn mkdir(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
) -> OxiResult<()> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    sftp.create_dir(remote_path)
        .await
        .map_err(|e| OxiError::Execution(format!("新建远程目录失败: {e}")))?;
    let _ = sftp.close().await;
    drop(handle);
    Ok(())
}

/// 删除远程文件或空目录。
pub async fn delete_entry(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
    is_dir: bool,
) -> OxiResult<()> {
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let res = if is_dir {
        sftp.remove_dir(remote_path).await
    } else {
        sftp.remove_file(remote_path).await
    };
    res.map_err(|e| OxiError::Execution(format!("删除远程目标失败: {e}")))?;
    let _ = sftp.close().await;
    drop(handle);
    Ok(())
}

/// 重命名或移动远程文件/目录。
pub async fn rename_entry(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    old_path: &str,
    new_path: &str,
) -> OxiResult<()> {
    let src = old_path.trim();
    let dst = new_path.trim();
    if src.is_empty() || dst.is_empty() {
        return Err(OxiError::Validation(
            "原路径与目标路径均不能为空".to_string(),
        ));
    }
    if src == dst {
        return Ok(());
    }
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    sftp.rename(src, dst)
        .await
        .map_err(|e| OxiError::Execution(format!("重命名远程目标失败: {e}")))?;
    let _ = sftp.close().await;
    drop(handle);
    Ok(())
}

/// 修改远程文件或目录 Unix 权限位（chmod）。
pub async fn chmod_entry(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    remote_path: &str,
    mode: u32,
) -> OxiResult<()> {
    let target = remote_path.trim();
    if target.is_empty() {
        return Err(OxiError::Validation("目标远程路径不能为空".to_string()));
    }
    if mode > 0o7777 {
        return Err(OxiError::Validation(format!(
            "无效的 Unix 权限值: {mode:o}（合法范围为 0000~7777）"
        )));
    }
    let (handle, sftp) = open_sftp(conn_info, secret).await?;
    let mut attrs = russh_sftp::protocol::FileAttributes::empty();
    attrs.permissions = Some(mode);
    sftp.set_metadata(target, attrs)
        .await
        .map_err(|e| OxiError::Execution(format!("修改远程权限失败: {e}")))?;
    let _ = sftp.close().await;
    drop(handle);
    Ok(())
}

fn join_remote_path(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

/// 将 Unix 权限位格式化为 `drwxr-xr-x (755)` 可读形态。
pub fn format_unix_permissions(is_dir: bool, mode: u32) -> String {
    let perm = mode & 0o777;
    let mut s = String::with_capacity(16);
    s.push(if is_dir { 'd' } else { '-' });
    for shift in [6, 3, 0] {
        let bits = (perm >> shift) & 0o7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    format!("{s} ({perm:03o})")
}
