//! 连接配置、环境标签与安全保险库状态模型。

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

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
    /// ClickHouse 列式分析数据库（HTTP JSONCompact 协议）。
    Clickhouse,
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

/// 数据库与缓存 TLS/SSL 传输加密模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbSslMode {
    /// 关闭 TLS，明文直连。
    Disabled,
    /// 优先 TLS，服务端不支持时自动降级明文（默认）。
    Preferred,
    /// 强制 TLS（允许自签名证书与 SSH 隧道回环域名差异）。
    Required,
    /// 强制 TLS 并严格校验系统信任 CA 与证书主机名。
    VerifyCa,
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

/// 连接配置公开信息（不含密码与 SSH 私钥；可能包含用户配置的 TLS PEM，严禁输出到日志或审计）。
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
    /// 可选关联的 SSH 跳板机连接 ID（数据库/Redis 通过 SSH 隧道本地端口转发直连）。
    #[serde(default)]
    pub ssh_tunnel_connection_id: Option<String>,
    /// 可选数据库/Redis TLS 加密模式（为空时等效 `Preferred`）。
    #[serde(default)]
    pub ssl_mode: Option<DbSslMode>,
    /// 连接级只读开关（服务端强制拒绝所有非 L0 操作，不可被前端确认绕过）。
    #[serde(default)]
    pub read_only: bool,
    /// 自定义 TLS 根 CA 证书 PEM（留空使用系统信任证书；严禁写入日志或审计）。
    #[serde(default)]
    pub ssl_ca_pem: Option<String>,
    /// 自定义 mTLS 客户端证书 PEM（可选，需与 `ssl_key_pem` 同时配置）。
    #[serde(default)]
    pub ssl_cert_pem: Option<String>,
    /// 自定义 mTLS 客户端 PKCS#8 私钥 PEM（可选，严禁写入日志或审计）。
    /// 仅内核建连内部解密使用：任何 IPC / MCP 序列化输出均跳过该字段。
    #[serde(default, skip_serializing)]
    pub ssl_key_pem: Option<String>,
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
    /// 可选关联的 SSH 跳板机连接 ID。
    #[serde(default)]
    pub ssh_tunnel_connection_id: Option<String>,
    /// 可选数据库/Redis TLS 加密模式。
    #[serde(default)]
    pub ssl_mode: Option<DbSslMode>,
    /// 是否开启连接级只读模式（服务端强制拒绝所有非 L0 操作）。
    #[serde(default)]
    pub read_only: bool,
    /// 自定义 TLS 根 CA 证书 PEM（留空使用系统信任证书；严禁写入日志或审计）。
    #[serde(default)]
    pub ssl_ca_pem: Option<String>,
    /// 自定义 mTLS 客户端证书 PEM（可选，需与 `ssl_key_pem` 同时配置）。
    #[serde(default)]
    pub ssl_cert_pem: Option<String>,
    /// 自定义 mTLS 客户端 PKCS#8 私钥 PEM（可选，严禁写入日志或审计）。
    #[serde(default)]
    pub ssl_key_pem: Option<String>,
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
