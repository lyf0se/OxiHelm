//! 保险库状态 / 解锁 / 锁定与全局概览编排（自 `lib.rs` 拆出，避免核心根文件膨胀）。

use oxihelm_types::{AppOverview, OxiError, OxiResult, VaultStatus};

use crate::OxiHelmCore;

impl OxiHelmCore {
    /// 获取全局状态概览与各阶段模块就绪情况。
    pub fn overview(&self) -> OxiResult<AppOverview> {
        let vault = self.vault_status()?;
        Ok(AppOverview {
            app_name: "OxiHelm（锈舵）".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            vault,
            modules: crate::default_module_capabilities(),
        })
    }

    /// 查询保险库当前状态。
    pub fn vault_status(&self) -> OxiResult<VaultStatus> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.status()
    }

    /// 初始化主密码。
    pub fn vault_initialize(&self, master_password: &str) -> OxiResult<VaultStatus> {
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.initialize(master_password)
    }

    /// 解锁保险库。
    pub fn vault_unlock(&self, master_password: &str) -> OxiResult<VaultStatus> {
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.unlock(master_password)
    }

    /// 锁定保险库并立即擦除内存主密钥与全部已认证连接池。
    pub fn vault_lock(&self) -> OxiResult<VaultStatus> {
        oxihelm_db::pool::clear_all_pools();
        oxihelm_db::session_cleanup::reclaim_all_db_sessions();
        oxihelm_ops::forward::clear_all_forwards();
        oxihelm_ops::auth::clear_ssh_pool();
        self.ssh_sessions.close_all_now();
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.lock()
    }
}
