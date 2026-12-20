//! OxiHelm 远程运维引擎契约（Phase 1 接入 russh / russh-sftp / portable-pty）。

use serde::{Deserialize, Serialize};

/// 远程 SFTP 文件条目元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileEntry {
    /// 文件或目录名称。
    pub name: String,
    /// 绝对路径。
    pub path: String,
    /// 是否为目录。
    pub is_dir: bool,
    /// 字节大小。
    pub size: u64,
    /// Unix 权限位（如 `0o755`）。
    pub permissions: u32,
}

/// SSH 端口转发规则模型（默认仅绑定本地回环地址防公网暴露）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardRule {
    /// 规则唯一标识。
    pub id: String,
    /// 本地监听地址，默认 `127.0.0.1`。
    pub bind_addr: String,
    /// 本地端口。
    pub local_port: u16,
    /// 远端目标主机。
    pub remote_host: String,
    /// 远端目标端口。
    pub remote_port: u16,
}
