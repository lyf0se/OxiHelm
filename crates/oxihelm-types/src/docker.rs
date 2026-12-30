use serde::{Deserialize, Serialize};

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
