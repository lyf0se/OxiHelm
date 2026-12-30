use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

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
