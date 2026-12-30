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

    /// 数据库 / Redis / HTTP 执行失败。
    #[error("执行失败: {0}")]
    Execution(String),

    /// 服务端强制风控拦截（未确认 L1 或未匹配 L2 确认口令）。
    #[error("风控拦截: {0}")]
    RiskBlocked(String),
}

/// 连接所属类型（覆盖开发、运维与测试三大核心域）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionKind {
    /// MySQL 关系型数据库。
    Mysql,
    /// MariaDB 关系型数据库（兼容 MySQL 线协议）。
    Mariadb,
    /// SQLite 本地嵌入式数据库。
    Sqlite,
    /// Redis 内存键值数据库。
    Redis,
    /// PostgreSQL 关系型数据库。
    Postgres,
    /// MongoDB 文档型数据库。
    Mongodb,
    /// Microsoft SQL Server 关系型数据库。
    Sqlserver,
    /// Oracle 关系型数据库。
    Oracle,
    /// SSH / SFTP 远程服务器。
    Ssh,
    /// SSH 端口转发隧道。
    SshTunnel,
    /// Windows RDP 远程桌面连接。
    Rdp,
    /// Telnet 远程明文终端连接。
    Telnet,
    /// 本地串口设备连接。
    Serial,
    /// HTTP/HTTPS 接口环境配置。
    HttpEnv,
}

/// 本机 `~/.ssh` 目录下扫描到的私钥文件信息（绝不直接回传文件内容）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshKeyInfo {
    /// 私钥文件名（仅单段文件名，防止路径穿越）。
    pub name: String,
    /// 私钥文件完整绝对路径（用于界面展示）。
    pub path: String,
    /// 文件字节数。
    pub size_bytes: u64,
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
    /// 所属功能分组（如 安全底座 / 开发工作台 / 运维中枢 / 测试实验室 / 生态集成）。
    pub category: String,
    /// 是否已在当前版本可用。
    pub ready: bool,
    /// 简短能力描述。
    pub description: String,
}

// ===========================================================================
// 数据库（SQLite / MySQL）共享模型
// ===========================================================================

/// 数据库或缓存连通性测试结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTestResult {
    /// 是否连通成功。
    pub ok: bool,
    /// 服务端版本号（如 `3.46.0` / `8.0.41` / `7.2.4`）。
    pub server_version: String,
    /// 探测耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 结果提示信息。
    pub message: String,
}

/// 数据库对象树中的表或视图节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableNode {
    /// 表或视图名称。
    pub name: String,
    /// 类型标识（如 `TABLE`、`VIEW`）。
    pub table_type: String,
    /// 估算行数（不支持时为 None）。
    pub row_estimate: Option<u64>,
    /// 表注释（可选）。
    pub comment: Option<String>,
}

/// 数据库对象树中的库节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseNode {
    /// 库名（SQLite 固定为 `main`）。
    pub name: String,
    /// 该库下的表和视图列表。
    pub tables: Vec<DbTableNode>,
}

/// 完整数据库 Schema 对象树。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchemaTree {
    /// 可见数据库列表。
    pub databases: Vec<DbDatabaseNode>,
}

/// 数据库表的单个字段元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnMeta {
    /// 字段名称。
    pub name: String,
    /// 数据库原生字段类型（如 `varchar(200)`、`int`、`bigint`）。
    pub data_type: String,
    /// 是否允许为 NULL。
    pub nullable: bool,
    /// 是否为主键列。
    pub is_primary_key: bool,
    /// 默认值表达式（可选）。
    pub default_value: Option<String>,
    /// 附加属性（如 `auto_increment`）。
    pub extra: Option<String>,
    /// 字段注释（可选）。
    pub comment: Option<String>,
}

/// 数据库表结构与建表 DDL 详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableStructure {
    /// 所属数据库名（SQLite 固定为 `main`）。
    pub database: String,
    /// 表或视图名称。
    pub table: String,
    /// 字段元数据列表。
    pub columns: Vec<DbColumnMeta>,
    /// 建表或建视图 DDL 文本（可选）。
    pub ddl: Option<String>,
}

/// 执行 SQL 查询输入参数（带服务端强制风控确认字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖连接默认库）。
    pub database: Option<String>,
    /// 待执行 SQL 语句。
    pub sql: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// SQL 查询或变更执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryResult {
    /// 结果集列名列表（写操作无结果集时为空）。
    pub columns: Vec<String>,
    /// 结果集行数据（二维 JSON 值数组，精确保留 NULL、数字与布尔）。
    pub rows: Vec<Vec<serde_json::Value>>,
    /// 写操作影响行数。
    pub affected_rows: u64,
    /// 执行耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 是否超过单次 500 行预览上限被截断。
    pub truncated: bool,
    /// 附加说明信息。
    pub message: String,
}

/// 跨引擎单事务原子批量执行 SQL 输入参数（用于表查看器行内批量新增/修改/删除）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBatchTxInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖连接默认库）。
    pub database: Option<String>,
    /// 顺序在同一事务内执行的 SQL 语句列表。
    pub statements: Vec<String>,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 单事务原子批量执行 SQL 结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBatchTxResult {
    /// 成功执行的语句条数。
    pub executed_count: usize,
    /// 累计影响行数。
    pub total_affected_rows: u64,
    /// 事务总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 中文执行结果摘要。
    pub message: String,
}

/// 单表或整库流式 SQL 转储导出输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpSqlInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖默认库）。
    pub database: Option<String>,
    /// 待导出表名列表（为空时自动导出当前库全部基础表）。
    #[serde(default)]
    pub tables: Vec<String>,
    /// 本地导出目标 `.sql` 文件路径。
    pub output_path: String,
    /// 是否导出建表 DDL 结构。
    pub include_schema: bool,
    /// 是否导出表行数据（200 行合并 `INSERT`）。
    pub include_data: bool,
    /// 是否在建表前写入 `DROP TABLE IF EXISTS`。
    pub drop_if_exists: bool,
}

/// SQL 转储导出结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpSqlResult {
    pub output_path: String,
    pub tables_exported: usize,
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub elapsed_ms: u64,
    pub message: String,
}

/// 流式 SQL 脚本导入输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportSqlInput {
    pub connection_id: String,
    pub database: Option<String>,
    pub file_path: String,
    /// 某条语句失败时是否跳过继续执行后续语句。
    #[serde(default)]
    pub continue_on_error: bool,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// 流式 SQL 导入结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportSqlResult {
    pub executed_count: usize,
    pub failed_count: usize,
    pub total_affected_rows: u64,
    pub elapsed_ms: u64,
    pub errors: Vec<String>,
    pub message: String,
}

/// SQL 导入 / 转储实时进度事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSqlIoProgress {
    pub task_id: String,
    /// `"dump"` 或 `"import"`。
    pub phase: String,
    pub current: u64,
    pub total: u64,
    pub current_item: String,
    pub message: String,
}

// ===========================================================================
// Redis 共享模型
// ===========================================================================

/// Redis 键空间扫描输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 匹配模式（默认 `*`）。
    pub pattern: String,
    /// 单次扫描期望返回数量（上限 200）。
    pub count: usize,
    /// 可选逻辑库索引（`0`–`15`，未指定时沿用连接默认配置）。
    #[serde(default)]
    pub db: Option<i64>,
}

/// Redis 键列表项摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyEntry {
    /// 键名。
    pub key: String,
    /// 数据类型（`string` / `hash` / `list` / `set` / `zset` / `stream` 等）。
    pub key_type: String,
    /// 剩余生存时间（秒）：`-1` 永不过期，`-2` 已过期或不存在。
    pub ttl_secs: i64,
}

/// Redis 单个键的完整详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    /// 键名。
    pub key: String,
    /// 数据类型。
    pub key_type: String,
    /// 剩余 TTL（秒）。
    pub ttl_secs: i64,
    /// 键的值（按类型映射为字符串、数组或对象 JSON）。
    pub value: serde_json::Value,
    /// 自动识别的值编码格式（`text` / `json` / `java_serialized` / `binary`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_format: Option<String>,
    /// 按识别格式解码后的结构化内容（如 Java 序列化对象解包或美化 JSON）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decoded_value: Option<serde_json::Value>,
    /// 原始字节的十六进制转储视图（仅 `string` 原始载荷提供，上限 4096 字节）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hex_dump: Option<String>,
}

/// 执行 Redis 原生命令输入参数（带服务端强制风控确认字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 待执行命令文本（如 `GET user:1`）。
    pub command: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
    /// 可选逻辑库索引（`0`–`15`，未指定时沿用连接默认配置）。
    #[serde(default)]
    pub db: Option<i64>,
}

/// Redis 命令执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandResult {
    /// 命令返回值（递归转换为易读 JSON）。
    pub output: serde_json::Value,
    /// 执行耗时（毫秒）。
    pub elapsed_ms: u64,
}

fn default_preserve_ttl() -> bool {
    true
}

/// Redis 图形化新增/修改键输入参数（自动经服务端风控复核，支持保留原 TTL）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSaveKeyInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 目标键名。
    pub key: String,
    /// 键数据类型：`string` / `hash` / `list` / `set` / `zset`。
    pub key_type: String,
    /// 键载荷：string 为字符串，hash 为对象，list/set 为数组，zset 为 `{member, score}` 数组。
    pub value: serde_json::Value,
    /// 可选新 TTL（秒）：`None` 按 `preserve_ttl` 决定，`<= 0` 设为永不过期（PERSIST），`> 0` 设为 EXPIRE。
    #[serde(default)]
    pub ttl_secs: Option<i64>,
    /// 未指定新 TTL 时是否自动保留原键剩余 TTL（默认 `true`）。
    #[serde(default = "default_preserve_ttl")]
    pub preserve_ttl: bool,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    pub confirm_phrase: Option<String>,
}

/// Redis 图形化删除键输入参数（自动经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisDeleteKeyInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 待删除键名。
    pub key: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    pub confirm_phrase: Option<String>,
}

// ===========================================================================
// HTTP API 与 cURL 共享模型
// ===========================================================================

/// HTTP 请求头或响应头键值对。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHeader {
    /// Header 名称。
    pub key: String,
    /// Header 值。
    pub value: String,
    /// 是否启用（发送请求时仅携带启用项）。
    pub enabled: bool,
}

/// 发送 HTTP 请求输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestInput {
    /// 关联的已保存请求 ID（可选）。
    pub id: Option<String>,
    /// 请求名称（用于风控提示与 cURL 导出备注）。
    pub name: String,
    /// HTTP 方法（GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS）。
    pub method: String,
    /// 完整请求 URL。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 超时毫秒数（默认 15000）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标识（生产环境非只读请求会触发 L2 确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// HTTP 响应结果详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseResult {
    /// HTTP 状态码（如 200 / 404）。
    pub status: u16,
    /// 状态描述文本（如 `OK`）。
    pub status_text: String,
    /// 请求总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 响应体字节长度。
    pub size_bytes: usize,
    /// 响应头列表。
    pub headers: Vec<HttpHeader>,
    /// 响应体文本。
    pub body: String,
    /// Content-Type 响应头值（可选）。
    pub content_type: Option<String>,
    /// 响应体是否为合法 JSON。
    pub is_json: bool,
}

/// 已保存于加密保险库中的 HTTP API 请求条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedHttpRequest {
    /// 唯一 ID（UUID v4）。
    pub id: String,
    /// 分组文件夹名。
    pub folder: String,
    /// 请求名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 请求 URL。
    pub url: String,
    /// 已解密的请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 已解密的请求体（可选）。
    pub body: Option<String>,
    /// 最近更新时间（UTC）。
    pub updated_at: DateTime<Utc>,
}

/// 新增或更新已保存 HTTP API 请求的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHttpRequestInput {
    /// 传入已有 ID 表示更新；为空则新建。
    pub id: Option<String>,
    /// 分组文件夹名。
    pub folder: String,
    /// 请求名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 请求 URL。
    pub url: String,
    /// 请求头列表（与 body 一起经 AES-256-GCM 加密存储）。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
}

// ===========================================================================
// SSH / SFTP / 主机监控共享模型（Phase 1.2）
// ===========================================================================

/// SSH 连通性探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTestResult {
    /// 是否连通并认证成功。
    pub ok: bool,
    /// 远端主机公钥 SHA-256 指纹（TOFU 展示核对）。
    pub host_fingerprint: String,
    /// 远端操作系统版本信息。
    pub remote_os: String,
    /// 建连与探测耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 提示消息。
    pub message: String,
}

/// 交互式 SSH 终端会话创建结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTerminalOpened {
    /// 会话唯一 ID（用于后续写入、调整窗口与事件订阅）。
    pub session_id: String,
    /// 远端主机公钥 SHA-256 指纹。
    pub host_fingerprint: String,
}

/// 一次性 SSH 命令执行输入参数（受 Rust 服务端强制风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 待执行 Shell 命令。
    pub command: String,
    /// 用户是否已完成 L1/L2 风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 一次性 SSH 命令执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecResult {
    /// 标准输出文本。
    pub stdout: String,
    /// 标准错误文本。
    pub stderr: String,
    /// 退出码（0 表示成功）。
    pub exit_code: i32,
    /// 总耗时（毫秒）。
    pub elapsed_ms: u64,
}

/// SFTP 远程目录文件条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpFileEntry {
    /// 文件或目录名称。
    pub name: String,
    /// 完整远程路径。
    pub path: String,
    /// 是否为目录。
    pub is_dir: bool,
    /// 文件字节大小。
    pub size: u64,
    /// 可读权限串（如 `drwxr-xr-x (755)`）。
    pub permissions: String,
    /// 最近修改 Unix 时间戳（秒）。
    pub modified_ts: i64,
}

/// SFTP 列目录返回结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpListResult {
    /// 规范化后的当前目录路径。
    pub cwd: String,
    /// 目录下的条目列表（目录优先）。
    pub entries: Vec<SftpFileEntry>,
}

/// SFTP 在线写入文本文件输入参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpWriteTextInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 远程文件路径。
    pub remote_path: String,
    /// 新文本内容。
    pub content: String,
    /// 是否已确认变更。
    pub confirmed: bool,
    /// L2 确认口令（生产环境必填）。
    pub confirm_phrase: Option<String>,
}

/// SFTP 删除文件或目录输入参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpDeleteInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 远程路径。
    pub remote_path: String,
    /// 是否为目录。
    pub is_dir: bool,
    /// 是否已确认删除。
    pub confirmed: bool,
    /// L2 确认口令。
    pub confirm_phrase: Option<String>,
}

/// SFTP 重命名或移动远程文件/目录输入参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpRenameInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 原远程路径。
    pub old_path: String,
    /// 目标新路径。
    pub new_path: String,
    /// 是否已确认变更。
    pub confirmed: bool,
    /// L2 确认口令（生产环境必填）。
    pub confirm_phrase: Option<String>,
}

/// SFTP 修改远程文件或目录权限（chmod）输入参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpChmodInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 目标远程路径。
    pub remote_path: String,
    /// Unix 权限位数值（如 `0o755` = 493，`0o644` = 420）。
    pub mode: u32,
    /// 是否已确认变更。
    pub confirmed: bool,
    /// L2 确认口令（生产环境必填）。
    pub confirm_phrase: Option<String>,
}

/// 无代理远程主机资源监控快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMetricsSnapshot {
    /// 主机名。
    pub hostname: String,
    /// 内核版本。
    pub kernel: String,
    /// 运行时长描述。
    pub uptime: String,
    /// 1/5/15 分钟平均负载。
    pub load_avg: String,
    /// CPU 核心数。
    pub cpu_cores: u32,
    /// 总内存（MB）。
    pub mem_total_mb: u64,
    /// 已用内存（MB）。
    pub mem_used_mb: u64,
    /// 根分区磁盘概览。
    pub disk_summary: String,
    /// 采集时间戳（毫秒）。
    pub collected_at_ms: u64,
}

// ===========================================================================
// BYOK AI 服务商配置与对话共享模型（Phase 1.2）
// ===========================================================================

/// AI 大模型服务商类型（均兼容 OpenAI Chat Completions 接口协议）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderKind {
    /// DeepSeek 官方接口。
    Deepseek,
    /// OpenAI 官方接口。
    Openai,
    /// 通义千问 DashScope 兼容接口。
    Qwen,
    /// 本地 Ollama 离线推理服务（无需 API Key）。
    Ollama,
    /// 自定义 OpenAI 兼容端点。
    Custom,
}

/// 返回给前端展示的 AI 配置脱敏视图（绝不包含明文 API Key）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigView {
    /// 服务商类型。
    pub provider: AiProviderKind,
    /// 接口 Base URL（不含 `/chat/completions` 后缀）。
    pub base_url: String,
    /// 模型标识名（如 `deepseek-chat`）。
    pub model: String,
    /// 采样温度（0.0 ~ 2.0）。
    pub temperature: f32,
    /// 是否已在本地加密保存 API Key。
    pub has_api_key: bool,
    /// 脱敏后的 API Key 掩码（如 `sk-***1234`）。
    pub api_key_masked: Option<String>,
}

/// 保存 AI 服务商配置输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigInput {
    /// 服务商类型。
    pub provider: AiProviderKind,
    /// Base URL。
    pub base_url: String,
    /// 模型标识。
    pub model: String,
    /// 采样温度。
    pub temperature: f32,
    /// 可选 API Key：`None` 表示保留原有加密 Key，`Some("")` 允许清空（如切换至 Ollama）。
    pub api_key: Option<String>,
}

/// 单条 AI 对话消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    /// 角色（`user` / `assistant` / `system`）。
    pub role: String,
    /// 消息正文。
    pub content: String,
}

/// 发起 AI 对话请求输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatInput {
    /// 历史对话上下文。
    pub messages: Vec<AiChatMessage>,
    /// 可选关联连接 ID（内核自动注入脱敏元数据，绝不传递密码与私钥）。
    pub connection_id: Option<String>,
    /// 可选补充上下文（如报错日志摘要或执行结果）。
    pub extra_context: Option<String>,
}

/// 从 AI 回复中自动提取并经本地风控定级的可执行操作建议。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSuggestedAction {
    /// 对应操作领域（sql / shell / redis / http）。
    pub domain: ActionDomain,
    /// 建议执行的完整命令文本。
    pub command: String,
    /// Rust 本地风控引擎预评估结果。
    pub assessment: RiskAssessment,
}

/// AI 对话返回结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatReply {
    /// 大模型完整回复正文（Markdown）。
    pub reply: String,
    /// 可选推理/思考过程正文（兼容 DeepSeek R1 等推理模型）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// 实际响应的模型名。
    pub model: String,
    /// 请求总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 自动解析出的可执行建议命令列表（每条均已附带 L0/L1/L2 风控等级）。
    pub actions: Vec<AiSuggestedAction>,
}

/// AI 对话流式输出增量事件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatStreamChunk {
    /// 本次流式对话唯一标识。
    pub stream_id: String,
    /// 事件类型：`delta`（正文增量）或 `reasoning`（思考过程增量）。
    pub kind: String,
    /// 本次增量文本片段。
    pub text: String,
    /// 可选服务端返回的实际模型名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

// ===========================================================================
// Phase 2.1 本地离线工具箱共享模型
// ===========================================================================

/// 本机监听端口与所属进程信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortProcessInfo {
    /// 协议类型（如 `TCP`）。
    pub protocol: String,
    /// 本地监听地址（如 `127.0.0.1` 或 `[::]`）。
    pub local_addr: String,
    /// 监听端口号。
    pub port: u16,
    /// 连接状态（如 `LISTENING` / `LISTEN`）。
    pub state: String,
    /// 进程 ID。
    pub pid: u32,
    /// 进程名称（解析失败时回退为 `unknown`）。
    pub process_name: String,
    /// 是否属于受保护的关键系统进程或当前应用自身进程。
    pub is_protected: bool,
}

/// 终止监听进程输入参数（受 Rust 服务端风控守卫强制校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillProcessInput {
    /// 目标进程 PID。
    pub pid: u32,
    /// 目标进程名（仅用于展示与日志）。
    pub process_name: String,
    /// 是否强制终止（`true` 对应 `kill -9` / `taskkill /F`，强制触发 L2 口令校验）。
    pub force: bool,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户输入的确认口令（格式 `PID:<pid>`）。
    pub confirm_phrase: Option<String>,
}

/// 终止进程执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillProcessResult {
    /// 已处理的进程 PID。
    pub pid: u32,
    /// 操作结果提示信息。
    pub message: String,
}

/// TOTP 摘要算法类型（RFC 6238）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TotpAlgorithm {
    /// HMAC-SHA1（最通用默认值）。
    #[default]
    Sha1,
    /// HMAC-SHA256。
    Sha256,
    /// HMAC-SHA512。
    Sha512,
}

/// 2FA TOTP 账号脱敏视图（不包含 Base32 密钥明文）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpAccountView {
    /// 唯一 ID（UUID v4）。
    pub id: String,
    /// 签发方（如 `GitHub`、`AWS`）。
    pub issuer: String,
    /// 账号标识（如邮箱或用户名）。
    pub account: String,
    /// 摘要算法。
    pub algorithm: TotpAlgorithm,
    /// 动态口令位数（6 或 8）。
    pub digits: u8,
    /// 刷新周期（秒，常见 30）。
    pub period: u64,
    /// 创建时间（UTC）。
    pub created_at: DateTime<Utc>,
}

/// 保存或更新 2FA TOTP 账号输入载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTotpInput {
    /// 传入已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 签发方名称。
    pub issuer: String,
    /// 账号标识。
    pub account: String,
    /// Base32 编码密钥（更新时留空表示保留原密文）。
    pub secret_base32: String,
    /// 摘要算法。
    pub algorithm: TotpAlgorithm,
    /// 动态口令位数（仅允许 6 或 8）。
    pub digits: u8,
    /// 刷新周期（秒，允许 15..=120）。
    pub period: u64,
}

/// 实时生成的单个 2FA 动态口令快照（绝不含密钥明文）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpCodeSnapshot {
    /// 账号 ID。
    pub id: String,
    /// 签发方名称。
    pub issuer: String,
    /// 账号标识。
    pub account: String,
    /// 当前时间窗口动态口令（前导零保留）。
    pub code: String,
    /// 周期总秒数。
    pub period: u64,
    /// 当前周期剩余有效秒数。
    pub remaining_secs: u64,
    /// 口令位数。
    pub digits: u8,
    /// 摘要算法（供编辑已保存账号时回显原始算法，不含密钥明文）。
    #[serde(default)]
    pub algorithm: TotpAlgorithm,
}

/// 解析 `otpauth://totp/...` 二维码 URI 的结构化结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedOtpAuthUri {
    /// 签发方名称。
    pub issuer: String,
    /// 账号标识。
    pub account: String,
    /// 标准化 Base32 密钥（仅用于填入新增表单）。
    pub secret_base32: String,
    /// 摘要算法。
    pub algorithm: TotpAlgorithm,
    /// 动态口令位数。
    pub digits: u8,
    /// 刷新周期（秒）。
    pub period: u64,
}

/// JWT 离线解码结果（不进行远程公钥拉取或签名校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JwtDecodeResult {
    /// 解码后的 Header JSON。
    pub header: serde_json::Value,
    /// 解码后的 Payload JSON。
    pub payload: serde_json::Value,
    /// 原始 Base64URL 签名段。
    pub signature_b64: String,
    /// 算法字段（`alg`）。
    pub algorithm: Option<String>,
    /// 签发时间（RFC3339）。
    pub issued_at: Option<String>,
    /// 过期时间（RFC3339）。
    pub expires_at: Option<String>,
    /// 是否已过期（无 `exp` 字段时为 `None`）。
    pub expired: Option<bool>,
    /// 剩余或已过期的中文提示文本。
    pub remaining_hint: Option<String>,
}

/// 文本多算法哈希摘要结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashDigestResult {
    /// SHA-1 小写十六进制摘要。
    pub sha1: String,
    /// SHA-256 小写十六进制摘要。
    pub sha256: String,
    /// SHA-384 小写十六进制摘要。
    pub sha384: String,
    /// SHA-512 小写十六进制摘要。
    pub sha512: String,
    /// 输入 UTF-8 字节长度。
    pub byte_len: usize,
}

/// 随机强密码生成选项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordGenOptions {
    /// 单个密码长度（6..=128）。
    pub length: usize,
    /// 生成数量（1..=20）。
    pub count: usize,
    /// 包含大写字母。
    pub uppercase: bool,
    /// 包含小写字母。
    pub lowercase: bool,
    /// 包含数字。
    pub digits: bool,
    /// 包含特殊符号。
    pub symbols: bool,
}

/// TCP 端口连通性与 DNS 解析探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TcpProbeResult {
    /// 目标主机名或 IP。
    pub host: String,
    /// 目标端口号。
    pub port: u16,
    /// 是否建立 TCP 连接成功。
    pub reachable: bool,
    /// 探测耗时（毫秒）。
    pub elapsed_ms: u64,
    /// DNS 解析得到的 IP 地址列表。
    pub resolved_ips: Vec<String>,
    /// 中文探测状态说明。
    pub message: String,
}

// ===========================================================================
// Phase 2.2 Docker 容器与镜像运维共享模型
// ===========================================================================

/// 本地 Docker 引擎连接概览与资源统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerOverview {
    /// Docker 引擎当前是否可达。
    pub available: bool,
    /// 当前连接的端点描述（如 Named Pipe 或 Unix Socket）。
    pub endpoint: String,
    /// Docker 服务端版本号。
    pub server_version: String,
    /// 服务端操作系统信息。
    pub os_info: String,
    /// CPU 架构（如 `x86_64` / `aarch64`）。
    pub arch: String,
    /// 运行中容器数量。
    pub containers_running: u64,
    /// 已停止/其他状态容器数量。
    pub containers_stopped: u64,
    /// 本地镜像总数。
    pub images_count: u64,
    /// 状态说明信息。
    pub message: String,
}

/// 容器端口映射摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerPortMapping {
    /// 宿主机绑定 IP（可选）。
    pub ip: Option<String>,
    /// 容器内部端口。
    pub private_port: u16,
    /// 宿主机映射端口（未发布到宿主机时为 `None`）。
    pub public_port: Option<u16>,
    /// 传输协议（如 `tcp` / `udp`）。
    pub protocol: String,
}

/// Docker 容器列表摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerSummary {
    /// 完整容器 ID。
    pub id: String,
    /// 12 位短容器 ID。
    pub short_id: String,
    /// 规整后的容器名称（已去除前导 `/`）。
    pub name: String,
    /// 镜像名称或 ID。
    pub image: String,
    /// 容器状态（如 `running` / `exited`）。
    pub state: String,
    /// 可读运行状态描述（如 `Up 2 hours`）。
    pub status: String,
    /// 创建时间（Unix 秒）。
    pub created_ts: i64,
    /// 端口映射列表。
    pub ports: Vec<DockerPortMapping>,
    /// 挂载的网络名列表。
    pub networks: Vec<String>,
    /// 所属 Docker Compose 项目名（来自 `com.docker.compose.project` 标签，可选）。
    #[serde(default)]
    pub compose_project: Option<String>,
}

/// Docker 本地镜像摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerImageSummary {
    /// 完整镜像 ID。
    pub id: String,
    /// 12 位短镜像 ID。
    pub short_id: String,
    /// 镜像标签列表（无标签时为 `["<none>:<none>"]`）。
    pub repo_tags: Vec<String>,
    /// 镜像占用字节大小。
    pub size_bytes: i64,
    /// 创建时间（Unix 秒）。
    pub created_ts: i64,
    /// 引用该镜像的容器数量。
    pub containers: i64,
}

/// Docker 容器生命周期操作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DockerContainerAction {
    /// 启动容器（L1）。
    Start,
    /// 停止容器（L1）。
    Stop,
    /// 重启容器（L1）。
    Restart,
    /// 删除容器（L2，需手动输入容器名口令）。
    Remove,
}

/// 执行 Docker 容器操作输入参数（受 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerActionInput {
    /// 目标容器 ID。
    pub container_id: String,
    /// 目标容器名（用于风控口令与日志展示）。
    pub container_name: String,
    /// 操作类型。
    pub action: DockerContainerAction,
    /// 删除时是否强制移除（`-f`）。
    pub force: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 删除确认口令（须与容器名一致）。
    pub confirm_phrase: Option<String>,
}

/// 拉取 Docker 容器日志输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerLogsInput {
    /// 目标容器 ID。
    pub container_id: String,
    /// 拉取末尾行数（默认 200，上限 1000）。
    pub tail: usize,
    /// 是否包含 RFC3339 时间戳前缀。
    pub timestamps: bool,
}

/// Docker 容器日志返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerLogsResult {
    /// 目标容器 ID。
    pub container_id: String,
    /// 按行拆分后的日志文本。
    pub lines: Vec<String>,
    /// 是否因超过 512KB 安全上限被截断。
    pub truncated: bool,
    /// 拉取耗时（毫秒）。
    pub elapsed_ms: u64,
}

/// 删除 Docker 本地镜像输入参数（L2 高危风控，需输入镜像标签口令）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerRemoveImageInput {
    /// 目标镜像 ID 或引用。
    pub image_id: String,
    /// 镜像显示标签（用于 L2 确认口令校验）。
    pub image_tag: String,
    /// 是否强制删除（`-f`）。
    pub force: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（须与 `image_tag` 一致）。
    pub confirm_phrase: Option<String>,
}

// ===========================================================================
// 高并发 HTTP 压测引擎共享模型（Phase 2.3）
// ===========================================================================

/// HTTP 并发压测执行模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadTestMode {
    /// 按固定总请求数发压（上限 20,000）。
    TotalRequests,
    /// 按固定持续秒数发压（上限 60 秒）。
    DurationSecs,
}

/// 发起 HTTP 并发压测的输入参数（受 Rust 服务端风控与安全上限校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestInput {
    /// 压测任务名称（用于风控口令与报告标题）。
    pub name: String,
    /// HTTP 方法（GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS）。
    pub method: String,
    /// 目标完整 URL（仅支持 http / https）。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 发压模式（按总请求数或持续秒数）。
    pub mode: LoadTestMode,
    /// 并发虚拟用户数（VUs，安全范围 1..=200）。
    pub concurrency: u32,
    /// 目标总请求数（`TotalRequests` 模式下生效，默认 100，上限 20,000）。
    pub total_requests: Option<u32>,
    /// 持续发压秒数（`DurationSecs` 模式下生效，默认 10，上限 60）。
    pub duration_secs: Option<u32>,
    /// 递增预热秒数（默认 0，上限 15；持续模式下必须小于 `duration_secs`）。
    pub ramp_up_secs: Option<u32>,
    /// 单请求超时时间（毫秒，默认 10,000，裁剪范围 500..=60,000）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标识（PROD 环境一律升级为 L2 红线确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 延迟分布直方图单桶统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyBucket {
    /// 区间标签（例如 `1.20-3.40 ms`）。
    pub label: String,
    /// 落入该区间的样本数量。
    pub count: u64,
    /// 占总样本的百分比（0..=100）。
    pub ratio_pct: f64,
}

/// 压测按秒聚合的吞吐与延迟趋势点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestTimelinePoint {
    /// 相对起始时刻的秒序号（从 1 开始）。
    pub sec: u32,
    /// 该秒吞吐率（每秒请求数）。
    pub rps: f64,
    /// 该秒完成请求的平均延迟（毫秒）。
    pub avg_ms: f64,
    /// 该秒错误请求数量。
    pub errors: u64,
}

/// HTTP 状态码分布统计条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusCountEntry {
    /// HTTP 状态码。
    pub status: u16,
    /// 命中次数。
    pub count: u64,
}

/// HTTP 并发压测完整汇总结果与可导出报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestResult {
    /// 压测任务名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 实际并发虚拟用户数。
    pub concurrency: u32,
    /// 是否由用户中途手动停止。
    pub aborted: bool,
    /// 已完成总请求数。
    pub total_requests: u64,
    /// 成功请求数（HTTP 200..=399）。
    pub success_count: u64,
    /// 失败请求数（HTTP >= 400 或网络/超时异常）。
    pub error_count: u64,
    /// 其中网络/超时/连接异常次数。
    pub network_error_count: u64,
    /// 成功率百分比（0..=100）。
    pub success_rate_pct: f64,
    /// 压测总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 平均吞吐率（QPS / RPS）。
    pub qps: f64,
    /// 累计接收响应体字节数。
    pub total_bytes: u64,
    /// 平均响应延迟（毫秒）。
    pub avg_ms: f64,
    /// 最小响应延迟（毫秒）。
    pub min_ms: f64,
    /// 最大响应延迟（毫秒）。
    pub max_ms: f64,
    /// P50 中位数延迟（毫秒）。
    pub p50_ms: f64,
    /// P90 延迟（毫秒）。
    pub p90_ms: f64,
    /// P95 延迟（毫秒）。
    pub p95_ms: f64,
    /// P99 延迟（毫秒）。
    pub p99_ms: f64,
    /// 按状态码升序排列的分布明细。
    pub status_counts: Vec<StatusCountEntry>,
    /// 自适应延迟直方图分桶。
    pub latency_buckets: Vec<LatencyBucket>,
    /// 按秒聚合的吞吐与延迟曲线数据。
    pub timeline: Vec<LoadTestTimelinePoint>,
    /// 去重归并后的代表性错误样本（最多 10 条）。
    pub sample_errors: Vec<String>,
    /// 自动生成的中文 Markdown 压测报告全文。
    pub markdown_report: String,
}

// ===========================================================================
// 本地 MITM HTTPS 抓包与一键回放共享模型（Phase 2.4）
// ===========================================================================

/// 本地私有 MITM 根 CA 证书元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmCaInfo {
    /// 根证书 `.crt` 文件本地磁盘路径。
    pub cert_path: String,
    /// 冒号分隔的 SHA-256 证书指纹（大写十六进制）。
    pub fingerprint_sha256: String,
    /// 证书主体通用名（CN）。
    pub subject_cn: String,
    /// 生效起始时间（UTC 字符串）。
    pub not_before: String,
    /// 过期时间（UTC 字符串）。
    pub not_after: String,
    /// 根证书 PEM 文本（用于前端复制或下载）。
    pub cert_pem: String,
}

/// 启动本地 MITM 抓包代理的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmStartInput {
    /// 本地监听端口（固定绑定 `127.0.0.1`；传 `0` 可由系统分配空闲端口；否则须为 `1024..=65535`）。
    pub port: u16,
    /// 有界环形缓冲区最大保留条数（默认 500，裁剪范围 50..=2000）。
    pub max_entries: Option<usize>,
    /// 是否允许向上游本地开发自签名 HTTPS 服务发起转发（默认 `false`）。
    pub allow_insecure_upstream: bool,
    /// 是否显式接管当前用户系统代理（默认 `false`；退出或停止时自动还原备份）。
    #[serde(default)]
    pub set_system_proxy: bool,
}

/// 本地 MITM 抓包代理实时状态快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmProxyStatus {
    /// 当前是否正在监听抓包。
    pub running: bool,
    /// 实际监听地址（未启动时显示预设描述）。
    pub listen_addr: String,
    /// 实际监听端口（未启动时为 0）。
    pub port: u16,
    /// 当前缓冲区保留的捕获条目数量。
    pub captured_count: usize,
    /// 自上次清空以来累计处理的请求总数。
    pub total_seen: u64,
    /// 当前是否允许上游自签名 TLS 证书。
    pub allow_insecure_upstream: bool,
    /// 当前是否由 OxiHelm 接管了操作系统代理。
    #[serde(default)]
    pub system_proxy_active: bool,
    /// 关联的本地私有根 CA 证书信息。
    pub ca: MitmCaInfo,
}

/// MITM 捕获列表轻量元数据（不包含大体积 Body）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedHttpSummary {
    /// 唯一条目 ID（UUID v4）。
    pub id: String,
    /// 单调递增序号。
    pub seq: u64,
    /// 协议类型（`http` 或 `https`）。
    pub scheme: String,
    /// HTTP 方法（大写）。
    pub method: String,
    /// 目标主机（含非默认端口）。
    pub host: String,
    /// 请求路径与查询串。
    pub path: String,
    /// 完整请求 URL。
    pub url: String,
    /// 上游响应状态码（网络/转发异常时为 `0`）。
    pub status: u16,
    /// 上游往返耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 请求体字节长度。
    pub req_size_bytes: usize,
    /// 响应体字节长度。
    pub resp_size_bytes: usize,
    /// 响应 `Content-Type`（可选）。
    pub content_type: Option<String>,
    /// 上游转发失败原因（成功时为 `None`）。
    pub error: Option<String>,
    /// 捕获时间戳（UTC）。
    pub captured_at: DateTime<Utc>,
}

/// 单条捕获请求的完整明细（按需加载，用于检视与一键回放）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedHttpDetail {
    /// 轻量元数据摘要。
    pub summary: CapturedHttpSummary,
    /// 原始请求头列表。
    pub req_headers: Vec<HttpHeader>,
    /// 请求体预览文本（可选，上限 256KB）。
    pub req_body: Option<String>,
    /// 请求体是否因超出上限或二进制而被截断/占位。
    pub req_body_truncated: bool,
    /// 原始响应头列表。
    pub resp_headers: Vec<HttpHeader>,
    /// 响应体预览文本（可选，上限 256KB）。
    pub resp_body: Option<String>,
    /// 响应体是否因超出上限或二进制而被截断/占位。
    pub resp_body_truncated: bool,
    /// 响应体是否为合法 JSON。
    pub resp_is_json: bool,
}

/// MITM 捕获列表筛选条件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MitmListFilter {
    /// 关键词（忽略大小写匹配 URL / Host / Path）。
    pub query: Option<String>,
    /// HTTP 方法过滤（如 `GET` / `POST`）。
    pub method: Option<String>,
    /// 状态码分组过滤（`2xx` / `3xx` / `4xx` / `5xx` / `err`）。
    pub status_group: Option<String>,
    /// 返回条数上限（默认 200，上限 500）。
    pub limit: Option<usize>,
}

// ===========================================================================
// AI / 离线自动化测试用例生成与断言执行器共享模型（Phase 2.5）
// ===========================================================================

/// 自动化测试用例分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TestCaseCategory {
    /// 正向基准验证。
    Positive,
    /// 负向异常/鉴权校验。
    Negative,
    /// 边界空值/极值参数测试。
    Boundary,
    /// 安全防泄露与注入探测。
    Security,
}

/// 接口响应断言类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssertionKind {
    /// HTTP 状态码精确等于期望值（如 `200`）。
    StatusEquals,
    /// HTTP 状态码落在闭区间（如 `200..299`）。
    StatusInRange,
    /// 响应耗时小于指定毫秒数（如 `3000`）。
    ResponseTimeLtMs,
    /// 响应体包含指定子串。
    BodyContains,
    /// 响应体不包含指定子串。
    BodyNotContains,
    /// 指定响应头忽略大小写等于期望值（`target` 为头名）。
    HeaderEquals,
    /// JSON 路径取值精确等于期望值（`target` 为路径，如 `$.data.ok`）。
    JsonPathEquals,
    /// JSON 路径存在且非缺失（`target` 为路径）。
    JsonPathExists,
}

/// 单条断言规则定义。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAssertion {
    /// 断言类型。
    pub kind: AssertionKind,
    /// 断言目标键或路径（仅 Header / JsonPath 类断言需要）。
    pub target: Option<String>,
    /// 期望值文本表示。
    pub expected: String,
}

/// 单条可执行的 API 自动化测试用例。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiTestCase {
    /// 用例唯一 ID。
    pub id: String,
    /// 用例名称。
    pub name: String,
    /// 用例分类。
    pub category: TestCaseCategory,
    /// 用例说明。
    pub description: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 断言列表。
    pub assertions: Vec<TestAssertion>,
}

/// 生成测试用例输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTestCasesInput {
    /// 基准接口名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 请求头列表（AI 模式会自动脱敏敏感头）。
    pub headers: Vec<HttpHeader>,
    /// 请求体样本（可选）。
    pub body: Option<String>,
    /// 最近一次响应状态码样本（可选）。
    pub sample_response_status: Option<u16>,
    /// 最近一次响应体样本（可选）。
    pub sample_response_body: Option<String>,
    /// 是否使用已配置的 BYOK 大模型生成（`false` 时使用纯本地离线模板）。
    pub use_ai: bool,
}

/// 生成测试用例输出结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTestCasesResult {
    /// 生成来源（`ai` 或 `offline_template`）。
    pub source: String,
    /// 使用的模型名（离线模式为 `None`）。
    pub model: Option<String>,
    /// 生成的可执行测试用例集合。
    pub cases: Vec<ApiTestCase>,
    /// 提示或脱敏说明（可选）。
    pub notice: Option<String>,
}

/// 执行自动化测试套件输入参数（受 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTestSuiteInput {
    /// 套件名称（用于报告标题与 PROD 风控口令）。
    pub suite_name: String,
    /// 待执行测试用例集合（1..=50 条）。
    pub cases: Vec<ApiTestCase>,
    /// 单用例超时时间（毫秒）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标签（PROD 环境一律升级为 L2 红线确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 单条断言执行对比结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionOutcome {
    /// 原断言定义。
    pub assertion: TestAssertion,
    /// 是否通过。
    pub passed: bool,
    /// 实际观测值。
    pub actual: String,
    /// 中文判定说明。
    pub message: String,
}

/// 单条测试用例执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseRunResult {
    /// 用例 ID。
    pub case_id: String,
    /// 用例名称。
    pub case_name: String,
    /// 用例分类。
    pub category: TestCaseCategory,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 用例整体是否通过（无请求异常且全部断言通过）。
    pub passed: bool,
    /// HTTP 响应状态码（网络异常时为 0）。
    pub status: u16,
    /// 请求耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 网络/执行异常消息（可选）。
    pub error: Option<String>,
    /// 逐条断言结果明细。
    pub assertion_results: Vec<AssertionOutcome>,
    /// 响应体截断预览。
    pub response_preview: String,
}

/// 测试套件汇总报告结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSuiteRunResult {
    /// 套件名称。
    pub suite_name: String,
    /// 总用例数。
    pub total_cases: usize,
    /// 通过用例数。
    pub passed_cases: usize,
    /// 失败用例数。
    pub failed_cases: usize,
    /// 通过率百分比（0..=100）。
    pub pass_rate_pct: f64,
    /// 累计执行耗时（毫秒）。
    pub total_elapsed_ms: u64,
    /// 每条用例详细结果。
    pub results: Vec<TestCaseRunResult>,
    /// 自动生成的中文 Markdown 测试报告全文。
    pub markdown_report: String,
}

// ===========================================================================
// 本地软件服务管理与本机环境巡检共享模型（Phase 3.1）
// ===========================================================================

/// 本机已安装或待安装的开发运行时环境信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeInfo {
    /// 环境唯一标识（如 `rustc` / `node` / `docker`）。
    pub id: String,
    /// 显示名称（如 `Rust (rustc)`）。
    pub name: String,
    /// 分类（如 `语言工具链` / `容器平台` / `数据库客户端`）。
    pub category: String,
    /// 本机是否检测到可执行文件。
    pub installed: bool,
    /// 检测到的版本摘要文本。
    pub version: String,
    /// 可执行文件绝对路径（未检测到时为 `None`）。
    pub executable_path: Option<String>,
}

/// 内置快捷服务模板条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceTemplateItem {
    /// 模板唯一标识。
    pub id: String,
    /// 模板名称。
    pub name: String,
    /// 分类标签（如 `数据库` / `缓存` / `Web 服务`）。
    pub category: String,
    /// 模板用途说明。
    pub description: String,
    /// 默认暴露端口。
    pub default_port: u16,
    /// 部署方式（`docker` 或 `local_process`）。
    pub deploy_mode: String,
    /// Docker 一键启动参考命令（仅 `docker` 模式提供）。
    pub docker_command: Option<String>,
    /// 本地托管默认命令（仅 `local_process` 模式提供）。
    pub default_command: Option<String>,
    /// 本地托管默认启动参数。
    pub default_args: Vec<String>,
    /// 可自动注册到开发工作台的连接类型（数据库/缓存适用）。
    pub connect_kind: Option<ConnectionKind>,
    /// 自动建连默认用户名。
    pub default_username: Option<String>,
    /// 自动建连默认数据库名。
    pub default_database: Option<String>,
}

/// 托管本地服务环境变量键值对。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEnvVar {
    /// 变量名。
    pub key: String,
    /// 变量值。
    pub value: String,
}

/// 持久化于 `runtime_services.json` 的托管本地服务配置（不含数据库明文凭证）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedServiceConfig {
    /// 服务唯一 ID（UUID v4）。
    pub id: String,
    /// 服务名称（用于展示与 L2 删除口令校验）。
    pub name: String,
    /// 分类标签。
    pub category: String,
    /// 可执行命令路径或命令名。
    pub command: String,
    /// 启动参数列表。
    pub args: Vec<String>,
    /// 工作目录（可选）。
    pub working_dir: Option<String>,
    /// 关联监听端口（用于本地环回端口探测，可选）。
    pub port: Option<u16>,
    /// 环境变量列表。
    pub env_vars: Vec<ServiceEnvVar>,
    /// 备注说明。
    pub notes: Option<String>,
    /// 创建时间（UTC）。
    pub created_at: DateTime<Utc>,
    /// 最近更新时间（UTC）。
    pub updated_at: DateTime<Utc>,
}

/// 新增或更新托管本地服务的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveManagedServiceInput {
    /// 传入已有 ID 表示更新；为空则新建。
    pub id: Option<String>,
    /// 服务名称。
    pub name: String,
    /// 分类标签。
    pub category: String,
    /// 可执行命令。
    pub command: String,
    /// 启动参数列表。
    pub args: Vec<String>,
    /// 工作目录（可选）。
    pub working_dir: Option<String>,
    /// 监听端口（可选）。
    pub port: Option<u16>,
    /// 环境变量列表。
    pub env_vars: Vec<ServiceEnvVar>,
    /// 备注信息。
    pub notes: Option<String>,
}

/// 托管本地服务实时运行状态快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedServiceStatus {
    /// 服务配置详情。
    pub config: ManagedServiceConfig,
    /// 托管进程当前是否存活。
    pub running: bool,
    /// 进程 PID（未运行时为 `None`）。
    pub pid: Option<u32>,
    /// 本地环回端口当前是否可连通。
    pub port_open: bool,
    /// 本次启动时间（UTC，可选）。
    pub started_at: Option<DateTime<Utc>>,
    /// 最近一次进程退出码（可选）。
    pub last_exit_code: Option<i32>,
    /// 内存中缓存的日志行数。
    pub log_lines_count: usize,
}

/// 托管本地服务生命周期操作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeServiceAction {
    /// 启动服务（L1）。
    Start,
    /// 停止服务（L1）。
    Stop,
    /// 重启服务（L1）。
    Restart,
}

/// 执行托管服务启停重启的输入参数（受 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeServiceActionInput {
    /// 目标服务 ID。
    pub service_id: String,
    /// 操作类型。
    pub action: RuntimeServiceAction,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// 可选确认口令。
    pub confirm_phrase: Option<String>,
}

/// 删除托管本地服务配置输入参数（L2 高危，需输入服务名称口令解锁）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeleteServiceInput {
    /// 目标服务 ID。
    pub service_id: String,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（须与服务名称一致）。
    pub confirm_phrase: Option<String>,
}

/// 托管本地服务日志返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeServiceLogsResult {
    /// 目标服务 ID。
    pub service_id: String,
    /// 日志行集合（最新在末尾）。
    pub lines: Vec<String>,
    /// 是否因超过 500 行有界缓冲或 tail 上限发生裁剪。
    pub truncated: bool,
}

/// 从服务模板一键注册加密连接至开发工作台的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterServiceConnectionInput {
    /// 连接显示名称。
    pub name: String,
    /// 连接类型（`mysql` / `postgres` / `redis` / `sqlite`）。
    pub kind: ConnectionKind,
    /// 主机地址（通常为 `127.0.0.1`）。
    pub host: String,
    /// 服务端口。
    pub port: u16,
    /// 用户名（可选）。
    pub username: Option<String>,
    /// 默认库名（可选）。
    pub database: Option<String>,
    /// 密码凭证（将经 AES-256-GCM 加密写入保险库）。
    pub password: Option<String>,
}

/// 软件包可选安装版本选项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareVersionOption {
    /// 显示版本号（如 `v24.22.0`）。
    pub version: String,
    /// 中文标签说明（如 `24.22.0（最新）`）。
    pub label: String,
    /// 传给包管理器的精确版本参数（可选）。
    pub package_version: Option<String>,
    /// 该版本是否已安装在受管目录中。
    #[serde(default)]
    pub installed: bool,
    /// 该版本实际安装目录路径（如存在）。
    #[serde(default)]
    pub install_path: Option<String>,
}

/// 本地软件与服务目录条目（含实时探测状态）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareCatalogItem {
    /// 唯一软件 ID。
    pub id: String,
    /// 显示名称。
    pub name: String,
    /// 所属分类（6 大分类之一）。
    pub category: String,
    /// 简洁中文描述。
    pub description: String,
    /// 官方主页 HTTPS 地址。
    pub homepage: String,
    /// 类型：`server` 或 `runtime`。
    pub kind: String,
    /// 目录推荐最新版本。
    pub latest_version: String,
    /// 本机是否已检测到安装。
    pub installed: bool,
    /// 本机实际检测到的版本号。
    pub installed_version: Option<String>,
    /// 本机检测到的可执行文件绝对路径。
    pub executable_path: Option<String>,
    /// 是否正在由 OxiHelm 托管运行。
    pub running: bool,
    /// 关联的托管本地服务 ID（如存在）。
    pub managed_service_id: Option<String>,
    /// 服务默认监听端口（可选）。
    pub default_port: Option<u16>,
    /// 若可注册到开发工作台，对应连接类型。
    pub connect_kind: Option<ConnectionKind>,
    /// 是否支持在线编辑配置文件。
    pub has_config: bool,
    /// 受控配置文件路径提示（可选）。
    pub config_path_hint: Option<String>,
    /// 本机包管理器安装命令预览。
    pub install_command_preview: String,
    /// 安装模式：`portable`（直链下载解压到选定目录）/ `package_manager`（npm / uv 全局安装）/ `manual`（官网或 Docker 指引）。
    #[serde(default)]
    pub install_mode: String,
    /// 可选 Docker 一键部署命令。
    pub docker_command: Option<String>,
    /// 可选版本清单。
    pub available_versions: Vec<SoftwareVersionOption>,
    /// 当前通过 OxiHelm 设为默认全局 PATH 的版本号（仅语言运行时）。
    #[serde(default)]
    pub active_version: Option<String>,
    /// 是否支持一键自动冷初始化并启动本地托管服务。
    #[serde(default)]
    pub quick_service_supported: bool,
}

/// 本地软件默认安装目录信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareInstallDirInfo {
    /// 当前生效的安装目录。
    pub install_dir: String,
    /// 内置默认安装目录。
    pub default_install_dir: String,
    /// 目录当前是否已存在。
    pub exists: bool,
}

/// 触发软件包安装输入参数（须经风控确认）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareInstallInput {
    /// 目标软件白名单 ID。
    pub software_id: String,
    /// 可选指定版本号。
    pub version: Option<String>,
    /// 用户指定的安装目标目录（可选，留空使用 `<默认根目录>/<id>/<version>`）。
    #[serde(default)]
    pub install_path: Option<String>,
    /// 是否同时将该安装目录的上级目录设为所有软件的默认安装根目录。
    #[serde(default)]
    pub set_parent_as_default: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// 可选确认口令。
    pub confirm_phrase: Option<String>,
}

/// 软件包安装执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareInstallResult {
    /// 目标软件 ID。
    pub software_id: String,
    /// 是否成功完成安装。
    pub ok: bool,
    /// 实际执行或建议的安装命令。
    pub command: String,
    /// 命令输出日志或指引说明。
    pub output: String,
    /// 面向用户的中文结果摘要。
    pub message: String,
}

/// 受控本地软件配置文件内容。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareConfigFile {
    /// 目标软件 ID。
    pub software_id: String,
    /// 配置文件绝对路径。
    pub file_path: String,
    /// 磁盘文件是否已存在。
    pub exists: bool,
    /// 文件文本内容（不存在时为默认模板）。
    pub content: String,
    /// 默认模板内容（用于「恢复默认」）。
    #[serde(default)]
    pub default_content: String,
    /// 语法标识（如 `ini` / `json` / `toml` / `yaml` / `xml`）。
    pub language: String,
}

/// 本地软件运行日志与错误日志输出。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareLogsResult {
    /// 目标软件 ID。
    pub software_id: String,
    /// 受控日志目录绝对路径。
    pub log_dir: String,
    /// 运行日志行列表。
    pub stdout_lines: Vec<String>,
    /// 错误日志行列表。
    pub stderr_lines: Vec<String>,
}

/// 后台非阻塞软件下载/安装任务实时状态快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareInstallTaskState {
    /// 目标软件白名单 ID。
    pub software_id: String,
    /// 软件显示名称。
    pub software_name: String,
    /// 目标版本号。
    pub version: String,
    /// 阶段：`downloading` / `extracting` / `installing` / `completed` / `failed` / `cancelled`。
    pub phase: String,
    /// 已下载字节数。
    pub downloaded_bytes: u64,
    /// 总字节数（未知时为 0）。
    pub total_bytes: u64,
    /// 当前瞬时下载速率（字节/秒）。
    pub speed_bps: u64,
    /// 面向用户的中文状态摘要。
    pub message: String,
    /// 目标安装目录路径（可选）。
    pub install_path: Option<String>,
    /// 实际下载链接或安装命令。
    pub command: String,
    /// 安装输出或错误详情。
    pub output: String,
    /// 状态更新时间戳（毫秒）。
    pub updated_at_ms: i64,
}

// ===========================================================================
// E2EE 加密保险库备份/恢复（.oxhvault）与内置 MCP Server 共享模型（Phase 3.3）
// ===========================================================================

/// `.oxhvault` 加密备份导入模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultImportMode {
    /// 合并导入：按 ID 覆盖或新增，保留本机其他现有记录。
    Merge,
    /// 覆盖恢复：事务性清空现有连接/请求/AI/2FA 记录后全量导入（保留本机主密码）。
    Replace,
}

/// 导出 E2EE `.oxhvault` 加密备份文件的返回摘要与内容。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportResult {
    /// 完整的 `.oxhvault` JSON 密文信封文本（绝不含明文凭证）。
    pub bundle_json: String,
    /// 导出时间（UTC）。
    pub exported_at: DateTime<Utc>,
    /// 导出的连接配置数量。
    pub connections_count: usize,
    /// 导出的 HTTP API 请求数量。
    pub http_requests_count: usize,
    /// 导出的 2FA TOTP 账号数量。
    pub totp_count: usize,
    /// 是否包含已配置的 BYOK AI 参数。
    pub has_ai_config: bool,
}

/// 导入 E2EE `.oxhvault` 加密备份的输入参数（受服务端 L1/L2 风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultImportInput {
    /// `.oxhvault` JSON 密文信封文本。
    pub bundle_json: String,
    /// 导出时设置的独立备份加密口令。
    pub backup_password: String,
    /// 导入模式（`merge` 为 L1，`replace` 为 L2 需输入口令 `REPLACE_VAULT`）。
    pub mode: VaultImportMode,
    /// 用户是否已完成风控确认。
    pub confirmed: bool,
    /// L2 覆盖恢复确认口令（须为 `REPLACE_VAULT`）。
    pub confirm_phrase: Option<String>,
}

/// 导入 `.oxhvault` 备份后的统计结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultImportResult {
    /// 本次执行的导入模式。
    pub mode: VaultImportMode,
    /// 成功导入的连接数量。
    pub connections_imported: usize,
    /// 成功导入的 HTTP 请求数量。
    pub http_requests_imported: usize,
    /// 成功导入的 2FA TOTP 数量。
    pub totp_imported: usize,
    /// 是否导入了 AI 配置。
    pub ai_config_imported: bool,
}

/// 单个内置 MCP 工具的元数据摘要（供设置页展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolBrief {
    /// 工具标识符。
    pub name: String,
    /// 中文能力说明。
    pub description: String,
    /// 在默认只读安全模式下是否直接放行。
    pub read_only: bool,
}

/// 内置本地 stdio MCP Server 接入配置信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientConfigInfo {
    /// MCP 服务二进制名称（`oxihelm-mcp`）。
    pub binary_name: String,
    /// 当前绑定的本地保险库数据目录。
    pub data_dir: String,
    /// 默认是否运行于只读安全模式。
    pub default_read_only: bool,
    /// 可直接粘贴至 Claude Desktop / Cursor / Antigravity 的 `mcpServers` JSON 片段。
    pub config_json: String,
    /// 已注册的全部 MCP 工具清单。
    pub tools: Vec<McpToolBrief>,
}

// ===========================================================================
// 主密码轮换与本地安全审计日志共享模型（Phase 3.4）
// ===========================================================================

/// 修改保险库主密码的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangePasswordInput {
    /// 当前主密码（服务端重新派生校验，防未授权修改）。
    pub old_password: String,
    /// 新主密码（至少 6 位，且不可与原主密码相同）。
    pub new_password: String,
}

/// 本地安全审计日志条目（敏感参数已完成脱敏，仅解锁状态下可读）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogEntry {
    /// 自增日志 ID。
    pub id: i64,
    /// 记录时间（UTC）。
    pub timestamp: DateTime<Utc>,
    /// 操作领域（如 `sql` / `shell` / `redis` / `http` / `vault`）。
    pub domain: String,
    /// 目标名称（如连接名、容器名、`REPLACE_VAULT`）。
    pub target: String,
    /// 命中的风控等级。
    pub risk_level: RiskLevel,
    /// 脱敏且截断至最多 200 字符的命令摘要。
    pub command_preview: String,
    /// 是否放行执行（`false` 表示被风控拦截）。
    pub allowed: bool,
    /// 结果说明信息。
    pub message: String,
}

// ===========================================================================
// 日常办公工具箱扩展模型（微信多开 / 临时 2FA 计算 / 网络检测与测速）
// ===========================================================================

/// 本机微信安装路径与运行实例状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatStatusInfo {
    /// 检测到的微信主程序路径（`Weixin.exe` 或 `WeChat.exe`）。
    pub installed_path: Option<String>,
    /// 当前运行中的微信进程数量。
    pub running_count: u32,
    /// 当前运行中的微信进程路径列表（去重）。
    pub running_paths: Vec<String>,
    /// 识别状态中文提示。
    pub detected_hint: String,
}

/// 一键多开微信请求参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatLaunchInput {
    /// 微信主程序完整路径。
    pub exe_path: String,
    /// 目标多开数量（1~10）。
    pub count: u32,
    /// 是否先关闭已运行的微信进程再重新多开（为 true 时强制经 L1 风控确认）。
    pub close_existing_first: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// 预留确认口令字段。
    pub confirm_phrase: Option<String>,
}

/// 微信多开或全部关闭操作结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatActionResult {
    /// 新拉起的实例数量。
    pub launched_count: u32,
    /// 关闭的旧实例数量。
    pub closed_count: u32,
    /// 结果说明消息。
    pub message: String,
}

/// 临时 2FA 密钥实时计算结果（仅内存计算，不落盘）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEphemeralResult {
    /// 规范化后的大写 Base32 密钥。
    pub secret_base32: String,
    /// 签发方名称。
    pub issuer: String,
    /// 账号标识。
    pub account: String,
    /// 摘要算法。
    pub algorithm: TotpAlgorithm,
    /// 动态口令位数（6 或 8）。
    pub digits: u8,
    /// 刷新周期（秒）。
    pub period: u64,
    /// 当前周期动态口令。
    pub code: String,
    /// 当前窗口剩余秒数。
    pub remaining_secs: u64,
    /// 供前端纯离线渲染二维码的标准 `otpauth://totp/...` URI。
    pub otpauth_uri: String,
}

/// 当前出口 IP 与纯净度估算结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkEgressInfo {
    /// 出口公网 IP。
    pub ip: String,
    /// 国家/地区。
    pub country: String,
    /// 省/州。
    pub region: String,
    /// 城市。
    pub city: String,
    /// 运营商或组织名。
    pub isp: String,
    /// ASN 自治域编号与名称。
    pub asn: String,
    /// 线路类型（如 `住宅/宽带` / `机房/托管` / `移动网络`）。
    pub line_type: String,
    /// 是否疑似原生 IP（无法判定时为 `None`）。
    pub is_native_ip: Option<bool>,
    /// 是否疑似共享/代理/机房出口（无法判定时为 `None`）。
    pub is_shared: Option<bool>,
    /// 风险估算分值（0~100，越低越纯净）。
    pub risk_score: u8,
    /// 风险档位标签（如 `极度纯净` / `纯净` / `中性`）。
    pub risk_label: String,
    /// 检测时间戳（毫秒）。
    pub checked_at_ms: u64,
}

/// 单个地区或目标节点的延迟检测记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkLatencyNode {
    /// 所属区域分组（`本机` / `国内` / `港澳台` / `海外`）。
    pub region: String,
    /// 节点名称。
    pub label: String,
    /// 探测目标（IP:Port 或主机名）。
    pub target: String,
    /// 是否连通。
    pub reachable: bool,
    /// 往返或握手延迟（毫秒）。
    pub latency_ms: Option<u64>,
    /// 状态说明。
    pub message: String,
}

/// 网络综合诊断结果（DNS + ICMP Ping + 目标端口 + 多地参考延迟）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDiagnoseResult {
    /// 规范化后的目标主机或 IP。
    pub target: String,
    /// 用户指定的公网端口（未填写时默认探测 80/443）。
    pub port: Option<u16>,
    /// DNS 解析得到的 IP 列表。
    pub resolved_ips: Vec<String>,
    /// Ping 成功次数。
    pub ping_success_count: u32,
    /// Ping 总探测次数。
    pub ping_total_count: u32,
    /// 国内参考节点平均延迟（毫秒）。
    pub domestic_avg_ms: Option<u64>,
    /// 海外参考节点平均延迟（毫秒）。
    pub overseas_avg_ms: Option<u64>,
    /// 中文综合诊断结论。
    pub summary: String,
    /// 结论级别（`ok` / `warn` / `error`）。
    pub level: String,
    /// 各区域检测节点明细。
    pub nodes: Vec<NetworkLatencyNode>,
}

/// 网页 TTFB 与下载耗时测速结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpSpeedTestResult {
    /// 实际请求的完整 URL。
    pub url: String,
    /// HTTP 响应状态码。
    pub status: u16,
    /// 首字节时间 TTFB（毫秒）。
    pub ttfb_ms: u64,
    /// 完整读取响应体耗时（毫秒，最多采样 2 MB）。
    pub total_ms: u64,
    /// 采样读取到的字节数。
    pub size_bytes: usize,
    /// 测速摘要说明。
    pub message: String,
}

/// URL 请求计时分析返回的单条响应头。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlTimingHeader {
    /// 响应头名称。
    pub key: String,
    /// 响应头值。
    pub value: String,
}

/// URL 请求分阶段计时分析结果（DNS / TCP / TTFB / 下载 / 总耗时）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlTimingResult {
    /// 规范化后的请求 URL。
    pub url: String,
    /// 跟随重定向后的最终 URL。
    pub final_url: String,
    /// HTTP 响应状态码。
    pub status: u16,
    /// HTTP 协议版本（如 `HTTP/1.1` / `HTTP/2.0`）。
    pub http_version: String,
    /// DNS 解析得到的 IP 列表。
    pub resolved_ips: Vec<String>,
    /// DNS 解析耗时（毫秒）。
    pub dns_ms: u64,
    /// TCP 建连耗时（毫秒）。
    pub tcp_ms: Option<u64>,
    /// 首字节时间 TTFB（毫秒）。
    pub ttfb_ms: u64,
    /// 响应体下载耗时（毫秒，最多采样 2 MB）。
    pub download_ms: u64,
    /// 总耗时（毫秒）。
    pub total_ms: u64,
    /// 采样读取到的字节数。
    pub size_bytes: usize,
    /// Content-Type 响应头值。
    pub content_type: Option<String>,
    /// 关键响应头（最多 20 条）。
    pub headers: Vec<UrlTimingHeader>,
    /// 摘要说明。
    pub message: String,
}

// ===========================================================================
// 运维工作台扩展模型（网站部署 / SSL 证书 / 网页监控 / 内网穿透）
// ===========================================================================

/// 远端 Web 服务器站点配置摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSiteEntry {
    /// 站点标识名称（通常取配置文件名）。
    pub name: String,
    /// Web 服务器类型（`nginx` / `caddy`）。
    pub server_type: String,
    /// 远端配置文件路径。
    pub config_path: String,
    /// 绑定的域名列表。
    pub domains: Vec<String>,
    /// 监听端口列表。
    pub listen_ports: Vec<String>,
    /// 静态根目录或反向代理目标地址。
    pub root_or_proxy: String,
    /// 是否已启用 SSL/TLS。
    pub ssl_enabled: bool,
    /// 是否处于启用状态。
    pub enabled: bool,
}

/// 远端网站部署环境与站点总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSitesOverview {
    /// 检测到的 Web 服务器名称（如 `nginx` / `caddy` / `未安装`）。
    pub web_server: String,
    /// 服务是否正在运行。
    pub service_active: bool,
    /// 已解析到的站点列表。
    pub sites: Vec<RemoteSiteEntry>,
    /// 状态说明信息。
    pub message: String,
}

/// 一键发布站点请求参数（强制经 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploySiteInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 站点标识名（仅允许字母/数字/`-`/`_`/`.`）。
    pub site_name: String,
    /// 绑定域名（多个以空格分隔）。
    pub domain: String,
    /// 部署模式：`static`（静态站点）或 `proxy`（反向代理）。
    pub mode: String,
    /// 远端站点根目录（如 `/var/www/demo`）。
    pub root_path: String,
    /// 反向代理目标（`mode = "proxy"` 时必填，如 `http://127.0.0.1:3000`）。
    pub proxy_target: Option<String>,
    /// 可选本地构建命令（如 `pnpm build`）。
    pub local_build_cmd: Option<String>,
    /// 可选本地构建产物目录（如 `D:\app\dist`）。
    pub local_dist_dir: Option<String>,
    /// 写入配置后是否校验并重载 Nginx。
    pub reload_after: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（生产环境为连接名）。
    pub confirm_phrase: Option<String>,
}

/// 站点发布执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploySiteResult {
    /// 是否全部成功。
    pub ok: bool,
    /// 生成的远端配置文件路径。
    pub config_path: String,
    /// 通过 SFTP 上传的文件数。
    pub uploaded_files: usize,
    /// 分步骤执行日志。
    pub steps: Vec<String>,
    /// 结果摘要说明。
    pub message: String,
}

/// SSL/TLS 证书信息详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SslCertInfo {
    /// 主域名。
    pub domain: String,
    /// 证书 Subject。
    pub subject: String,
    /// 颁发机构 Issuer。
    pub issuer: String,
    /// SAN 备用域名列表。
    pub san_domains: Vec<String>,
    /// 生效起始时间（UTC 字符串）。
    pub not_before: String,
    /// 过期时间（UTC 字符串）。
    pub not_after: String,
    /// 距离过期剩余天数（负值表示已过期）。
    pub days_remaining: i64,
    /// 状态（`valid` / `expiring` / `expired` / `error`）。
    pub status: String,
    /// 数据来源（`remote_file` / `live_tls`）。
    pub source: String,
    /// 远端证书路径（来源为 `remote_file` 时有值）。
    pub cert_path: Option<String>,
    /// 摘要提示信息。
    pub message: String,
}

/// 远端 SSL 证书申请或续期参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSslCertInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 目标域名（仅续期时可传空）。
    pub domain: String,
    /// 申请 Let's Encrypt 证书通知邮箱（可选）。
    pub email: Option<String>,
    /// Webroot 校验目录（为空时使用 `--nginx` 模式）。
    pub webroot: Option<String>,
    /// 为 `true` 时执行 `certbot renew`。
    pub renew_only: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（生产环境为连接名）。
    pub confirm_phrase: Option<String>,
}

/// 远端 SSL 证书申请/续期结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSslCertResult {
    /// 是否执行成功。
    pub ok: bool,
    /// 实际执行的远端命令。
    pub command: String,
    /// 输出日志文本。
    pub output: String,
    /// 中文结果摘要。
    pub message: String,
}

/// 网页监控告警通知通道类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonitorChannelKind {
    /// 飞书自定义机器人 Webhook。
    Feishu,
    /// 通用自定义 JSON Webhook。
    Webhook,
}

/// 已保存的网页监控通知通道。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorNotifyChannel {
    /// 通道唯一 ID。
    pub id: String,
    /// 通道显示名称。
    pub name: String,
    /// 通道类型（飞书 / 自定义 Webhook）。
    pub kind: MonitorChannelKind,
    /// Webhook 地址。
    pub webhook_url: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 新增或更新通知通道输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMonitorChannelInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 通道名称。
    pub name: String,
    /// 通道类型。
    pub kind: MonitorChannelKind,
    /// Webhook URL。
    pub webhook_url: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 单次网页可用性检测记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorCheckRecord {
    /// 检测时间（RFC 3339）。
    pub checked_at: String,
    /// 是否判定正常。
    pub ok: bool,
    /// HTTP 状态码。
    pub status_code: Option<u16>,
    /// 响应耗时（毫秒）。
    pub latency_ms: u64,
    /// 状态说明。
    pub message: String,
}

/// 单个网页监控任务视图。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebMonitorTask {
    /// 任务 ID。
    pub id: String,
    /// 显示名称。
    pub name: String,
    /// 监控目标 URL。
    pub url: String,
    /// 检查间隔（秒）。
    pub interval_secs: u64,
    /// 单次超时（秒）。
    pub timeout_secs: u64,
    /// 连续失败多少次触发告警。
    pub fail_threshold: u32,
    /// 可选页面关键字校验。
    pub keyword: Option<String>,
    /// 关联通知通道 ID 列表。
    pub channel_ids: Vec<String>,
    /// 是否启用。
    pub enabled: bool,
    /// 当前状态（`unknown` / `up` / `down`）。
    pub status: String,
    /// 当前连续失败次数。
    pub consecutive_failures: u32,
    /// 最近一次状态码。
    pub last_status_code: Option<u16>,
    /// 最近一次耗时（毫秒）。
    pub last_latency_ms: Option<u64>,
    /// 最近一次检测时间。
    pub last_checked_at: Option<String>,
    /// 最近一次检测消息。
    pub last_message: Option<String>,
    /// 最近记录可用率百分比（0~100）。
    pub uptime_percent: f32,
    /// 最近 20 条检测历史。
    pub history: Vec<MonitorCheckRecord>,
}

/// 新增或更新网页监控任务输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebMonitorInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 名称。
    pub name: String,
    /// URL 地址。
    pub url: String,
    /// 间隔（秒）。
    pub interval_secs: u64,
    /// 超时（秒）。
    pub timeout_secs: u64,
    /// 连续失败阈值。
    pub fail_threshold: u32,
    /// 可选页面关键字。
    pub keyword: Option<String>,
    /// 绑定通知通道 ID 列表。
    pub channel_ids: Vec<String>,
    /// 是否启用。
    pub enabled: bool,
}

/// 网页监控全局快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebMonitorSnapshot {
    /// 正常任务数。
    pub up_count: usize,
    /// 异常任务数。
    pub down_count: usize,
    /// 总任务数。
    pub total_count: usize,
    /// 任务列表。
    pub tasks: Vec<WebMonitorTask>,
    /// 通知通道列表。
    pub channels: Vec<MonitorNotifyChannel>,
}

/// 内网穿透后端类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelProviderKind {
    /// Cloudflare Quick Tunnel（免登录生成临时 HTTPS 域名）。
    Cloudflare,
    /// SSH 反向端口转发隧道。
    SshReverse,
    /// 国内 cpolar 内网穿透客户端（兼容旧配置别名 `frpc`）。
    #[serde(alias = "frpc")]
    Cpolar,
}

/// 持久化内网穿透配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelConfig {
    /// 唯一 ID。
    pub id: String,
    /// 连接名称。
    pub name: String,
    /// 穿透引擎类型。
    pub provider: TunnelProviderKind,
    /// 本地端口（1~65535）。
    pub local_port: u16,
    /// 子域名前缀（cpolar 固定二级子域名或展示标识用）。
    pub subdomain: Option<String>,
    /// SSH 反向隧道目标（如 `root@1.2.3.4`）。
    pub ssh_target: Option<String>,
    /// SSH 反向隧道远端端口。
    pub remote_port: Option<u16>,
    /// cpolar 线路区域（如 `cn_top`、`cn`、`cn_vip`、`hk`、`us`；兼容旧字段 `frpServer`）。
    #[serde(default, alias = "frpServer")]
    pub cpolar_region: Option<String>,
    /// cpolar Authtoken（可选，留空复用本机已登录凭证；兼容旧字段 `frpToken`）。
    #[serde(default, alias = "frpToken")]
    pub cpolar_token: Option<String>,
    /// 是否自动启动。
    pub auto_start: bool,
}

/// 新增或更新内网穿透配置输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveIntranetTunnelInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 名称。
    pub name: String,
    /// 穿透引擎类型。
    pub provider: TunnelProviderKind,
    /// 本地端口。
    pub local_port: u16,
    /// 子域名前缀（可选）。
    pub subdomain: Option<String>,
    /// SSH 反向隧道目标（可选）。
    pub ssh_target: Option<String>,
    /// 远端端口（可选）。
    pub remote_port: Option<u16>,
    /// cpolar 线路区域（可选，默认 `cn_top`；兼容旧字段 `frpServer`）。
    #[serde(default, alias = "frpServer")]
    pub cpolar_region: Option<String>,
    /// cpolar Authtoken（可选；兼容旧字段 `frpToken`）。
    #[serde(default, alias = "frpToken")]
    pub cpolar_token: Option<String>,
    /// 保存后是否立即启动。
    pub start_immediately: bool,
}

/// 单个内网穿透连接实时状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelStatus {
    /// 持久化配置。
    pub config: IntranetTunnelConfig,
    /// 状态（`stopped` / `starting` / `running` / `error`）。
    pub status: String,
    /// 托管子进程 PID。
    pub pid: Option<u32>,
    /// 已分配或推导的公网访问地址。
    pub public_url: Option<String>,
    /// 最近错误信息。
    pub last_error: Option<String>,
    /// 最近输出日志尾部。
    pub logs_tail: Vec<String>,
}

/// 本机穿透 CLI 工具可用性状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelToolAvailability {
    /// 是否检测到 `cloudflared`。
    pub cloudflared: bool,
    /// 是否检测到 `ssh`。
    pub ssh: bool,
    /// 是否检测到国内内网穿透工具 `cpolar`。
    pub cpolar: bool,
}

/// 内网穿透模块总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelOverview {
    /// 穿透连接状态列表。
    pub tunnels: Vec<IntranetTunnelStatus>,
    /// 本机底层 CLI 工具可用性。
    pub tools: TunnelToolAvailability,
}
