use crate::connection::ConnectionKind;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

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
