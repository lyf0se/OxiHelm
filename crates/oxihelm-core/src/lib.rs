//! OxiHelm 核心应用编排层（Headless Core）。
//!
//! 本层不包含任何窗口或 UI 依赖，可同时服务于 Tauri 2 桌面端、CLI（`oxh`）与 MCP Server。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use oxihelm_ai::assess_command_risk;
use oxihelm_types::{
    AppOverview, ConnectionSummary, ModuleCapability, OxiError, OxiResult, RiskAssessInput,
    RiskAssessment, SaveConnectionInput, VaultStatus,
};
use oxihelm_vault::VaultStore;

/// OxiHelm 应用核心实例，持有受互斥锁保护的本地加密保险库。
pub struct OxiHelmCore {
    vault: Mutex<VaultStore>,
}

impl OxiHelmCore {
    /// 使用系统默认本地数据目录（优先支持便携模式 `./oxihelm-data`）初始化内核。
    pub fn open_default() -> OxiResult<Self> {
        let data_dir = resolve_default_data_dir();
        Self::open_at(data_dir)
    }

    /// 在指定目录打开或创建 OxiHelm 内核实例。
    pub fn open_at(data_dir: impl AsRef<Path>) -> OxiResult<Self> {
        let store = VaultStore::open(data_dir)?;
        Ok(Self {
            vault: Mutex::new(store),
        })
    }

    /// 获取全局状态概览与各阶段模块就绪情况。
    pub fn overview(&self) -> OxiResult<AppOverview> {
        let vault = self.vault_status()?;
        Ok(AppOverview {
            app_name: "OxiHelm（锈舵）".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            vault,
            modules: default_module_capabilities(),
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

    /// 锁定保险库并立即擦除内存主密钥。
    pub fn vault_lock(&self) -> OxiResult<VaultStatus> {
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.lock()
    }

    /// 列出所有已保存的连接摘要。
    pub fn list_connections(&self) -> OxiResult<Vec<ConnectionSummary>> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.list_connections()
    }

    /// 新建或更新连接（敏感凭证自动加密落盘）。
    pub fn save_connection(&self, input: SaveConnectionInput) -> OxiResult<ConnectionSummary> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.save_connection(input)
    }

    /// 删除指定连接。
    pub fn delete_connection(&self, connection_id: &str) -> OxiResult<()> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.delete_connection(connection_id)
    }

    /// 对待执行的 SQL / Shell / Redis / HTTP 命令进行本地三级风控预检。
    pub fn assess_risk(&self, input: RiskAssessInput) -> RiskAssessment {
        assess_command_risk(&input)
    }
}

/// 决定本地数据目录：若可执行文件或工作目录旁存在 `oxihelm-data` 则启用便携模式，
/// 否则使用系统标准应用数据目录。
fn resolve_default_data_dir() -> PathBuf {
    let portable = PathBuf::from("oxihelm-data");
    if portable.exists() {
        return portable;
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("OxiHelm")
}

/// 生成各阶段模块能力清单，供首页与路线图看板展示。
fn default_module_capabilities() -> Vec<ModuleCapability> {
    let db_count = oxihelm_db::supported_engines().len();
    vec![
        ModuleCapability {
            id: "vault".to_string(),
            name: "零知识加密保险库".to_string(),
            phase: "Phase 0".to_string(),
            ready: true,
            description: "Argon2id + AES-256-GCM 本地加密 SQLite 存储，内存密钥自动擦除"
                .to_string(),
        },
        ModuleCapability {
            id: "ai-guard".to_string(),
            name: "AI 三级风控护栏".to_string(),
            phase: "Phase 0".to_string(),
            ready: true,
            description: "基于 SQL AST 与 Shell 规则实现 L0 只读 / L1 变更确认 / L2 红线拦截"
                .to_string(),
        },
        ModuleCapability {
            id: "dev-db".to_string(),
            name: "开发工作台（数据库 & Redis）".to_string(),
            phase: "Phase 1".to_string(),
            ready: false,
            description: format!(
                "首期支持 {} 种高频引擎（MySQL / SQLite / Redis）对象树、表编辑与自然语言 SQL",
                db_count
            ),
        },
        ModuleCapability {
            id: "ops-ssh".to_string(),
            name: "运维中枢（SSH & SFTP）".to_string(),
            phase: "Phase 1".to_string(),
            ready: false,
            description: "基于 russh 的多标签分屏终端、并排 SFTP 传输与本地端口转发".to_string(),
        },
        ModuleCapability {
            id: "test-api".to_string(),
            name: "测试实验室（HTTP API & 抓包压测）".to_string(),
            phase: "Phase 1/2".to_string(),
            ready: false,
            description: "cURL 导入导出、Git 友好集合，后续接入 MITM 抓包与高并发压测引擎"
                .to_string(),
        },
        ModuleCapability {
            id: "runtime".to_string(),
            name: "本地软件服务与工具箱".to_string(),
            phase: "Phase 2/3".to_string(),
            ready: false,
            description: "端口查杀、2FA、多版本本地服务管理、CLI 与内置 MCP Server".to_string(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ActionDomain, ConnectionKind, EnvironmentTag, RiskLevel};

    #[test]
    fn test_core_end_to_end_flow() {
        let dir = std::env::temp_dir().join(format!("oxihelm_core_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let core = OxiHelmCore::open_at(&dir).unwrap();
        let overview = core.overview().unwrap();
        assert!(!overview.vault.initialized);

        core.vault_initialize("CorePass#2026").unwrap();
        let conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: "本地开发 Redis".to_string(),
                kind: ConnectionKind::Redis,
                env: EnvironmentTag::Dev,
                host: "127.0.0.1".to_string(),
                port: 6379,
                username: None,
                database: Some("0".to_string()),
                color: Some("#E06C3A".to_string()),
                notes: None,
                secret_payload: Some("redis-pass".to_string()),
            })
            .unwrap();
        assert_eq!(core.list_connections().unwrap().len(), 1);

        let risk = core.assess_risk(RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "DROP TABLE users".to_string(),
            env: EnvironmentTag::Dev,
            target_name: conn.name.clone(),
        });
        assert_eq!(risk.level, RiskLevel::L2Destructive);

        core.vault_lock().unwrap();
        assert!(!core.vault_status().unwrap().unlocked);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
