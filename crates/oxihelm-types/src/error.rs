//! 统一结果类型别名与错误契约。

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
