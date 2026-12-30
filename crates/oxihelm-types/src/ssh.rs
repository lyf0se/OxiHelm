use serde::{Deserialize, Serialize};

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
