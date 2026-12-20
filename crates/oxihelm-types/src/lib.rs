//! OxiHelm 全局公共数据类型与错误契约。
//!
//! 本 crate 严禁依赖任何 UI 框架、数据库驱动或网络库，确保能够被桌面端、CLI 与 MCP 共同复用。

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// OxiHelm 统一结果类型别名。
pub type OxiResult<T> = Result<T, OxiError>;

/// OxiHelm 统一错误枚举，方便前后端准确映射错误原因。
#[derive(Debug, Error)]
pub enum OxiError {
    /// 保险库尚未初始化主密码。
    #[error("安全保险库尚未初始化，请先设置主密码")]
    VaultNotInitialized,

    /// 保险库处于锁定状态，无法读取或写入敏感数据。
    #[error("安全保险库当前已锁定，请先输入主密码解锁")]
    VaultLocked,

    /// 主密码验证失败或密文被篡改。
    #[error("主密码错误或密文校验失败")]
    InvalidMasterPassword,

    /// 加密或解密失败。
    #[error("加解密处理失败: {0}")]
    Crypto(String),

    /// 本地存储（SQLite/文件系统）读写错误。
    #[error("本地存储错误: {0}")]
    Storage(String),

    /// 目标资源不存在。
    #[error("未找到指定资源: {0}")]
    NotFound(String),

    /// 输入参数校验未通过。
    #[error("参数无效: {0}")]
    Validation(String),

    /// 尚未实现或预留于后续阶段的能力。
    #[error("功能规划中: {0}")]
    NotImplemented(String),
}

/// 连接所属类型（覆盖开发、运维与测试三大核心域）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionKind {
    /// MySQL / MariaDB 关系型数据库。
    Mysql,
    /// SQLite 本地嵌入式数据库。
    Sqlite,
    /// Redis 内存键值数据库。
    Redis,
    /// PostgreSQL 关系型数据库（预留扩展）。
    Postgres,
    /// SSH / SFTP 远程服务器。
    Ssh,
    /// HTTP/HTTPS 接口环境配置。
    HttpEnv,
}

/// 环境标识：用于生产环境红线保护。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentTag {
    /// 本地开发环境。
    Dev,
    /// 测试环境。
    Test,
    /// 预发/灰度环境。
    Staging,
    /// 生产环境（触发红线保护与高危写入拦截）。
    Prod,
}

impl EnvironmentTag {
    /// 判断是否为需要强保护的生产环境。
    pub fn is_production(self) -> bool {
        matches!(self, Self::Prod)
    }
}

/// 连接配置公开信息（不含任何明文密码或私钥，可安全展示在列表与日志中）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    /// 唯一连接 ID（UUID v4）。
    pub id: String,
    /// 连接显示名称。
    pub name: String,
    /// 连接类型。
    pub kind: ConnectionKind,
    /// 所属环境标签（影响风控等级）。
    pub env: EnvironmentTag,
    /// 主机地址或文件路径（SQLite 存文件路径）。
    pub host: String,
    /// 端口号（SQLite 可为 0）。
    pub port: u16,
    /// 登录用户名（可选）。
    pub username: Option<String>,
    /// 默认库名或命名空间（可选）。
    pub database: Option<String>,
    /// 颜色标记（十六进制色值，如 `#E06C3A`）。
    pub color: Option<String>,
    /// 备注信息。
    pub notes: Option<String>,
    /// 是否关联了受加密保护的敏感凭证（密码/私钥/Token）。
    pub has_secret: bool,
    /// 创建时间（UTC）。
    pub created_at: DateTime<Utc>,
    /// 最近更新时间（UTC）。
    pub updated_at: DateTime<Utc>,
}

/// 新建或更新连接时的输入载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionInput {
    /// 传入已有 ID 表示更新；为空则创建新连接。
    pub id: Option<String>,
    /// 连接显示名称。
    pub name: String,
    /// 连接类型。
    pub kind: ConnectionKind,
    /// 所属环境标签。
    pub env: EnvironmentTag,
    /// 主机地址或 SQLite 文件路径。
    pub host: String,
    /// 端口号。
    pub port: u16,
    /// 登录用户名。
    pub username: Option<String>,
    /// 默认库名。
    pub database: Option<String>,
    /// 颜色标记。
    pub color: Option<String>,
    /// 备注信息。
    pub notes: Option<String>,
    /// 敏感凭证 JSON 或明文密码/私钥；仅在本地通过 AES-256-GCM 加密落盘。
    /// 更新连接时若传 `None`，表示保留原有加密凭证不变。
    pub secret_payload: Option<String>,
}

/// 安全保险库运行状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    /// 是否已完成主密码初始化。
    pub initialized: bool,
    /// 当前是否已解锁（解锁后方可在内存中持有派生密钥）。
    pub unlocked: bool,
    /// 本地数据库文件所在路径（透明告知用户数据存放位置）。
    pub data_dir: String,
    /// 已保存连接总数。
    pub connection_count: usize,
}

/// AI 执行操作的三级风险等级。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    /// L0：只读安全查询，不改变目标状态。
    L0ReadOnly,
    /// L1：常规数据写入或状态变更，强制弹出二次确认框。
    L1WriteChange,
    /// L2：高危破坏性操作或生产环境写操作，红线拦截并要求输入确认口令。
    L2Destructive,
}

/// 待评估操作的领域分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionDomain {
    /// 数据库 SQL 语句。
    Sql,
    /// 远程或本地 Shell 命令。
    Shell,
    /// Redis 命令。
    Redis,
    /// HTTP 接口请求。
    Http,
}

/// 风控评估输入请求。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskAssessInput {
    /// 操作领域。
    pub domain: ActionDomain,
    /// 待执行的完整语句或命令。
    pub command: String,
    /// 目标连接所处的环境标签。
    pub env: EnvironmentTag,
    /// 目标名称（如库名或主机名），用于生成高危解锁确认词。
    pub target_name: String,
}

/// 风控评估结果：前端据此渲染绿色只读、黄色二次确认或红色高危拦截弹窗。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskAssessment {
    /// 最终风险级别。
    pub level: RiskLevel,
    /// 简短中文结论（如“只读查询”“数据变更操作”“高危破坏性操作”）。
    pub summary: String,
    /// 命中的具体风险规则与原因明细。
    pub reasons: Vec<String>,
    /// 是否强制需要用户二次点击确认。
    pub requires_confirmation: bool,
    /// L2 高危场景下要求用户手动输入的确认口令（如目标名或 `CONFIRM`）。
    pub required_confirm_phrase: Option<String>,
    /// 规范化或识别出的操作动作列表（如 `["UPDATE"]` 或 `["rm"]`）。
    pub detected_actions: Vec<String>,
}

/// 应用全局健康快照，展示在底部状态栏与设置页。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOverview {
    /// 应用名称。
    pub app_name: String,
    /// 当前版本号。
    pub version: String,
    /// 安全保险库状态。
    pub vault: VaultStatus,
    /// 已实现与规划中的引擎能力清单。
    pub modules: Vec<ModuleCapability>,
}

/// 模块状态摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCapability {
    /// 模块标识。
    pub id: String,
    /// 模块名称。
    pub name: String,
    /// 所属阶段（Phase 0 / Phase 1 / Phase 2 / Phase 3）。
    pub phase: String,
    /// 是否已在当前版本可用。
    pub ready: bool,
    /// 简短能力描述。
    pub description: String,
}
