//! OxiHelm 核心应用编排层（Headless Core）。
//!
//! 本层不包含任何窗口或 UI 依赖，可同时服务于 Tauri 2 桌面端、CLI（`oxh`）与 MCP Server。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use oxihelm_ai::assess_command_risk;
use oxihelm_types::{
    ActionDomain, AppOverview, ConnectionSummary, DbQueryInput, DbQueryResult, DbSchemaTree,
    DbTestResult, EnvironmentTag, HttpRequestInput, HttpResponseResult, ModuleCapability, OxiError,
    OxiResult, RedisCommandInput, RedisCommandResult, RedisKeyDetail, RedisKeyEntry,
    RedisScanInput, RiskAssessInput, RiskAssessment, RiskLevel, SaveConnectionInput,
    SaveHttpRequestInput, SavedHttpRequest, VaultStatus,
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

    // -----------------------------------------------------------------------
    // 数据库（SQLite / MySQL / Redis）与服务端强制风控闭环
    // -----------------------------------------------------------------------

    /// 内部读取连接信息与已解密凭证（不跨 IPC 返回明文密码）。
    fn load_conn_with_secret(
        &self,
        connection_id: &str,
    ) -> OxiResult<(ConnectionSummary, Option<String>)> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.get_connection_with_secret(connection_id)
    }

    /// 服务端强制风控守卫：绝不信任前端单方面放行，确保 L1/L2 未授权无法穿透执行。
    fn enforce_risk_guard(
        &self,
        domain: ActionDomain,
        command: &str,
        env: EnvironmentTag,
        target_name: &str,
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<()> {
        let assessment = assess_command_risk(&RiskAssessInput {
            domain,
            command: command.to_string(),
            env,
            target_name: target_name.to_string(),
        });

        match assessment.level {
            RiskLevel::L0ReadOnly => Ok(()),
            RiskLevel::L1WriteChange => {
                if !confirmed {
                    return Err(OxiError::RiskBlocked(format!(
                        "需要二次确认：{}",
                        assessment.summary
                    )));
                }
                Ok(())
            }
            RiskLevel::L2Destructive => {
                if !confirmed {
                    return Err(OxiError::RiskBlocked(format!(
                        "高危红线拦截：{}",
                        assessment.summary
                    )));
                }
                let expected = assessment.required_confirm_phrase.unwrap_or_default();
                let actual = confirm_phrase.map(str::trim).unwrap_or_default();
                if actual != expected {
                    return Err(OxiError::RiskBlocked(format!(
                        "高危确认口令不匹配，请输入 `{expected}` 后重试"
                    )));
                }
                Ok(())
            }
        }
    }

    /// 测试数据库或 Redis 连通性。
    pub async fn db_test_connection(&self, connection_id: &str) -> OxiResult<DbTestResult> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_db::test_connection(&conn, secret.as_deref()).await
    }

    /// 读取关系型数据库 Schema 对象树。
    pub async fn db_schema_tree(&self, connection_id: &str) -> OxiResult<DbSchemaTree> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_db::fetch_schema_tree(&conn, secret.as_deref()).await
    }

    /// 执行 SQL 语句（强制经 Rust 服务端风控校验）。
    pub async fn db_execute_query(&self, input: DbQueryInput) -> OxiResult<DbQueryResult> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &input.sql,
            conn.env,
            &conn.name,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_db::execute_sql(
            &conn,
            secret.as_deref(),
            input.database.as_deref(),
            &input.sql,
        )
        .await
    }

    /// 扫描 Redis 键空间。
    pub async fn redis_scan_keys(&self, input: RedisScanInput) -> OxiResult<Vec<RedisKeyEntry>> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        oxihelm_db::redis_scan_keys(&conn, secret.as_deref(), &input.pattern, input.count).await
    }

    /// 读取 Redis 键详情。
    pub async fn redis_key_detail(
        &self,
        connection_id: &str,
        key: &str,
    ) -> OxiResult<RedisKeyDetail> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_db::redis_get_key_detail(&conn, secret.as_deref(), key).await
    }

    /// 执行 Redis 原生命令（强制经 Rust 服务端风控校验）。
    pub async fn redis_execute_command(
        &self,
        input: RedisCommandInput,
    ) -> OxiResult<RedisCommandResult> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &input.command,
            conn.env,
            &conn.name,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_db::redis_execute_command(&conn, secret.as_deref(), &input.command).await
    }

    // -----------------------------------------------------------------------
    // HTTP API 调试、cURL 导入导出与加密请求集合
    // -----------------------------------------------------------------------

    /// 发送真实 HTTP 请求（非只读或生产环境请求强制经过风控校验）。
    pub async fn http_send_request(
        &self,
        input: HttpRequestInput,
    ) -> OxiResult<HttpResponseResult> {
        let pseudo_cmd = format!(
            "{} {}",
            input.method.trim().to_uppercase(),
            input.url.trim()
        );
        let target = if input.name.trim().is_empty() {
            input.url.trim()
        } else {
            input.name.trim()
        };
        self.enforce_risk_guard(
            ActionDomain::Http,
            &pseudo_cmd,
            input.env,
            target,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_test::send_request(&input).await
    }

    /// 解析 cURL 文本为结构化 HTTP 请求。
    pub fn http_parse_curl(&self, raw: &str) -> OxiResult<HttpRequestInput> {
        oxihelm_test::parse_curl(raw)
    }

    /// 将 HTTP 请求导出为标准 cURL 命令。
    pub fn http_export_curl(&self, input: &HttpRequestInput) -> String {
        oxihelm_test::export_curl(input)
    }

    /// 列出所有加密保存的 HTTP API 请求。
    pub fn list_http_requests(&self) -> OxiResult<Vec<SavedHttpRequest>> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.list_http_requests()
    }

    /// 保存 HTTP API 请求（请求头与请求体经 AES-256-GCM 加密）。
    pub fn save_http_request(&self, input: SaveHttpRequestInput) -> OxiResult<SavedHttpRequest> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.save_http_request(input)
    }

    /// 删除已保存的 HTTP API 请求。
    pub fn delete_http_request(&self, id: &str) -> OxiResult<()> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.delete_http_request(id)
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
            phase: "Phase 1.1".to_string(),
            ready: true,
            description: format!(
                "已接入 {} 种高频引擎（MySQL / SQLite / Redis）连通探测、对象树、SQL 与键空间执行",
                db_count
            ),
        },
        ModuleCapability {
            id: "ops-ssh".to_string(),
            name: "运维中枢（SSH & SFTP）".to_string(),
            phase: "Phase 1.2".to_string(),
            ready: false,
            description: "基于 russh 的多标签分屏终端、并排 SFTP 传输与本地端口转发".to_string(),
        },
        ModuleCapability {
            id: "test-api".to_string(),
            name: "测试实验室（HTTP API & cURL）".to_string(),
            phase: "Phase 1.1".to_string(),
            ready: true,
            description: "已接入真实 HTTP 请求执行、cURL 导入导出与加密集合，后续叠加抓包与压测"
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

    #[tokio::test]
    async fn test_core_sqlite_and_risk_guard_enforcement() {
        let dir = std::env::temp_dir().join(format!(
            "oxihelm_core_guard_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let target_db = dir.join("demo.sqlite");

        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize("GuardPass#2026").unwrap();
        let conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: "本地演示 SQLite".to_string(),
                kind: ConnectionKind::Sqlite,
                env: EnvironmentTag::Dev,
                host: target_db.to_string_lossy().to_string(),
                port: 0,
                username: None,
                database: None,
                color: None,
                notes: None,
                secret_payload: None,
            })
            .unwrap();

        // 建表与插入（L1：未确认必须被服务端拦截）
        let blocked_create = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: None,
                sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);".to_string(),
                confirmed: false,
                confirm_phrase: None,
            })
            .await;
        assert!(matches!(blocked_create, Err(OxiError::RiskBlocked(_))));

        // 确认后成功建表与插入
        core.db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('rust'), ('helm');"
                .to_string(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap();

        // L0 只读查询无需确认即可直出
        let rows = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: None,
                sql: "SELECT name FROM items ORDER BY id ASC".to_string(),
                confirmed: false,
                confirm_phrase: None,
            })
            .await
            .unwrap();
        assert_eq!(rows.rows.len(), 2);

        // L2 无 WHERE DELETE：即使 confirmed=true，未输入准确确认词也必须被拦
        let blocked_del = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: None,
                sql: "DELETE FROM items".to_string(),
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
            })
            .await;
        assert!(matches!(blocked_del, Err(OxiError::RiskBlocked(_))));

        // 输入正确连接名口令后放行执行
        let deleted = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: None,
                sql: "DELETE FROM items".to_string(),
                confirmed: true,
                confirm_phrase: Some("本地演示 SQLite".to_string()),
            })
            .await
            .unwrap();
        assert_eq!(deleted.affected_rows, 2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
