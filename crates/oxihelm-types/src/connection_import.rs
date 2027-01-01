//! 外部数据库客户端（Navicat / DBeaver / DataGrip）连接配置导入类型。

use serde::{Deserialize, Serialize};

use crate::{ConnectionKind, DbSslMode, EnvironmentTag};

/// 从外部客户端配置解析出的单个连接候选（绝不包含密码等敏感字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalConnectionCandidate {
    /// 建议的连接显示名称。
    pub name: String,
    /// 归一化后的引擎类型。
    pub kind: ConnectionKind,
    /// 主机地址或 SQLite 文件路径。
    pub host: String,
    /// 端口号（SQLite 为 0）。
    pub port: u16,
    /// 用户名（可选）。
    pub username: Option<String>,
    /// 默认库名（可选）。
    pub database: Option<String>,
    /// 从配置推断的 SSL 模式（可选）。
    #[serde(default)]
    pub ssl_mode: Option<DbSslMode>,
    /// 来源格式：`navicat` / `dbeaver` / `datagrip`。
    pub source_format: String,
    /// 来源原始标识（驱动名 / provider / JDBC URL 摘要）。
    #[serde(default)]
    pub source_detail: Option<String>,
    /// 解析提示（如密码字段已忽略、缺少主机等）。
    #[serde(default)]
    pub notices: Vec<String>,
}

/// 外部客户端配置预览结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalImportPreview {
    pub file_path: String,
    /// 识别出的配置格式。
    pub format: String,
    /// 可导入的连接候选列表。
    pub candidates: Vec<ExternalConnectionCandidate>,
    /// 文件级警告（无法识别的条目等）。
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// 应用导入候选连接的输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalImportApplyInput {
    /// 待创建连接列表（用户勾选后的候选）。
    pub candidates: Vec<ExternalConnectionCandidate>,
    /// 新连接环境标签（默认 `dev`，零知识边界下始终不导入密码）。
    #[serde(default)]
    pub env: Option<EnvironmentTag>,
}
