//! 备份落盘路径校验与保留策略辅助（从 backup_scheduler.rs 抽取，避免调度文件继续膨胀）。

use std::fs;
use std::path::{Path, PathBuf};

use oxihelm_types::{OxiError, OxiResult};

/// 剥离 Windows `canonicalize` 产生的 `\\?\` 扩展前缀，保留用户可读的绝对路径。
pub(crate) fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

/// 校验并规范化目录路径：拒绝指向文件，自动创建缺失目录后 `canonicalize`。
pub(crate) fn canonicalize_dir(raw: &str, label: &str) -> OxiResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation(format!("{label}不能为空")));
    }
    let dir = PathBuf::from(trimmed);
    if dir.exists() && !dir.is_dir() {
        return Err(OxiError::Validation(format!(
            "{label}不是有效目录：{}",
            dir.display()
        )));
    }
    fs::create_dir_all(&dir)
        .map_err(|e| OxiError::Execution(format!("创建{label}失败（{}）: {e}", dir.display())))?;
    let canonical = fs::canonicalize(&dir)
        .map_err(|e| OxiError::Execution(format!("解析{label}失败（{}）: {e}", dir.display())))?;
    Ok(strip_verbatim_prefix(canonical))
}

/// 将任务 ID 转为安全的专属子目录名，保证任务之间互不覆盖/误删。
pub(crate) fn backup_job_dir_name(job_id: &str) -> String {
    let cleaned: String = job_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "job".into()
    } else {
        cleaned
    }
}

/// 判断文件名是否为本任务生成的成功备份文件（`<prefix>_<纯数字/下划线时间戳>.sql`）。
pub(crate) fn is_job_backup_file(name: &str, prefix: &str) -> bool {
    let Some(rest) = name.strip_prefix(prefix).and_then(|s| s.strip_prefix('_')) else {
        return false;
    };
    let Some(stamp) = rest.strip_suffix(".sql") else {
        return false;
    };
    !stamp.is_empty() && stamp.chars().all(|c| c.is_ascii_digit() || c == '_')
}

/// 仅清理任务专属子目录内由本任务生成的旧备份文件，绝不触碰父目录或其他任务文件。
pub(crate) fn apply_retention(job_dir: &Path, prefix: &str, keep: u32) {
    let Ok(entries) = fs::read_dir(job_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if is_job_backup_file(&name, prefix) {
                let modified = e.metadata().and_then(|m| m.modified()).ok()?;
                Some((e.path(), modified))
            } else {
                None
            }
        })
        .collect();
    files.sort_by_key(|b| std::cmp::Reverse(b.1));
    for (old_path, _) in files.into_iter().skip(keep.max(1) as usize) {
        let _ = fs::remove_file(old_path);
    }
}
