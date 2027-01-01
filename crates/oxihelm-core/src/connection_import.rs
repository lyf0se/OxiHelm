//! 外部数据库客户端配置导入（Navicat `.ncx` / DBeaver `data-sources.json` / DataGrip `dataSources.xml`）。
//!
//! 零知识边界：仅解析连接元数据（主机、端口、用户名、库名、类型、SSL 线索），
//! **绝不读取或导入外部配置中的密码/密钥等凭据字段**；导入后的连接默认无密码，由用户编辑补充。
//! 解析逻辑全部为纯函数（无 I/O 依赖驱动），便于离线单测与后续 CLI/MCP 复用。
//!
//! 模块拆分：`parse` 负责 URL/类型/端口纯函数，`formats` 负责三种客户端配置格式解析。

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use oxihelm_types::{
    ConnectionSummary, EnvironmentTag, ExternalConnectionCandidate, ExternalImportApplyInput,
    ExternalImportPreview, OxiError, OxiResult, SaveConnectionInput,
};

use crate::OxiHelmCore;

#[path = "connection_import_formats.rs"]
mod formats;
#[path = "connection_import_parse.rs"]
mod parse;

use formats::{format_display, parse_datagrip, parse_dbeaver, parse_navicat};
use parse::{default_port, supported_import_kind};

/// 外部配置文件大小上限（防御超大/异常文件一次性读入）。
const MAX_IMPORT_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// 检测配置文件格式并解析连接候选（纯函数，不访问保险库）。
pub fn preview_external_connection_file(file_path: &str) -> OxiResult<ExternalImportPreview> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("请选择外部客户端配置文件路径".into()));
    }
    let path = Path::new(trimmed);
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "配置文件不存在：{}",
            path.display()
        )));
    }
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size > MAX_IMPORT_FILE_BYTES {
        return Err(OxiError::Validation(format!(
            "配置文件过大（{} 字节，上限 {MAX_IMPORT_FILE_BYTES} 字节）",
            size
        )));
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| OxiError::Validation(format!("读取配置文件失败（需 UTF-8 文本）: {e}")))?;
    let text = raw.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Err(OxiError::Validation("配置文件内容为空".into()));
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut head_end = text.len().min(2048);
    while head_end > 0 && !text.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let lower = text[..head_end].to_ascii_lowercase();
    let (format, parsed) = if text.starts_with('{') || text.starts_with('[') {
        ("dbeaver", parse_dbeaver(text)?)
    } else if text.starts_with('<') {
        let is_navicat = file_name.ends_with(".ncx")
            || lower.contains("connectionlist")
            || lower.contains("serverversion");
        if is_navicat {
            ("navicat", parse_navicat(text)?)
        } else if lower.contains("data-source") || lower.contains("datasourcemanagerimpl") {
            ("datagrip", parse_datagrip(text)?)
        } else if lower.contains("<connection") {
            ("navicat", parse_navicat(text)?)
        } else {
            return Err(OxiError::Validation(
                "无法识别 XML 配置格式（支持 Navicat .ncx 与 DataGrip dataSources.xml）".into(),
            ));
        }
    } else {
        return Err(OxiError::Validation(
            "无法识别配置文件格式（支持 Navicat .ncx / DBeaver data-sources.json / DataGrip dataSources.xml）"
                .into(),
        ));
    };
    let (candidates, mut warnings) = parsed;
    // 去重：同一 (类型, 主机, 端口, 用户, 库) 仅保留首个
    let mut seen = HashSet::new();
    let before = candidates.len();
    let candidates: Vec<ExternalConnectionCandidate> = candidates
        .into_iter()
        .filter(|c| {
            seen.insert((
                format!("{:?}", c.kind),
                c.host.to_ascii_lowercase(),
                c.port,
                c.username.clone().unwrap_or_default().to_ascii_lowercase(),
                c.database.clone().unwrap_or_default().to_ascii_lowercase(),
            ))
        })
        .collect();
    if candidates.len() < before {
        warnings.push(format!("已合并 {} 条重复连接", before - candidates.len()));
    }
    Ok(ExternalImportPreview {
        file_path: trimmed.to_owned(),
        format: format.to_owned(),
        candidates,
        warnings,
    })
}

impl OxiHelmCore {
    /// 预览外部客户端配置文件（仅解析元数据，不导入密码、不写入保险库）。
    pub fn preview_external_connections(
        &self,
        file_path: &str,
    ) -> OxiResult<ExternalImportPreview> {
        preview_external_connection_file(file_path)
    }

    /// 将用户勾选的外部连接候选创建为本机连接（不导入密码；名称冲突自动追加序号）。
    pub fn import_external_connections(
        &self,
        input: ExternalImportApplyInput,
    ) -> OxiResult<Vec<ConnectionSummary>> {
        if input.candidates.is_empty() {
            return Err(OxiError::Validation("请至少勾选一个待导入的连接".into()));
        }
        let env = input.env.unwrap_or(EnvironmentTag::Dev);
        let existing = self.list_connections()?;
        let mut used_names: HashSet<String> = existing
            .iter()
            .map(|c| c.name.trim().to_ascii_lowercase())
            .collect();
        let mut created = Vec::with_capacity(input.candidates.len());
        for candidate in input.candidates {
            if !supported_import_kind(candidate.kind) {
                return Err(OxiError::Validation(format!(
                    "不支持的连接类型：{:?}",
                    candidate.kind
                )));
            }
            let host = candidate.host.trim();
            if host.is_empty() {
                return Err(OxiError::Validation(format!(
                    "连接「{}」缺少主机地址或文件路径",
                    candidate.name
                )));
            }
            let port = if candidate.port == 0 {
                default_port(candidate.kind)
            } else {
                candidate.port
            };
            let base_name = if candidate.name.trim().is_empty() {
                format!("{} ({})", host, format_display(candidate.kind))
            } else {
                candidate.name.trim().to_owned()
            };
            let mut name = base_name.clone();
            let mut seq = 2usize;
            while used_names.contains(&name.to_ascii_lowercase()) {
                name = format!("{base_name} (导入 {seq})");
                seq += 1;
            }
            used_names.insert(name.to_ascii_lowercase());
            let source_label = match candidate.source_format.as_str() {
                "navicat" => "Navicat",
                "dbeaver" => "DBeaver",
                "datagrip" => "DataGrip",
                other => other,
            };
            let saved = self.save_connection(SaveConnectionInput {
                id: None,
                name,
                kind: candidate.kind,
                env,
                host: host.to_owned(),
                port,
                username: candidate.username.filter(|s| !s.trim().is_empty()),
                database: candidate.database.filter(|s| !s.trim().is_empty()),
                color: None,
                notes: Some(format!(
                    "由 {source_label} 配置导入（未导入密码，请编辑连接补充凭据）"
                )),
                ssh_tunnel_connection_id: None,
                ssl_mode: candidate.ssl_mode,
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
                secret_payload: None,
            })?;
            created.push(saved);
        }
        Ok(created)
    }
}

#[cfg(test)]
#[path = "tests/connection_import_tests.rs"]
mod tests;
