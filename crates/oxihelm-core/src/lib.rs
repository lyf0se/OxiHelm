//! OxiHelm 核心应用编排层（Headless Core）。
//!
//! 本层不包含任何窗口或 UI 依赖，可同时服务于 Tauri 2 桌面端、CLI（`oxh`）与 MCP Server。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use oxihelm_ai::{
    assess_command_risk, chat_completion, chat_completion_stream, generate_ai_test_cases,
    test_provider_connection,
};
use oxihelm_ops::{SshSessionManager, TunnelManager, WebMonitorManager};
use oxihelm_runtime::{RuntimeServiceManager, SoftwareInstallManager};
use oxihelm_test::MitmProxyManager;
mod backup_scheduler;
mod excel_admin;
mod mongo_admin;
mod multi_query;
use oxihelm_types::{
    ActionDomain, AiChatInput, AiChatReply, AiConfigView, AppOverview, AuditLogEntry,
    CapturedHttpDetail, CapturedHttpSummary, ConnectionKind, ConnectionSummary, DbBatchTxInput,
    DbBatchTxResult, DbBulkColumnsResult, DbDataPreviewInput, DbDataPreviewResult, DbDatabaseNode,
    DbDumpSqlInput, DbDumpSqlResult, DbExplainInput, DbExplainResult, DbImportDataInput,
    DbImportDataResult, DbImportSqlInput, DbImportSqlResult, DbKillSessionInput,
    DbKillSessionResult, DbQueryInput, DbQueryResult, DbSchemaTree, DbSessionListResult,
    DbSqlIoProgress, DbTableNode, DbTableStructure, DbTestResult, DeploySiteInput,
    DeploySiteResult, DockerContainerAction, DockerContainerActionInput, DockerContainerLogsInput,
    DockerContainerLogsResult, DockerContainerSummary, DockerImageSummary, DockerOverview,
    DockerRemoveImageInput, EnvironmentTag, GenerateTestCasesInput, GenerateTestCasesResult,
    HashDigestResult, HostMetricsSnapshot, HttpRequestInput, HttpResponseResult,
    HttpSpeedTestResult, IntranetTunnelOverview, IssueSslCertInput, IssueSslCertResult,
    JwtDecodeResult, KillProcessInput, KillProcessResult, LoadTestInput, LoadTestResult,
    LocalDataQueryInput, LocalDataSessionInfo, LocalRuntimeInfo, ManagedServiceConfig,
    ManagedServiceStatus, McpClientConfigInfo, McpToolBrief, MitmCaInfo, MitmListFilter,
    MitmProxyStatus, MitmStartInput, ModuleCapability, MongoDeleteDocInput, MongoInsertDocInput,
    MongoMutationResult, MongoQueryInput, MongoQueryResult, MongoUpdateDocInput,
    NetworkDiagnoseResult, NetworkEgressInfo, OxiError, OxiResult, ParsedOtpAuthUri,
    PasswordGenOptions, PortProcessInfo, RedisCommandInput, RedisCommandResult,
    RedisDeleteKeyInput, RedisKeyDetail, RedisKeyEntry, RedisSaveKeyInput, RedisScanInput,
    RegisterServiceConnectionInput, RemoteSitesOverview, RiskAssessInput, RiskAssessment,
    RiskLevel, RunTestSuiteInput, RuntimeDeleteServiceInput, RuntimeServiceAction,
    RuntimeServiceActionInput, RuntimeServiceLogsResult, SaveAiConfigInput, SaveConnectionInput,
    SaveHttpRequestInput, SaveIntranetTunnelInput, SaveManagedServiceInput,
    SaveMonitorChannelInput, SaveTotpInput, SaveWebMonitorInput, SavedHttpRequest,
    ServiceTemplateItem, SftpChmodInput, SftpDeleteInput, SftpListResult, SftpRenameInput,
    SftpWriteTextInput, SoftwareCatalogItem, SoftwareConfigFile, SoftwareInstallDirInfo,
    SoftwareInstallInput, SoftwareInstallResult, SoftwareInstallTaskState, SoftwareLogsResult,
    SshExecInput, SshExecResult, SshTerminalOpened, SshTestResult, SslCertInfo, TcpProbeResult,
    TestSuiteRunResult, TotpAccountView, TotpCodeSnapshot, TotpEphemeralResult, UrlTimingResult,
    VaultChangePasswordInput, VaultExportResult, VaultImportInput, VaultImportMode,
    VaultImportResult, VaultStatus, WebMonitorSnapshot, WechatActionResult, WechatLaunchInput,
    WechatStatusInfo,
};
use oxihelm_vault::VaultStore;

/// AI 对话脱敏上下文聚合结构。
struct PreparedAiChatContext {
    cfg: AiConfigView,
    key: Option<String>,
    target_env: EnvironmentTag,
    target_name: String,
    ctx_summary: Option<String>,
}
/// 活跃压测任务 RAII 槽位守卫，保证任意退出路径都会释放并发槽位。
struct ActiveLoadTestGuard {
    slot: Arc<Mutex<Option<tokio::sync::watch::Sender<bool>>>>,
}
impl Drop for ActiveLoadTestGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.slot.lock() {
            *guard = None;
        }
    }
}

/// 活跃批量事务防重入 RAII 守卫，防止同一连接重复点击触发并发事务写冲突。
struct ActiveBatchTxGuard {
    set: Arc<Mutex<HashSet<String>>>,
    conn_id: String,
}

impl Drop for ActiveBatchTxGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.set.lock() {
            guard.remove(&self.conn_id);
        }
    }
}

/// OxiHelm 应用核心实例，持有受互斥锁保护的本地加密保险库、SSH 交互会话池、压测取消通道、MITM 抓包代理与本地托管服务管理器。
pub struct OxiHelmCore {
    data_dir: PathBuf,
    vault: Mutex<VaultStore>,
    ssh_sessions: SshSessionManager,
    load_test_cancel: Arc<Mutex<Option<tokio::sync::watch::Sender<bool>>>>,
    active_batch_tx: Arc<Mutex<HashSet<String>>>,
    sql_io_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    mitm_proxy: MitmProxyManager,
    runtime_manager: RuntimeServiceManager,
    software_installer: SoftwareInstallManager,
    web_monitor: WebMonitorManager,
    tunnel_manager: TunnelManager,
}

impl OxiHelmCore {
    /// 使用系统默认本地数据目录（优先支持便携模式 `./oxihelm-data`）初始化内核。
    pub fn open_default() -> OxiResult<Self> {
        let data_dir = resolve_default_data_dir();
        Self::open_at(data_dir)
    }

    /// 在指定目录打开或创建 OxiHelm 内核实例。
    pub fn open_at(data_dir: impl AsRef<Path>) -> OxiResult<Self> {
        let dir_buf = data_dir.as_ref().to_path_buf();
        let store = VaultStore::open(&dir_buf)?;
        Ok(Self {
            data_dir: dir_buf.clone(),
            vault: Mutex::new(store),
            ssh_sessions: SshSessionManager::new(),
            load_test_cancel: Arc::new(Mutex::new(None)),
            active_batch_tx: Arc::new(Mutex::new(HashSet::new())),
            sql_io_cancels: Arc::new(Mutex::new(HashMap::new())),
            mitm_proxy: MitmProxyManager::new(dir_buf.clone()),
            runtime_manager: RuntimeServiceManager::new(dir_buf.clone()),
            software_installer: SoftwareInstallManager::new(),
            web_monitor: WebMonitorManager::new(dir_buf.clone()),
            tunnel_manager: TunnelManager::new(dir_buf),
        })
    }

    /// 应用退出前显式回收全部子系统资源（压测任务、MITM 代理、托管服务、内网穿透、SSH/DB/Redis 连接池）。
    pub fn shutdown_all(&self) {
        if let Ok(mut slot) = self.load_test_cancel.lock() {
            if let Some(tx) = slot.take() {
                let _ = tx.send(true);
            }
        }
        let _ = self.mitm_proxy.stop();
        self.runtime_manager.stop_all_services();
        self.tunnel_manager.stop_all_tunnels();
        self.ssh_sessions.close_all_now();
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            for (_, flag) in guard.drain() {
                flag.store(true, Ordering::SeqCst);
            }
        }
        oxihelm_db::query_cancel::cancel_all_queries();
        oxihelm_db::pool::clear_all_pools();
        oxihelm_ops::forward::clear_all_forwards();
        oxihelm_ops::auth::clear_ssh_pool();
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

    /// 锁定保险库并立即擦除内存主密钥与全部已认证连接池。
    pub fn vault_lock(&self) -> OxiResult<VaultStatus> {
        oxihelm_db::pool::clear_all_pools();
        oxihelm_ops::forward::clear_all_forwards();
        oxihelm_ops::auth::clear_ssh_pool();
        self.ssh_sessions.close_all_now();
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.lock()
    }

    /// 使用独立备份口令导出 E2EE `.oxhvault` 加密备份信封。
    pub fn vault_export_bundle(&self, backup_password: &str) -> OxiResult<VaultExportResult> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        let exported = guard.export_encrypted_bundle(backup_password)?;
        let _ = guard.append_audit_log(
            "vault",
            "EXPORT_OXHVAULT",
            RiskLevel::L1WriteChange,
            "vault export .oxhvault",
            true,
            "已导出 E2EE 加密备份信封",
        );
        Ok(exported)
    }

    /// 原子轮换保险库主密码（事务性重加密全部凭证，绝不记录密码明文）。
    pub fn vault_change_password(&self, input: VaultChangePasswordInput) -> OxiResult<VaultStatus> {
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        let status = guard.change_master_password(&input.old_password, &input.new_password)?;
        let _ = guard.append_audit_log(
            "vault",
            "MASTER_PASSWORD",
            RiskLevel::L2Destructive,
            "vault passwd",
            true,
            "主密码已原子轮换并完成全表重加密",
        );
        Ok(status)
    }

    /// 查询本地脱敏安全审计日志（仅解锁态可读）。
    pub fn audit_list_logs(&self, limit: usize) -> OxiResult<Vec<AuditLogEntry>> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.list_audit_logs(limit)
    }

    /// 内部静默记录安全审计日志（不阻断主业务流程）。
    fn record_audit(
        &self,
        domain: ActionDomain,
        target: &str,
        risk_level: RiskLevel,
        command: &str,
        allowed: bool,
        message: &str,
    ) {
        let domain_str = match domain {
            ActionDomain::Sql => "sql",
            ActionDomain::Shell => "shell",
            ActionDomain::Redis => "redis",
            ActionDomain::Http => "http",
        };
        if let Ok(guard) = self.vault.lock() {
            let _ =
                guard.append_audit_log(domain_str, target, risk_level, command, allowed, message);
        }
    }

    /// 导入 `.oxhvault` 加密备份（强制经服务端风控：Merge 为 L1，Replace 为 L2 须口令 `REPLACE_VAULT`）。
    pub fn vault_import_bundle(&self, input: VaultImportInput) -> OxiResult<VaultImportResult> {
        let pseudo_cmd = match input.mode {
            VaultImportMode::Merge => "vault import merge",
            VaultImportMode::Replace => "vault import replace",
        };
        self.enforce_risk_guard(
            ActionDomain::Shell,
            pseudo_cmd,
            EnvironmentTag::Dev,
            "REPLACE_VAULT",
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.import_encrypted_bundle(&input.bundle_json, &input.backup_password, input.mode)
    }

    /// 生成可直接粘贴到外部 AI 工具（Claude Desktop / Cursor / Antigravity）的本地 MCP Server 配置。
    pub fn mcp_client_config(&self) -> OxiResult<McpClientConfigInfo> {
        let status = self.vault_status()?;
        let data_dir = status.data_dir;
        let config_json = serde_json::to_string_pretty(&serde_json::json!({
            "mcpServers": {
                "oxihelm": {
                    "command": "oxihelm-mcp",
                    "args": ["--data-dir", data_dir],
                    "env": {
                        "OXIHELM_VAULT_PASSWORD": "<替换为你的保险库主密码>"
                    }
                }
            }
        }))
        .map_err(|e| OxiError::Execution(format!("生成 MCP 配置 JSON 失败: {e}")))?;

        let tools = vec![
            McpToolBrief {
                name: "oxihelm_overview".to_string(),
                description: "查询 OxiHelm 版本、保险库状态与模块就绪清单".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_assess_risk".to_string(),
                description: "本地评估 SQL / Shell / Redis / HTTP 操作三级风险等级".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_list_connections".to_string(),
                description: "列出已保存连接摘要（绝不返回密码或私钥）".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_db_schema".to_string(),
                description: "读取关系型数据库 Schema 对象树".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_db_query".to_string(),
                description: "执行 SQL 查询（默认只读模式仅放行 L0 查询）".to_string(),
                read_only: false,
            },
            McpToolBrief {
                name: "oxihelm_redis_scan".to_string(),
                description: "扫描 Redis 键空间元数据".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_redis_exec".to_string(),
                description: "执行 Redis 原生命令（写命令受风控守卫约束）".to_string(),
                read_only: false,
            },
            McpToolBrief {
                name: "oxihelm_ssh_metrics".to_string(),
                description: "无代理采集远端主机资源指标".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_ssh_exec".to_string(),
                description: "执行远端 Shell 命令（写与高危命令受守卫约束）".to_string(),
                read_only: false,
            },
            McpToolBrief {
                name: "oxihelm_http_request".to_string(),
                description: "发送 HTTP/HTTPS 请求（GET/HEAD/OPTIONS 默认放行）".to_string(),
                read_only: false,
            },
            McpToolBrief {
                name: "oxihelm_test_run_suite".to_string(),
                description: "生成并执行接口自动化测试套件与断言报告".to_string(),
                read_only: false,
            },
            McpToolBrief {
                name: "oxihelm_docker_overview_and_ps".to_string(),
                description: "查看本地 Docker 引擎概览与容器列表".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_docker_logs".to_string(),
                description: "拉取指定 Docker 容器末尾只读日志".to_string(),
                read_only: true,
            },
            McpToolBrief {
                name: "oxihelm_runtime_environments".to_string(),
                description: "巡检本机 12 类常见开发运行环境版本".to_string(),
                read_only: true,
            },
        ];

        Ok(McpClientConfigInfo {
            binary_name: "oxihelm-mcp".to_string(),
            data_dir,
            default_read_only: true,
            config_json,
            tools,
        })
    }

    /// 列出所有已保存的连接摘要。
    pub fn list_connections(&self) -> OxiResult<Vec<ConnectionSummary>> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.list_connections()
    }

    /// 新建或更新连接（敏感凭证自动加密落盘，并淘汰旧连接复用池）。
    pub fn save_connection(&self, input: SaveConnectionInput) -> OxiResult<ConnectionSummary> {
        let saved = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.save_connection(input)?
        };
        oxihelm_db::pool::invalidate_connection(&saved.id);
        oxihelm_ops::forward::invalidate_forward_for_ssh(&saved.id);
        oxihelm_ops::auth::invalidate_ssh_pool(&saved.id);
        Ok(saved)
    }

    /// 删除指定连接并清理关联的复用连接池。
    pub fn delete_connection(&self, connection_id: &str) -> OxiResult<()> {
        oxihelm_db::pool::invalidate_connection(connection_id);
        oxihelm_ops::forward::invalidate_forward_for_ssh(connection_id);
        oxihelm_ops::auth::invalidate_ssh_pool(connection_id);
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
    pub(crate) fn load_conn_with_secret(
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
    fn ensure_connection_writable(&self, connection_id: &str) -> OxiResult<()> {
        let conn = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?
            .get_connection_summary(connection_id)?;
        if conn.read_only {
            return Err(OxiError::RiskBlocked(
                "该连接已开启只读模式，禁止写入或 DDL 操作".to_string(),
            ));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enforce_risk_guard(
        &self,
        domain: ActionDomain,
        command: &str,
        env: EnvironmentTag,
        target_name: &str,
        connection_id: Option<&str>,
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<()> {
        let assessment = assess_command_risk(&RiskAssessInput {
            domain,
            command: command.to_string(),
            env,
            target_name: target_name.to_string(),
        });

        if assessment.level != RiskLevel::L0ReadOnly {
            if let Some(conn_id) = connection_id {
                if let Err(err) = self.ensure_connection_writable(conn_id) {
                    let msg = match &err {
                        OxiError::RiskBlocked(m) => m.clone(),
                        _ => "该连接已开启只读模式，禁止写入或 DDL 操作".to_string(),
                    };
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(err);
                }
            }
        }

        match assessment.level {
            RiskLevel::L0ReadOnly => Ok(()),
            RiskLevel::L1WriteChange => {
                if !confirmed {
                    let msg = format!("需要二次确认：{}", assessment.summary);
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                self.record_audit(
                    domain,
                    target_name,
                    assessment.level,
                    command,
                    true,
                    "已二次确认放行",
                );
                Ok(())
            }
            RiskLevel::L2Destructive => {
                if !confirmed {
                    let msg = format!("高危红线拦截：{}", assessment.summary);
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                let expected = assessment.required_confirm_phrase.unwrap_or_default();
                let actual = confirm_phrase.map(str::trim).unwrap_or_default();
                if actual != expected {
                    let msg = format!("高危确认口令不匹配，请输入 `{expected}` 后重试");
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                self.record_audit(
                    domain,
                    target_name,
                    assessment.level,
                    command,
                    true,
                    "高危口令校验通过放行",
                );
                Ok(())
            }
        }
    }

    /// 若数据库/缓存连接关联了 SSH 跳板机，则建立本地回环转发并返回重写后的有效连接信息。
    pub(crate) async fn resolve_tunneled_db_conn(
        &self,
        mut conn: ConnectionSummary,
    ) -> OxiResult<ConnectionSummary> {
        let Some(ssh_id) = conn
            .ssh_tunnel_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            return Ok(conn);
        };
        if conn.kind == oxihelm_types::ConnectionKind::Sqlite {
            return Ok(conn);
        }
        if ssh_id == conn.id {
            return Err(OxiError::Validation(
                "SSH 跳板机不能指向数据库自身".to_string(),
            ));
        }

        let (ssh_conn, ssh_secret) = self.load_conn_with_secret(&ssh_id)?;
        if !matches!(
            ssh_conn.kind,
            oxihelm_types::ConnectionKind::Ssh | oxihelm_types::ConnectionKind::SshTunnel
        ) {
            return Err(OxiError::Validation(format!(
                "关联的跳板机「{}」不是 SSH 连接类型",
                ssh_conn.name
            )));
        }

        let target_port = if conn.port != 0 {
            conn.port
        } else {
            match conn.kind {
                oxihelm_types::ConnectionKind::Mysql | oxihelm_types::ConnectionKind::Mariadb => {
                    3306
                }
                oxihelm_types::ConnectionKind::Postgres => 5432,
                oxihelm_types::ConnectionKind::Redis => 6379,
                oxihelm_types::ConnectionKind::Mongodb => 27017,
                oxihelm_types::ConnectionKind::Clickhouse => 8123,
                oxihelm_types::ConnectionKind::Sqlserver => 1433,
                oxihelm_types::ConnectionKind::Oracle => 1521,
                _ => conn.port,
            }
        };
        let local_port = oxihelm_ops::forward::acquire_local_forward(
            &ssh_conn,
            ssh_secret.as_deref(),
            &conn.host,
            target_port,
        )
        .await?;
        conn.host = "127.0.0.1".to_string();
        conn.port = local_port;
        Ok(conn)
    }

    /// 读取数据库/缓存连接及其密文，并在配置了 SSH 跳板机时透明解析本地转发地址。
    async fn load_db_conn_with_secret(
        &self,
        connection_id: &str,
    ) -> OxiResult<(ConnectionSummary, Option<String>)> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        let effective = self.resolve_tunneled_db_conn(conn).await?;
        Ok((effective, secret))
    }

    /// 测试数据库或 Redis 连通性。
    pub async fn db_test_connection(&self, connection_id: &str) -> OxiResult<DbTestResult> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::test_connection(&conn, secret.as_deref()).await
    }

    /// 无副作用草稿连接探测（不写入 SQLite 保险库）：
    /// 编辑模式下若凭证留空，自动复用保险库内已保存的加密凭证。
    pub async fn test_connection_draft(
        &self,
        input: SaveConnectionInput,
    ) -> OxiResult<DbTestResult> {
        let draft_id = input.id.clone().unwrap_or_else(|| "draft".to_string());
        let has_inline_secret = input
            .secret_payload
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        let secret = if has_inline_secret {
            input.secret_payload.clone()
        } else if let Some(ref existing_id) = input.id {
            self.load_conn_with_secret(existing_id)
                .ok()
                .and_then(|(_, s)| s)
        } else {
            None
        };

        let now = chrono::Utc::now();
        let conn = ConnectionSummary {
            id: draft_id,
            name: if input.name.trim().is_empty() {
                input.host.trim().to_string()
            } else {
                input.name.trim().to_string()
            },
            kind: input.kind,
            env: input.env,
            host: input.host.trim().to_string(),
            port: input.port,
            username: input.username.clone().filter(|s| !s.trim().is_empty()),
            database: input.database.clone().filter(|s| !s.trim().is_empty()),
            color: input.color.clone(),
            notes: input.notes.clone(),
            ssh_tunnel_connection_id: input
                .ssh_tunnel_connection_id
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            ssl_mode: input.ssl_mode,
            read_only: input.read_only,
            ssl_ca_pem: input.ssl_ca_pem.clone(),
            ssl_cert_pem: input.ssl_cert_pem.clone(),
            ssl_key_pem: input.ssl_key_pem.clone(),
            has_secret: secret.is_some(),
            created_at: now,
            updated_at: now,
        };

        if conn.host.is_empty() {
            return Err(OxiError::Validation("主机地址或路径不能为空".to_string()));
        }

        match conn.kind {
            oxihelm_types::ConnectionKind::Mysql
            | oxihelm_types::ConnectionKind::Mariadb
            | oxihelm_types::ConnectionKind::Postgres
            | oxihelm_types::ConnectionKind::Sqlite
            | oxihelm_types::ConnectionKind::Redis
            | oxihelm_types::ConnectionKind::Mongodb
            | oxihelm_types::ConnectionKind::Clickhouse
            | oxihelm_types::ConnectionKind::Sqlserver
            | oxihelm_types::ConnectionKind::Oracle => {
                let effective = self.resolve_tunneled_db_conn(conn).await?;
                oxihelm_db::test_connection(&effective, secret.as_deref()).await
            }
            oxihelm_types::ConnectionKind::Ssh | oxihelm_types::ConnectionKind::SshTunnel => {
                let res = oxihelm_ops::test_connection(&conn, secret.as_deref()).await?;
                Ok(DbTestResult {
                    ok: res.ok,
                    server_version: res.remote_os,
                    elapsed_ms: res.elapsed_ms,
                    message: res.message,
                })
            }
            oxihelm_types::ConnectionKind::Rdp | oxihelm_types::ConnectionKind::Telnet => {
                let label = if conn.kind == oxihelm_types::ConnectionKind::Rdp {
                    "RDP"
                } else {
                    "Telnet"
                };
                let start = std::time::Instant::now();
                let addr = (conn.host.as_str(), conn.port);
                match tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    tokio::net::TcpStream::connect(addr),
                )
                .await
                {
                    Ok(Ok(_)) => Ok(DbTestResult {
                        ok: true,
                        server_version: "TCP 可达".to_string(),
                        elapsed_ms: start.elapsed().as_millis() as u64,
                        message: format!(
                            "TCP 端口 {} 连通正常（{label} 原生会话规划中）",
                            conn.port
                        ),
                    }),
                    Ok(Err(e)) => Err(OxiError::Execution(format!(
                        "连接 {label} ({}:{}) 失败: {e}",
                        conn.host, conn.port
                    ))),
                    Err(_) => Err(OxiError::Execution(format!(
                        "连接 {label} ({}:{}) 超时（5 秒）",
                        conn.host, conn.port
                    ))),
                }
            }
            oxihelm_types::ConnectionKind::HttpEnv => {
                let req = oxihelm_types::HttpRequestInput {
                    id: None,
                    name: conn.name.clone(),
                    method: "HEAD".to_string(),
                    url: conn.host.clone(),
                    headers: Vec::new(),
                    body: None,
                    timeout_ms: Some(5000),
                    follow_redirects: true,
                    env: conn.env,
                    confirmed: true,
                    confirm_phrase: None,
                };
                let resp = oxihelm_test::send_request(&req).await?;
                Ok(DbTestResult {
                    ok: resp.status < 500,
                    server_version: format!("HTTP {}", resp.status),
                    elapsed_ms: resp.elapsed_ms,
                    message: format!(
                        "HTTP {} {}（{} ms）",
                        resp.status, resp.status_text, resp.elapsed_ms
                    ),
                })
            }
            oxihelm_types::ConnectionKind::Serial => {
                let baud = conn.database.as_deref().unwrap_or("115200");
                Ok(DbTestResult {
                    ok: true,
                    server_version: format!("{baud} bps"),
                    elapsed_ms: 0,
                    message: format!("串口参数有效：{} · {} bps", conn.host, baud),
                })
            }
        }
    }

    /// 读取关系型数据库 Schema 对象树。
    pub async fn db_schema_tree(&self, connection_id: &str) -> OxiResult<DbSchemaTree> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::fetch_schema_tree(&conn, secret.as_deref()).await
    }

    /// 按库懒加载指定数据库的表与视图列表。
    pub async fn db_list_database_tables(
        &self,
        connection_id: &str,
        database: &str,
    ) -> OxiResult<Vec<DbTableNode>> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::list_database_tables(&conn, secret.as_deref(), database).await
    }

    /// 按库懒加载指定数据库的表/视图与例程/触发器/序列/事件对象元数据。
    pub async fn db_list_database_objects(
        &self,
        connection_id: &str,
        database: &str,
    ) -> OxiResult<DbDatabaseNode> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::list_database_objects(&conn, secret.as_deref(), database).await
    }

    /// 读取指定表的字段结构与 DDL。
    pub async fn db_table_structure(
        &self,
        connection_id: &str,
        database: Option<&str>,
        table: &str,
    ) -> OxiResult<DbTableStructure> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::fetch_table_structure(&conn, secret.as_deref(), database, table).await
    }

    /// 批量懒加载指定数据库的表/视图列目录（供 SQL 编辑器全库补全）。
    pub async fn db_table_columns_bulk(
        &self,
        connection_id: &str,
        database: &str,
    ) -> OxiResult<DbBulkColumnsResult> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        let columns_by_table =
            oxihelm_db::fetch_database_columns_bulk(&conn, secret.as_deref(), database).await?;
        Ok(DbBulkColumnsResult {
            database: database.to_string(),
            columns_by_table,
        })
    }

    /// 执行 SQL 语句（强制经 Rust 服务端风控校验）。
    pub async fn db_execute_query(&self, input: DbQueryInput) -> OxiResult<DbQueryResult> {
        self.db_execute_query_with_id(input, None).await
    }

    /// 执行带可选取消令牌 ID 的 SQL 语句（前端执行期间可调用 `db_cancel_query` 中断慢查询）。
    pub async fn db_execute_query_with_id(
        &self,
        input: DbQueryInput,
        query_id: Option<&str>,
    ) -> OxiResult<DbQueryResult> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &input.sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::execute_sql_cancellable(
            &conn,
            secret.as_deref(),
            input.database.as_deref(),
            &input.sql,
            query_id,
        )
        .await
    }

    /// 按 `query_id` 取消正在执行的 SQL 查询（SQLite/PG/MySQL 原生中断）。
    pub fn db_cancel_query(&self, query_id: &str) -> bool {
        oxihelm_db::query_cancel::cancel_query(query_id)
    }

    /// 分析单条只读查询的 EXPLAIN 执行计划（MySQL / PostgreSQL / SQLite）。
    pub async fn db_explain_query(&self, input: DbExplainInput) -> OxiResult<DbExplainResult> {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        oxihelm_db::explain_sql(
            &conn,
            secret.as_deref(),
            input.database.as_deref(),
            &input.sql,
        )
        .await
    }

    /// 读取数据库当前活跃会话列表（MySQL `SHOW FULL PROCESSLIST` / PG `pg_stat_activity`）。
    pub async fn db_list_sessions(
        &self,
        connection_id: &str,
        database: Option<&str>,
    ) -> OxiResult<DbSessionListResult> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::list_active_sessions(&conn, secret.as_deref(), database).await
    }

    /// 终止数据库活跃查询或断开会话（强制经 Rust 服务端 L1/L2 风控复核与审计记录）。
    pub async fn db_kill_session(
        &self,
        input: DbKillSessionInput,
    ) -> OxiResult<DbKillSessionResult> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        // ClickHouse 仅支持按 query_id 取消查询，无长连接会话终止语义，统一走 query_only 风控链路。
        let query_only = if raw_conn.kind == ConnectionKind::Clickhouse {
            true
        } else {
            input.query_only
        };
        let sql = oxihelm_db::diagnostics::build_kill_session_sql(
            raw_conn.kind,
            &input.session_id,
            query_only,
        )?;
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::kill_session(&conn, secret.as_deref(), &input.session_id, query_only).await
    }

    /// 分页查询 MongoDB 集合文档（只读 L0）。
    pub async fn mongo_query_documents(
        &self,
        input: MongoQueryInput,
    ) -> OxiResult<MongoQueryResult> {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        oxihelm_db::mongo_query_documents(&conn, secret.as_deref(), &input).await
    }

    /// 插入单条 MongoDB 文档（强制经服务端 L1/L2 风控复核）。
    pub async fn mongo_insert_document(
        &self,
        input: MongoInsertDocInput,
    ) -> OxiResult<MongoMutationResult> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let risk_cmd = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "insert",
            &input.database,
            &input.collection,
            None,
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_insert_document(&conn, secret.as_deref(), &input).await
    }

    /// 更新或替换单条 MongoDB 文档（强制经服务端 L1/L2 风控复核）。
    pub async fn mongo_update_document(
        &self,
        input: MongoUpdateDocInput,
    ) -> OxiResult<MongoMutationResult> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let risk_cmd = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "update",
            &input.database,
            &input.collection,
            Some(&input.filter_json),
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_update_document(&conn, secret.as_deref(), &input).await
    }

    /// 删除单条 MongoDB 文档（强制经服务端 L1/L2 风控复核）。
    pub async fn mongo_delete_document(
        &self,
        input: MongoDeleteDocInput,
    ) -> OxiResult<MongoMutationResult> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let risk_cmd = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "delete",
            &input.database,
            &input.collection,
            Some(&input.filter_json),
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_delete_document(&conn, secret.as_deref(), &input).await
    }

    /// 打开本地 CSV / TSV / JSON / NDJSON / Parquet / SQLite 文件进行临时预览与 SQL 分析（只读安全）。
    pub async fn db_open_local_data_file(
        &self,
        file_path: String,
    ) -> OxiResult<LocalDataSessionInfo> {
        oxihelm_db::open_local_data_file(file_path).await
    }

    /// 对本地数据文件临时会话执行只读 SQL 聚合查询。
    pub async fn db_query_local_data_file(
        &self,
        input: LocalDataQueryInput,
    ) -> OxiResult<DbQueryResult> {
        oxihelm_db::query_local_data_file(input).await
    }

    /// 关闭并释放本地数据文件临时会话。
    pub fn db_close_local_data_file(&self, session_id: &str) -> bool {
        oxihelm_db::close_local_data_file(session_id)
    }

    /// 流式原子转储单表或整库为 `.sql` 文件（只读操作，支持实时进度与取消）。
    pub async fn db_dump_sql<F>(
        &self,
        input: DbDumpSqlInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbDumpSqlResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
        }
        let res = oxihelm_db::sql_io::dump_sql_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_id);
        }
        res
    }

    /// 流式导入 `.sql` 脚本文件（强制经 Rust 服务端风控复核，支持遇错继续与实时取消）。
    pub async fn db_import_sql<F>(
        &self,
        input: DbImportSqlInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbImportSqlResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = format!("IMPORT SQL FILE {}", input.file_path.trim());
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
        }
        let res = oxihelm_db::sql_io::import_sql_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_id);
        }
        res
    }

    /// 预览本地 CSV / JSON / NDJSON 文件结构、前 N 行与推断列类型（纯本地只读操作）。
    pub fn db_preview_data_file(
        &self,
        input: DbDataPreviewInput,
    ) -> OxiResult<DbDataPreviewResult> {
        oxihelm_db::data_import::preview_data_file(&input)
    }

    /// 向导式分批事务导入 CSV / JSON / NDJSON 数据到目标表（强制经服务端风控复核，支持进度与取消）。
    pub async fn db_import_data_file<F>(
        &self,
        input: DbImportDataInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbImportDataResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let table_trimmed = input.table.trim();
        let pseudo_cmd = format!(
            "INSERT INTO {} /* IMPORT DATA FILE {} */",
            if table_trimmed.is_empty() {
                "unknown_table"
            } else {
                table_trimmed
            },
            input.file_path.trim()
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
        }
        let res = oxihelm_db::data_import::import_data_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_id);
        }
        res
    }

    /// 取消正在进行的 SQL 导入或转储任务。
    pub fn db_cancel_sql_io(&self, task_id: &str) -> bool {
        if let Ok(guard) = self.sql_io_cancels.lock() {
            if let Some(flag) = guard.get(task_id.trim()) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    /// 在单个数据库事务内原子执行多条写 SQL（整批经服务端风控校验 + 防重入保护）。
    pub async fn db_execute_batch_tx(&self, input: DbBatchTxInput) -> OxiResult<DbBatchTxResult> {
        let cleaned: Vec<String> = input
            .statements
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Err(OxiError::Validation(
                "待提交的 SQL 语句不能为空".to_string(),
            ));
        }
        if cleaned.len() > 500 {
            return Err(OxiError::Validation(
                "单次原子事务最多支持 500 条语句，请分批提交".to_string(),
            ));
        }

        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let combined = cleaned.join("\n");
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &combined,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;

        {
            let mut active = self
                .active_batch_tx
                .lock()
                .map_err(|_| OxiError::Execution("批量事务并发锁异常".to_string()))?;
            if !active.insert(conn.id.clone()) {
                return Err(OxiError::Validation(
                    "当前连接已有正在提交的批量事务，请稍候完成再操作".to_string(),
                ));
            }
        }
        let _guard = ActiveBatchTxGuard {
            set: Arc::clone(&self.active_batch_tx),
            conn_id: conn.id.clone(),
        };

        let effective = self.resolve_tunneled_db_conn(conn).await?;
        oxihelm_db::execute_sql_batch_tx(
            &effective,
            secret.as_deref(),
            input.database.as_deref(),
            &cleaned,
        )
        .await
    }

    /// 扫描 Redis 键空间（支持通过 `input.db` 临时切换逻辑库 `db0`–`db15`）。
    pub async fn redis_scan_keys(&self, input: RedisScanInput) -> OxiResult<Vec<RedisKeyEntry>> {
        let (mut conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        if let Some(db) = input.db {
            conn.database = Some(db.max(0).to_string());
        }
        oxihelm_db::redis_scan_keys(&conn, secret.as_deref(), &input.pattern, input.count).await
    }

    /// 读取 Redis 键详情（默认逻辑库）。
    pub async fn redis_key_detail(
        &self,
        connection_id: &str,
        key: &str,
    ) -> OxiResult<RedisKeyDetail> {
        self.redis_key_detail_in_db(connection_id, key, None).await
    }

    /// 读取指定逻辑库中的 Redis 键详情。
    pub async fn redis_key_detail_in_db(
        &self,
        connection_id: &str,
        key: &str,
        db: Option<i64>,
    ) -> OxiResult<RedisKeyDetail> {
        let (mut conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        if let Some(idx) = db {
            conn.database = Some(idx.max(0).to_string());
        }
        oxihelm_db::redis_get_key_detail(&conn, secret.as_deref(), key).await
    }

    /// 执行 Redis 原生命令（强制经 Rust 服务端风控校验，支持指定逻辑库 `db`）。
    pub async fn redis_execute_command(
        &self,
        input: RedisCommandInput,
    ) -> OxiResult<RedisCommandResult> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &input.command,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::redis_execute_command(&conn, secret.as_deref(), &input.command).await
    }

    /// 图形化新增或更新 Redis 键（自动经服务端风控复核并支持保留原 TTL）。
    pub async fn redis_save_key(&self, input: RedisSaveKeyInput) -> OxiResult<RedisKeyDetail> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let kind_upper = input.key_type.trim().to_uppercase();
        let pseudo_cmd = match kind_upper.as_str() {
            "HASH" => format!("HSET {} ...", input.key.trim()),
            "LIST" => format!("RPUSH {} ...", input.key.trim()),
            "SET" => format!("SADD {} ...", input.key.trim()),
            "ZSET" => format!("ZADD {} ...", input.key.trim()),
            _ => format!("SET {} ...", input.key.trim()),
        };
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::redis_save_key(
            &conn,
            secret.as_deref(),
            &input.key,
            &input.key_type,
            &input.value,
            input.ttl_secs,
            input.preserve_ttl,
        )
        .await
    }

    /// 图形化删除单个 Redis 键（强制经服务端风控复核）。
    pub async fn redis_delete_key(&self, input: RedisDeleteKeyInput) -> OxiResult<u64> {
        let (mut raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        if let Some(db) = input.db {
            raw_conn.database = Some(db.max(0).to_string());
        }
        let pseudo_cmd = format!("DEL {}", input.key.trim());
        self.enforce_risk_guard(
            ActionDomain::Redis,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::redis_delete_key(&conn, secret.as_deref(), &input.key).await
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
            None,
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

    /// 发起高并发 HTTP 接口压测（服务端强制执行参数校验与 L1/L2 风控守卫）。
    pub async fn test_run_load_test(&self, input: LoadTestInput) -> OxiResult<LoadTestResult> {
        oxihelm_test::validate_load_test_input(&input)?;
        let pseudo_cmd = format!(
            "LOADTEST {} VU={} {}",
            input.method.trim().to_uppercase(),
            input.concurrency,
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
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;

        let (tx, rx) = tokio::sync::watch::channel(false);
        {
            let mut slot = self
                .load_test_cancel
                .lock()
                .map_err(|_| OxiError::Execution("压测任务状态锁异常".to_string()))?;
            if slot.is_some() {
                return Err(OxiError::Validation(
                    "已有压测任务正在执行，请等待完成或先点击停止".to_string(),
                ));
            }
            *slot = Some(tx);
        }
        let _guard = ActiveLoadTestGuard {
            slot: Arc::clone(&self.load_test_cancel),
        };

        oxihelm_test::run_load_test(&input, rx).await
    }

    /// 向当前运行中的压测任务发送即时停止信号；若无运行中任务则返回 `false`。
    pub fn test_stop_load_test(&self) -> OxiResult<bool> {
        let slot = self
            .load_test_cancel
            .lock()
            .map_err(|_| OxiError::Execution("压测任务状态锁异常".to_string()))?;
        if let Some(tx) = slot.as_ref() {
            let _ = tx.send(true);
            return Ok(true);
        }
        Ok(false)
    }

    // -----------------------------------------------------------------------
    // 本地 MITM HTTPS 抓包与一键回放（Phase 2.4）
    // -----------------------------------------------------------------------

    /// 查询本地 MITM 抓包代理状态与根 CA 信息。
    pub fn mitm_status(&self) -> OxiResult<MitmProxyStatus> {
        self.mitm_proxy.status()
    }

    /// 启动本地 `127.0.0.1` MITM 抓包代理。
    pub async fn mitm_start(&self, input: MitmStartInput) -> OxiResult<MitmProxyStatus> {
        self.mitm_proxy.start(input).await
    }

    /// 停止运行中的 MITM 抓包代理并释放端口。
    pub fn mitm_stop(&self) -> OxiResult<MitmProxyStatus> {
        self.mitm_proxy.stop()
    }

    /// 重新生成本地私有根 CA 证书（须在代理停止状态下执行）。
    pub fn mitm_regenerate_ca(&self) -> OxiResult<MitmCaInfo> {
        self.mitm_proxy.regenerate_ca()
    }

    /// 订阅 MITM 实时抓包请求摘要事件流。
    pub fn subscribe_mitm_captures(&self) -> tokio::sync::broadcast::Receiver<CapturedHttpSummary> {
        self.mitm_proxy.subscribe_captures()
    }

    /// 一键将本地私有根 CA 导入当前用户受信任根证书存储（需经 L1 风控确认）。
    pub fn mitm_install_ca_cert(
        &self,
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<String> {
        self.enforce_risk_guard(
            ActionDomain::Shell,
            "certutil -user -addstore Root oxihelm-ca.crt",
            EnvironmentTag::Dev,
            "OxiHelm Local MITM Root CA",
            None,
            confirmed,
            confirm_phrase,
        )?;
        self.mitm_proxy.install_ca_cert()
    }

    /// 按筛选条件列出捕获请求摘要（最新优先）。
    pub fn mitm_list_entries(&self, filter: Option<MitmListFilter>) -> Vec<CapturedHttpSummary> {
        self.mitm_proxy.list_entries(filter)
    }

    /// 获取单条捕获请求的完整明细（用于检视与一键回放）。
    pub fn mitm_get_entry_detail(&self, id: &str) -> OxiResult<CapturedHttpDetail> {
        self.mitm_proxy.get_entry_detail(id)
    }

    /// 清空捕获缓冲区记录并返回清理条数。
    pub fn mitm_clear_entries(&self) -> usize {
        self.mitm_proxy.clear_entries()
    }

    // -----------------------------------------------------------------------
    // AI / 离线自动化测试用例生成与断言执行器（Phase 2.5）
    // -----------------------------------------------------------------------

    /// 生成 API 自动化测试用例（`use_ai=true` 走 BYOK 大模型并自动脱敏敏感头；`false` 走离线启发式模板）。
    pub async fn test_generate_cases(
        &self,
        input: GenerateTestCasesInput,
    ) -> OxiResult<GenerateTestCasesResult> {
        if !input.use_ai {
            return oxihelm_test::generate_offline_test_cases(&input);
        }

        let (cfg, api_key) = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.get_ai_config_with_secret()?
        };
        generate_ai_test_cases(&cfg, api_key.as_deref(), &input).await
    }

    /// 顺序执行自动化测试套件并输出中文 Markdown 报告（强制经服务端风控校验）。
    pub async fn test_run_suite(&self, input: RunTestSuiteInput) -> OxiResult<TestSuiteRunResult> {
        if input.cases.is_empty() {
            return Err(OxiError::Validation(
                "测试套件至少需要 1 条用例".to_string(),
            ));
        }
        if input.cases.len() > 50 {
            return Err(OxiError::Validation(format!(
                "单次最多执行 50 条用例，当前为 {} 条",
                input.cases.len()
            )));
        }

        let has_write = input.cases.iter().any(|c| {
            let m = c.method.trim().to_uppercase();
            !matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS")
        });
        let mode_str = if has_write { "WRITE" } else { "READONLY" };
        let first_url = input
            .cases
            .first()
            .map(|c| c.url.trim())
            .unwrap_or("http://localhost");
        let pseudo_cmd = format!(
            "TESTSUITE {mode_str} CASES={} {first_url}",
            input.cases.len()
        );
        let target = if input.suite_name.trim().is_empty() {
            first_url
        } else {
            input.suite_name.trim()
        };

        self.enforce_risk_guard(
            ActionDomain::Http,
            &pseudo_cmd,
            input.env,
            target,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;

        oxihelm_test::run_test_suite(&input).await
    }

    // -----------------------------------------------------------------------
    // SSH 交互终端、SFTP 文件管理与无代理主机监控（Phase 1.2）
    // -----------------------------------------------------------------------

    /// 测试 SSH 连通性并返回远端主机 SHA-256 指纹与 OS 信息。
    pub async fn ssh_test_connection(&self, connection_id: &str) -> OxiResult<SshTestResult> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::test_connection(&conn, secret.as_deref()).await
    }

    /// 开启新的交互式 SSH PTY 终端会话。
    pub async fn ssh_open_terminal(
        &self,
        connection_id: &str,
        cols: u32,
        rows: u32,
        on_output: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
        on_closed: Arc<dyn Fn(String) + Send + Sync>,
    ) -> OxiResult<SshTerminalOpened> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        self.ssh_sessions
            .open_terminal(&conn, secret.as_deref(), cols, rows, on_output, on_closed)
            .await
    }

    /// 向活跃 SSH 终端写入用户输入字节。
    pub async fn ssh_write_terminal(&self, session_id: &str, data: Vec<u8>) -> OxiResult<()> {
        self.ssh_sessions.write_input(session_id, data).await
    }

    /// 调整活跃 SSH 终端窗口大小。
    pub async fn ssh_resize_terminal(
        &self,
        session_id: &str,
        cols: u32,
        rows: u32,
    ) -> OxiResult<()> {
        self.ssh_sessions.resize(session_id, cols, rows).await
    }

    /// 关闭指定 SSH 终端会话。
    pub async fn ssh_close_terminal(&self, session_id: &str) -> OxiResult<()> {
        self.ssh_sessions.close(session_id).await
    }

    /// 执行单次远程 Shell 命令（强制经过 Rust 服务端风控校验）。
    pub async fn ssh_exec_command(&self, input: SshExecInput) -> OxiResult<SshExecResult> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &input.command,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::exec_command(&conn, secret.as_deref(), &input.command).await
    }

    /// 无代理采集远端主机资源指标。
    pub async fn ssh_host_metrics(&self, connection_id: &str) -> OxiResult<HostMetricsSnapshot> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::fetch_host_metrics(&conn, secret.as_deref()).await
    }

    /// SFTP 列目录。
    pub async fn sftp_list_dir(
        &self,
        connection_id: &str,
        path: &str,
    ) -> OxiResult<SftpListResult> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::sftp::list_dir(&conn, secret.as_deref(), path).await
    }

    /// SFTP 读取远程文本文件。
    pub async fn sftp_read_text_file(
        &self,
        connection_id: &str,
        remote_path: &str,
    ) -> OxiResult<String> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::sftp::read_text_file(&conn, secret.as_deref(), remote_path).await
    }

    /// SFTP 在线覆盖写入文本文件（强制走 L1/L2 风控校验）。
    pub async fn sftp_write_text_file(&self, input: SftpWriteTextInput) -> OxiResult<()> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = format!("echo write > {}", input.remote_path.trim());
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::sftp::write_text_file(
            &conn,
            secret.as_deref(),
            &input.remote_path,
            &input.content,
        )
        .await
    }

    /// SFTP 上传本地文件到远端。
    pub async fn sftp_upload_file(
        &self,
        connection_id: &str,
        local_path: &str,
        remote_path: &str,
    ) -> OxiResult<u64> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::sftp::upload_file(&conn, secret.as_deref(), local_path, remote_path).await
    }

    /// SFTP 从远端下载文件到本地。
    pub async fn sftp_download_file(
        &self,
        connection_id: &str,
        remote_path: &str,
        local_path: &str,
    ) -> OxiResult<u64> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::sftp::download_file(&conn, secret.as_deref(), remote_path, local_path).await
    }

    /// SFTP 新建远程目录。
    pub async fn sftp_mkdir(&self, connection_id: &str, remote_path: &str) -> OxiResult<()> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::sftp::mkdir(&conn, secret.as_deref(), remote_path).await
    }

    /// SFTP 删除远程文件或空目录（强制走 L2 高危风控校验）。
    pub async fn sftp_delete(&self, input: SftpDeleteInput) -> OxiResult<()> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = if input.is_dir {
            format!("rm -r {}", input.remote_path.trim())
        } else {
            format!("rm {}", input.remote_path.trim())
        };
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::sftp::delete_entry(&conn, secret.as_deref(), &input.remote_path, input.is_dir)
            .await
    }

    /// SFTP 重命名或移动远程文件/目录（强制经服务端风控校验）。
    pub async fn sftp_rename(&self, input: SftpRenameInput) -> OxiResult<()> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = format!("mv {} {}", input.old_path.trim(), input.new_path.trim());
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::sftp::rename_entry(&conn, secret.as_deref(), &input.old_path, &input.new_path)
            .await
    }

    /// SFTP 修改远程文件或目录权限位（chmod，强制经服务端风控校验）。
    pub async fn sftp_chmod(&self, input: SftpChmodInput) -> OxiResult<()> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = format!(
            "chmod {:03o} {}",
            input.mode & 0o7777,
            input.remote_path.trim()
        );
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::sftp::chmod_entry(&conn, secret.as_deref(), &input.remote_path, input.mode)
            .await
    }

    // -----------------------------------------------------------------------
    // BYOK AI 助手配置与安全对话闭环（Phase 1.2）
    // -----------------------------------------------------------------------

    /// 获取 BYOK AI 配置脱敏视图（不含明文 API Key）。
    pub fn ai_get_config(&self) -> OxiResult<AiConfigView> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.get_ai_config_view()
    }

    /// 保存 BYOK AI 配置（API Key 经 AES-256-GCM 加密落盘）。
    pub fn ai_save_config(&self, input: SaveAiConfigInput) -> OxiResult<AiConfigView> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.save_ai_config(input)
    }

    /// 测试当前已保存 AI 配置的连通性。
    pub async fn ai_test_config(&self) -> OxiResult<String> {
        let (cfg, key) = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.get_ai_config_with_secret()?
        };
        test_provider_connection(&cfg, key.as_deref()).await
    }

    /// 读取 AI 配置并组装脱敏连接上下文（绝不向大模型传输密码/私钥）。
    fn prepare_ai_chat_context(&self, input: &AiChatInput) -> OxiResult<PreparedAiChatContext> {
        let (cfg, key) = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.get_ai_config_with_secret()?
        };

        let mut target_env = EnvironmentTag::Dev;
        let mut target_name = "通用工作区".to_string();
        let mut ctx_summary: Option<String> = None;

        if let Some(cid) = input
            .connection_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            if let Ok((conn, _)) = self.load_conn_with_secret(cid) {
                target_env = conn.env;
                target_name = conn.name.clone();
                ctx_summary = Some(format!(
                    "名称：{}\n类型：{:?}\n地址：{}:{}\n环境：{:?}\n默认库/索引：{}\n用户名：{}",
                    conn.name,
                    conn.kind,
                    conn.host,
                    conn.port,
                    conn.env,
                    conn.database.as_deref().unwrap_or("—"),
                    conn.username.as_deref().unwrap_or("—"),
                ));
            }
        }

        Ok(PreparedAiChatContext {
            cfg,
            key,
            target_env,
            target_name,
            ctx_summary,
        })
    }

    /// 发起 BYOK AI 对话（仅注入当前连接脱敏元数据，绝不向大模型传输密码/私钥）。
    pub async fn ai_chat(&self, input: AiChatInput) -> OxiResult<AiChatReply> {
        let ctx = self.prepare_ai_chat_context(&input)?;

        chat_completion(
            &ctx.cfg,
            ctx.key.as_deref(),
            &input,
            ctx.target_env,
            &ctx.target_name,
            ctx.ctx_summary.as_deref(),
        )
        .await
    }

    /// 发起 SSE 流式 BYOK AI 对话（支持增量回调与随时取消保留已生成内容）。
    pub async fn ai_chat_stream<F>(
        &self,
        input: AiChatInput,
        cancel_rx: Option<tokio::sync::watch::Receiver<bool>>,
        on_chunk: F,
    ) -> OxiResult<AiChatReply>
    where
        F: FnMut(&str, &str, Option<&str>),
    {
        let ctx = self.prepare_ai_chat_context(&input)?;

        chat_completion_stream(
            &ctx.cfg,
            ctx.key.as_deref(),
            &input,
            ctx.target_env,
            &ctx.target_name,
            ctx.ctx_summary.as_deref(),
            cancel_rx,
            on_chunk,
        )
        .await
    }

    // -----------------------------------------------------------------------
    // 本地离线工具箱（Phase 2.1：端口查杀 / 加密 2FA / 开发转换器 / TCP 探测）
    // -----------------------------------------------------------------------

    /// 扫描本机当前监听 TCP 端口及进程信息。
    pub fn toolbox_list_ports(
        &self,
        filter_port: Option<u16>,
        query: Option<&str>,
    ) -> OxiResult<Vec<PortProcessInfo>> {
        oxihelm_toolbox::ports::list_listening_ports(filter_port, query)
    }

    /// 安全终止监听进程（强制经 Rust 服务端风控校验：`kill` 为 L1，`kill -9` 为 L2 需输入 `PID:<pid>`）。
    pub fn toolbox_kill_process(&self, input: KillProcessInput) -> OxiResult<KillProcessResult> {
        let pseudo_cmd = if input.force {
            format!("kill -9 {}", input.pid)
        } else {
            format!("kill {}", input.pid)
        };
        let target_name = format!("PID:{}", input.pid);
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            EnvironmentTag::Dev,
            &target_name,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_toolbox::ports::kill_process(input.pid, input.force)
    }

    /// 读取已加密保存的 2FA 账号并在内存中实时计算当前动态口令（绝不返回明文密钥）。
    pub fn toolbox_list_totp_codes(&self) -> OxiResult<Vec<TotpCodeSnapshot>> {
        let entries = {
            let guard = self
                .vault
                .lock()
                .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
            guard.list_totp_entries_with_secret()?
        };

        let mut snapshots = Vec::with_capacity(entries.len());
        for (view, secret) in entries {
            let (code, remaining_secs) = oxihelm_toolbox::totp::generate_totp_now(
                &secret,
                view.algorithm,
                view.digits,
                view.period,
            )?;
            snapshots.push(TotpCodeSnapshot {
                id: view.id,
                issuer: view.issuer,
                account: view.account,
                code,
                period: view.period,
                remaining_secs,
                digits: view.digits,
                algorithm: view.algorithm,
            });
        }
        Ok(snapshots)
    }

    /// 保存或更新 2FA 账号（新建时先校验 Base32 密钥合法性，再标准化并经 AES-256-GCM 加密入库）。
    pub fn toolbox_save_totp(&self, mut input: SaveTotpInput) -> OxiResult<TotpAccountView> {
        let trimmed = input.secret_base32.trim();
        if !trimmed.is_empty() {
            oxihelm_toolbox::totp::decode_base32(trimmed)?;
            // 统一清洗空白、连字符与填充符并转为大写紧凑 Base32 后入库
            input.secret_base32 = trimmed
                .chars()
                .filter(|c| !matches!(c, ' ' | '-' | '\t' | '\r' | '\n' | '='))
                .map(|c| c.to_ascii_uppercase())
                .collect();
        }
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.save_totp_entry(input)
    }

    /// 删除指定 2FA 账号。
    pub fn toolbox_delete_totp(&self, id: &str) -> OxiResult<()> {
        let guard = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?;
        guard.delete_totp_entry(id)
    }

    /// 解析 `otpauth://totp/...` 二维码 URI。
    pub fn toolbox_parse_otpauth_uri(&self, uri: &str) -> OxiResult<ParsedOtpAuthUri> {
        oxihelm_toolbox::totp::parse_otpauth_uri(uri)
    }

    /// 离线解码 JWT。
    pub fn toolbox_decode_jwt(&self, token: &str) -> OxiResult<JwtDecodeResult> {
        oxihelm_toolbox::devtools::decode_jwt(token)
    }

    /// 计算输入文本的 SHA-1 / SHA-256 / SHA-512 哈希摘要。
    pub fn toolbox_compute_hashes(&self, text: &str) -> HashDigestResult {
        oxihelm_toolbox::devtools::compute_hashes(text)
    }

    /// 使用系统安全随机源生成强密码列表。
    pub fn toolbox_generate_passwords(&self, opts: PasswordGenOptions) -> OxiResult<Vec<String>> {
        oxihelm_toolbox::devtools::generate_passwords(&opts)
    }

    /// 批量生成 UUID v4。
    pub fn toolbox_generate_uuids(&self, count: usize) -> Vec<String> {
        oxihelm_toolbox::devtools::generate_uuids(count)
    }

    /// 异步执行 DNS 解析与 TCP 端口连通性探测。
    pub async fn toolbox_probe_tcp(
        &self,
        host: &str,
        port: u16,
        timeout_ms: u64,
    ) -> OxiResult<TcpProbeResult> {
        oxihelm_toolbox::devtools::probe_tcp(host, port, timeout_ms).await
    }

    /// 检测本机微信安装路径与当前运行实例数。
    pub fn toolbox_wechat_status(&self) -> WechatStatusInfo {
        oxihelm_toolbox::wechat::detect_wechat_status()
    }

    /// 弹出系统文件选择框定位微信主程序。
    pub fn toolbox_wechat_pick_exe(&self) -> OxiResult<Option<String>> {
        oxihelm_toolbox::wechat::pick_wechat_exe_dialog()
    }

    /// 一键多开指定数量微信实例（用户主动触发，不再弹出风控确认窗）。
    pub fn toolbox_wechat_launch(&self, input: WechatLaunchInput) -> OxiResult<WechatActionResult> {
        oxihelm_toolbox::wechat::launch_wechat_instances(
            &input.exe_path,
            input.count,
            input.close_existing_first,
        )
    }

    /// 一键关闭本机全部微信实例（用户主动触发，不再弹出风控确认窗）。
    pub fn toolbox_wechat_close_all(&self, _confirmed: bool) -> OxiResult<WechatActionResult> {
        oxihelm_toolbox::wechat::close_all_wechat()
    }

    /// 内存即时计算临时 2FA 动态口令与二维码 URI（不写入加密保险库）。
    pub fn toolbox_compute_totp_ephemeral(
        &self,
        raw_input: &str,
    ) -> OxiResult<TotpEphemeralResult> {
        oxihelm_toolbox::totp::compute_totp_ephemeral(raw_input)
    }

    /// 手动触发检测当前公网出口信息与纯净度估算。
    pub async fn toolbox_network_egress(&self) -> OxiResult<NetworkEgressInfo> {
        oxihelm_toolbox::network::detect_egress_info().await
    }

    /// 执行 DNS、ICMP Ping、目标端口与多地参考延迟综合诊断。
    pub async fn toolbox_network_diagnose(
        &self,
        host: &str,
        port: Option<u16>,
    ) -> OxiResult<NetworkDiagnoseResult> {
        oxihelm_toolbox::network::diagnose_network(host, port).await
    }

    /// 执行网页 TTFB 与下载总耗时测速。
    pub async fn toolbox_http_speed_test(&self, url: &str) -> OxiResult<HttpSpeedTestResult> {
        oxihelm_toolbox::network::http_speed_test(url).await
    }

    /// 分阶段分析指定 URL 的 DNS / TCP / TTFB / 下载耗时。
    pub async fn toolbox_url_timing(&self, url: &str) -> OxiResult<UrlTimingResult> {
        oxihelm_toolbox::network::analyze_url_timing(url).await
    }

    // -----------------------------------------------------------------------
    // 本地 Docker 容器与镜像运维中心（Phase 2.2，基于纯 Rust bollard）
    // -----------------------------------------------------------------------

    /// 获取本地 Docker 引擎连通性与资源概览。
    pub async fn docker_overview(&self) -> OxiResult<DockerOverview> {
        self.docker_overview_target(None).await
    }

    /// 获取本地或指定远端 SSH 主机的 Docker 引擎概览。
    pub async fn docker_overview_target(
        &self,
        connection_id: Option<&str>,
    ) -> OxiResult<DockerOverview> {
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            oxihelm_ops::docker::remote_fetch_docker_overview(&conn, secret.as_deref()).await
        } else {
            oxihelm_ops::docker::fetch_docker_overview().await
        }
    }

    /// 列出本地 Docker 容器。
    pub async fn docker_list_containers(
        &self,
        include_all: bool,
        query: Option<&str>,
    ) -> OxiResult<Vec<DockerContainerSummary>> {
        self.docker_list_containers_target(include_all, query, None)
            .await
    }

    /// 列出本地或指定远端 SSH 主机的 Docker 容器。
    pub async fn docker_list_containers_target(
        &self,
        include_all: bool,
        query: Option<&str>,
        connection_id: Option<&str>,
    ) -> OxiResult<Vec<DockerContainerSummary>> {
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            oxihelm_ops::docker::remote_list_containers(
                &conn,
                secret.as_deref(),
                include_all,
                query,
            )
            .await
        } else {
            oxihelm_ops::docker::list_containers(include_all, query).await
        }
    }

    /// 只读查看本地或远端容器详细元数据（`docker inspect`）。
    pub async fn docker_inspect_container(
        &self,
        container_id: &str,
        connection_id: Option<&str>,
    ) -> OxiResult<String> {
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            oxihelm_ops::docker::remote_inspect_container(&conn, secret.as_deref(), container_id)
                .await
        } else {
            oxihelm_ops::docker::inspect_container(container_id).await
        }
    }

    /// 拉取指定容器最近日志（只读安全操作）。
    pub async fn docker_container_logs(
        &self,
        input: DockerContainerLogsInput,
    ) -> OxiResult<DockerContainerLogsResult> {
        self.docker_container_logs_target(input, None).await
    }

    /// 拉取本地或远端 SSH 主机容器日志。
    pub async fn docker_container_logs_target(
        &self,
        input: DockerContainerLogsInput,
        connection_id: Option<&str>,
    ) -> OxiResult<DockerContainerLogsResult> {
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            oxihelm_ops::docker::remote_fetch_container_logs(&conn, secret.as_deref(), &input).await
        } else {
            oxihelm_ops::docker::fetch_container_logs(&input).await
        }
    }

    /// 执行容器启停、重启或删除（强制经服务端风控校验：启停/重启 L1，删除 L2 需输入容器名口令）。
    pub async fn docker_container_action(
        &self,
        input: DockerContainerActionInput,
    ) -> OxiResult<String> {
        self.docker_container_action_target(input, None).await
    }

    /// 执行本地或远端 SSH 主机容器生命周期操作（远端 PROD 主机自动升级为 L2 高危口令锁）。
    pub async fn docker_container_action_target(
        &self,
        input: DockerContainerActionInput,
        connection_id: Option<&str>,
    ) -> OxiResult<String> {
        let target = input.container_name.trim();
        let target_name = if target.is_empty() {
            input.container_id.trim()
        } else {
            target
        };
        let pseudo_cmd = match input.action {
            DockerContainerAction::Start => format!("docker start {target_name}"),
            DockerContainerAction::Stop => format!("docker stop {target_name}"),
            DockerContainerAction::Restart => format!("docker restart {target_name}"),
            DockerContainerAction::Remove => {
                format!(
                    "docker rm{} {target_name}",
                    if input.force { " -f" } else { "" }
                )
            }
        };
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            self.enforce_risk_guard(
                ActionDomain::Shell,
                &pseudo_cmd,
                conn.env,
                target_name,
                None,
                input.confirmed,
                input.confirm_phrase.as_deref(),
            )?;
            oxihelm_ops::docker::remote_container_action(
                &conn,
                secret.as_deref(),
                &input.container_id,
                input.action,
                input.force,
            )
            .await
        } else {
            self.enforce_risk_guard(
                ActionDomain::Shell,
                &pseudo_cmd,
                EnvironmentTag::Dev,
                target_name,
                None,
                input.confirmed,
                input.confirm_phrase.as_deref(),
            )?;
            oxihelm_ops::docker::container_action(&input.container_id, input.action, input.force)
                .await
        }
    }

    /// 列出本地 Docker 镜像。
    pub async fn docker_list_images(
        &self,
        query: Option<&str>,
    ) -> OxiResult<Vec<DockerImageSummary>> {
        self.docker_list_images_target(query, None).await
    }

    /// 列出本地或远端 SSH 主机的 Docker 镜像。
    pub async fn docker_list_images_target(
        &self,
        query: Option<&str>,
        connection_id: Option<&str>,
    ) -> OxiResult<Vec<DockerImageSummary>> {
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            oxihelm_ops::docker::remote_list_images(&conn, secret.as_deref(), query).await
        } else {
            oxihelm_ops::docker::list_images(query).await
        }
    }

    /// 删除本地 Docker 镜像（强制 L2 高危风控，须手动输入镜像标签口令）。
    pub async fn docker_remove_image(&self, input: DockerRemoveImageInput) -> OxiResult<String> {
        self.docker_remove_image_target(input, None).await
    }

    /// 删除本地或远端 SSH 主机 Docker 镜像（强制 L2 高危风控）。
    pub async fn docker_remove_image_target(
        &self,
        input: DockerRemoveImageInput,
        connection_id: Option<&str>,
    ) -> OxiResult<String> {
        let target = input.image_tag.trim();
        let target_name = if target.is_empty() {
            input.image_id.trim()
        } else {
            target
        };
        let pseudo_cmd = format!(
            "docker rmi{} {target_name}",
            if input.force { " -f" } else { "" }
        );
        let cid = connection_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(conn_id) = cid {
            let (conn, secret) = self.load_conn_with_secret(conn_id)?;
            self.enforce_risk_guard(
                ActionDomain::Shell,
                &pseudo_cmd,
                conn.env,
                target_name,
                None,
                input.confirmed,
                input.confirm_phrase.as_deref(),
            )?;
            oxihelm_ops::docker::remote_remove_image(
                &conn,
                secret.as_deref(),
                &input.image_id,
                input.force,
            )
            .await
        } else {
            self.enforce_risk_guard(
                ActionDomain::Shell,
                &pseudo_cmd,
                EnvironmentTag::Dev,
                target_name,
                None,
                input.confirmed,
                input.confirm_phrase.as_deref(),
            )?;
            oxihelm_ops::docker::remove_image(&input.image_id, input.force).await
        }
    }

    // -----------------------------------------------------------------------
    // 运维扩展能力：网站部署 / SSL 证书 / 网页监控 / 内网穿透
    // -----------------------------------------------------------------------

    /// 扫描远端服务器 Nginx/Caddy 站点配置列表（只读）。
    pub async fn ops_list_remote_sites(
        &self,
        connection_id: &str,
    ) -> OxiResult<RemoteSitesOverview> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::site_deploy::list_remote_sites(&conn, secret.as_deref()).await
    }

    /// 一键发布或更新远端站点（强制经服务端 L1/L2 风控校验）。
    pub async fn ops_deploy_site(&self, input: DeploySiteInput) -> OxiResult<DeploySiteResult> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = format!(
            "nginx deploy {} ({} -> {})",
            input.site_name, input.domain, input.root_path
        );
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::site_deploy::deploy_remote_site(&conn, secret.as_deref(), &input).await
    }

    /// 直连公网域名检测 HTTPS SSL 证书有效期与 SAN。
    pub async fn ops_inspect_domain_ssl(
        &self,
        domain: &str,
        port: Option<u16>,
    ) -> OxiResult<SslCertInfo> {
        oxihelm_ops::ssl::inspect_domain_ssl(domain, port).await
    }

    /// 扫描远端服务器 SSL 证书文件列表（只读）。
    pub async fn ops_list_remote_certs(&self, connection_id: &str) -> OxiResult<Vec<SslCertInfo>> {
        let (conn, secret) = self.load_conn_with_secret(connection_id)?;
        oxihelm_ops::ssl::list_remote_ssl_certs(&conn, secret.as_deref()).await
    }

    /// 在远端主机上通过 certbot 申请或续期 SSL 证书（强制经服务端 L1/L2 风控校验）。
    pub async fn ops_issue_or_renew_cert(
        &self,
        input: IssueSslCertInput,
    ) -> OxiResult<IssueSslCertResult> {
        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let pseudo_cmd = if input.renew_only {
            "certbot renew --non-interactive".to_string()
        } else {
            format!("certbot certonly -d {}", input.domain.trim())
        };
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_ops::ssl::issue_or_renew_remote_cert(&conn, secret.as_deref(), &input).await
    }

    /// 获取网页监控当前快照。
    pub fn ops_monitor_snapshot(&self) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.snapshot()
    }

    /// 保存网页监控任务。
    pub fn ops_monitor_save_task(
        &self,
        input: SaveWebMonitorInput,
    ) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.save_task(input)
    }

    /// 删除网页监控任务。
    pub fn ops_monitor_delete_task(&self, id: &str) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.delete_task(id)
    }

    /// 保存告警通知通道。
    pub fn ops_monitor_save_channel(
        &self,
        input: SaveMonitorChannelInput,
    ) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.save_channel(input)
    }

    /// 删除告警通知通道。
    pub fn ops_monitor_delete_channel(&self, id: &str) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.delete_channel(id)
    }

    /// 测试通知通道连通性。
    pub async fn ops_monitor_test_channel(&self, id: &str) -> OxiResult<String> {
        self.web_monitor.test_channel(id).await
    }

    /// 立即检测单个或全部启用的网页监控任务。
    pub async fn ops_monitor_check_now(
        &self,
        task_id: Option<&str>,
    ) -> OxiResult<WebMonitorSnapshot> {
        self.web_monitor.check_now(task_id).await
    }

    /// 获取内网穿透总览与 CLI 可用性。
    pub fn ops_tunnel_overview(&self) -> OxiResult<IntranetTunnelOverview> {
        self.tunnel_manager.overview()
    }

    /// 保存内网穿透连接配置（可选保存后立即启动）。
    pub fn ops_tunnel_save(
        &self,
        input: SaveIntranetTunnelInput,
    ) -> OxiResult<IntranetTunnelOverview> {
        self.tunnel_manager.save_tunnel(input)
    }

    /// 删除内网穿透连接。
    pub fn ops_tunnel_delete(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        self.tunnel_manager.delete_tunnel(id)
    }

    /// 启动内网穿透连接。
    pub fn ops_tunnel_start(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        self.tunnel_manager.start_tunnel(id)
    }

    /// 停止内网穿透连接。
    pub fn ops_tunnel_stop(&self, id: &str) -> OxiResult<IntranetTunnelOverview> {
        self.tunnel_manager.stop_tunnel(id)
    }

    // -----------------------------------------------------------------------
    // 本地软件服务管理与运行环境巡检（Phase 3.1）
    // -----------------------------------------------------------------------

    /// 并发静默扫描本机 12 类常见开发运行环境与客户端版本。
    pub async fn runtime_detect_environments(&self) -> Vec<LocalRuntimeInfo> {
        oxihelm_runtime::detect_local_runtimes().await
    }

    /// 获取内置快捷服务模板列表。
    pub fn runtime_service_templates(&self) -> Vec<ServiceTemplateItem> {
        oxihelm_runtime::builtin_service_templates()
    }

    /// 列出全部托管本地服务及其实时运行状态、PID 与端口探测结果。
    pub async fn runtime_list_services(&self) -> OxiResult<Vec<ManagedServiceStatus>> {
        self.runtime_manager.list_services().await
    }

    /// 新增或更新托管本地服务配置。
    pub fn runtime_save_service(
        &self,
        input: SaveManagedServiceInput,
    ) -> OxiResult<ManagedServiceConfig> {
        self.runtime_manager.save_service(input)
    }

    /// 执行托管本地服务启停或重启（强制经服务端 L1 风控校验）。
    pub async fn runtime_service_action(
        &self,
        input: RuntimeServiceActionInput,
    ) -> OxiResult<String> {
        let cfg = self.runtime_manager.get_service_config(&input.service_id)?;
        let verb = match input.action {
            RuntimeServiceAction::Start => "start",
            RuntimeServiceAction::Stop => "stop",
            RuntimeServiceAction::Restart => "restart",
        };
        let pseudo_cmd = format!("runtime {verb} {}", cfg.name);
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            EnvironmentTag::Dev,
            &cfg.name,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        match input.action {
            RuntimeServiceAction::Start => self.runtime_manager.start_service(&input.service_id),
            RuntimeServiceAction::Stop => self.runtime_manager.stop_service(&input.service_id),
            RuntimeServiceAction::Restart => {
                self.runtime_manager.restart_service(&input.service_id)
            }
        }
    }

    /// 删除托管本地服务配置并停止进程（强制 L2 高危风控，须手动输入服务名称口令）。
    pub fn runtime_delete_service(&self, input: RuntimeDeleteServiceInput) -> OxiResult<String> {
        let cfg = self.runtime_manager.get_service_config(&input.service_id)?;
        let pseudo_cmd = format!("runtime delete {}", cfg.name);
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            EnvironmentTag::Dev,
            &cfg.name,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        self.runtime_manager.delete_service(&input.service_id)
    }

    /// 拉取指定托管本地服务的末尾日志行。
    pub fn runtime_service_logs(&self, service_id: &str, tail: usize) -> RuntimeServiceLogsResult {
        self.runtime_manager.get_service_logs(service_id, tail)
    }

    /// 将本地数据库/缓存服务一键加密注册到开发工作台连接清单。
    pub fn runtime_register_connection(
        &self,
        input: RegisterServiceConnectionInput,
    ) -> OxiResult<ConnectionSummary> {
        let conn_input = SaveConnectionInput {
            id: None,
            name: input.name,
            kind: input.kind,
            env: EnvironmentTag::Dev,
            host: input.host,
            port: input.port,
            username: input.username,
            database: input.database,
            color: Some("#E06C3A".to_string()),
            notes: Some("由本地软件服务管理中心一键注册".to_string()),
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: input.password,
        };
        self.save_connection(conn_input)
    }

    /// 并发探测 39 款内置本地软件与服务目录。
    pub async fn runtime_software_catalog(&self) -> Vec<SoftwareCatalogItem> {
        let services = self
            .runtime_manager
            .list_services()
            .await
            .unwrap_or_default();
        oxihelm_runtime::probe_software_catalog(&self.data_dir, &services).await
    }

    /// 查询当前本地软件安装目录设置。
    pub fn runtime_get_install_dir(&self) -> SoftwareInstallDirInfo {
        oxihelm_runtime::get_install_dir(&self.data_dir)
    }

    /// 更新并持久化本地软件安装目录。
    pub fn runtime_set_install_dir(&self, install_dir: &str) -> OxiResult<SoftwareInstallDirInfo> {
        oxihelm_runtime::set_install_dir(&self.data_dir, install_dir)
    }

    /// 在操作系统文件管理器中打开本地软件安装目录。
    pub fn runtime_open_install_dir(&self) -> OxiResult<()> {
        oxihelm_runtime::open_install_dir(&self.data_dir)
    }

    /// 经本地风控确认后，调用本机包管理器静默安装白名单软件。
    pub async fn runtime_install_software(
        &self,
        input: SoftwareInstallInput,
    ) -> OxiResult<SoftwareInstallResult> {
        let pseudo_cmd = format!("runtime install {}", input.software_id);
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            EnvironmentTag::Dev,
            &input.software_id,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        oxihelm_runtime::install_software(
            &self.data_dir,
            &input.software_id,
            input.version.as_deref(),
            input.install_path.as_deref(),
            input.set_parent_as_default,
        )
        .await
    }

    /// 经本地风控确认后，在后台非阻塞启动流式软件下载/安装任务并立即返回初始快照。
    pub fn runtime_start_software_install(
        &self,
        input: SoftwareInstallInput,
    ) -> OxiResult<SoftwareInstallTaskState> {
        let pseudo_cmd = format!("runtime install {}", input.software_id);
        self.enforce_risk_guard(
            ActionDomain::Shell,
            &pseudo_cmd,
            EnvironmentTag::Dev,
            &input.software_id,
            None,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        self.software_installer.start_install(
            self.data_dir.clone(),
            &input.software_id,
            input.version,
            input.install_path,
            input.set_parent_as_default,
        )
    }

    /// 取消指定软件正在进行的后台下载/安装任务。
    pub fn runtime_cancel_software_install(&self, software_id: &str) -> bool {
        self.software_installer.cancel_install(software_id)
    }

    /// 查询当前全部后台软件安装任务快照。
    pub fn runtime_list_install_tasks(&self) -> Vec<SoftwareInstallTaskState> {
        self.software_installer.list_tasks()
    }

    /// 移除已完成、失败或已取消的软件安装任务状态提示。
    pub fn runtime_dismiss_install_task(&self, software_id: &str) {
        self.software_installer.dismiss_task(software_id);
    }

    /// 订阅后台软件安装进度事件流。
    pub fn subscribe_software_install_events(
        &self,
    ) -> tokio::sync::broadcast::Receiver<SoftwareInstallTaskState> {
        self.software_installer.subscribe()
    }

    /// 安全打开白名单软件对应的本地目录（install / config / logs）。
    pub fn runtime_open_software_dir(&self, software_id: &str, scope: &str) -> OxiResult<()> {
        oxihelm_runtime::open_software_dir(&self.data_dir, software_id, scope)
    }

    /// 读取白名单软件的运行日志与错误日志（合并关联托管进程最近日志）。
    pub async fn runtime_software_logs(&self, software_id: &str) -> OxiResult<SoftwareLogsResult> {
        let lower_id = software_id.to_ascii_lowercase();
        let mut managed_lines = Vec::new();
        if let Ok(services) = self.runtime_manager.list_services().await {
            for svc in services {
                let sname = svc.config.name.to_ascii_lowercase();
                let scmd = svc.config.command.to_ascii_lowercase();
                if sname.contains(&lower_id) || scmd.contains(&lower_id) {
                    let logs = self.runtime_manager.get_service_logs(&svc.config.id, 200);
                    managed_lines.extend(logs.lines);
                }
            }
        }
        oxihelm_runtime::read_software_logs(&self.data_dir, software_id, managed_lines)
    }

    /// 清空白名单软件的受控日志文件。
    pub fn runtime_clear_software_logs(&self, software_id: &str) -> OxiResult<()> {
        oxihelm_runtime::clear_software_logs(&self.data_dir, software_id)
    }

    /// 安全卸载受管版本目录内的指定软件版本。
    pub fn runtime_uninstall_software_version(
        &self,
        software_id: &str,
        version: &str,
    ) -> OxiResult<()> {
        Self::uninstall_software_version_at(&self.data_dir, software_id, version)
    }

    /// 静态无锁卸载入口（供桌面端 `spawn_blocking` 异步执行大目录删除）。
    pub fn uninstall_software_version_at(
        data_dir: &Path,
        software_id: &str,
        version: &str,
    ) -> OxiResult<()> {
        oxihelm_runtime::uninstall_software_version(data_dir, software_id, version)
    }

    /// 读取白名单软件对应的受控配置文件。
    pub fn runtime_read_software_config(&self, software_id: &str) -> OxiResult<SoftwareConfigFile> {
        oxihelm_runtime::read_software_config(&self.data_dir, software_id)
    }

    /// 写回白名单软件对应的受控配置文件。
    pub fn runtime_write_software_config(
        &self,
        software_id: &str,
        content: &str,
    ) -> OxiResult<SoftwareConfigFile> {
        oxihelm_runtime::write_software_config(&self.data_dir, software_id, content)
    }

    /// 在系统默认浏览器中安全打开白名单软件官网。
    pub fn runtime_open_homepage(&self, software_id: &str) -> OxiResult<()> {
        oxihelm_runtime::open_software_homepage(software_id)
    }

    /// 一键冷初始化并启动受管本地软件服务（MySQL / MariaDB / PostgreSQL / Redis / Nginx / Caddy / MinIO / MongoDB）。
    pub async fn runtime_quick_start_software(
        &self,
        software_id: &str,
        version: Option<&str>,
        port: Option<u16>,
    ) -> OxiResult<ManagedServiceStatus> {
        oxihelm_runtime::prepare_and_start_software_service(
            &self.data_dir,
            &self.runtime_manager,
            software_id,
            version,
            port,
        )
        .await
    }

    /// 将指定已安装的语言运行时版本设为当前用户全局默认 PATH。
    pub fn runtime_activate_software_version(
        &self,
        software_id: &str,
        version: &str,
    ) -> OxiResult<String> {
        Self::activate_software_version_at(&self.data_dir, software_id, version)
    }

    /// 静态无锁版本切换入口（供桌面端 `spawn_blocking` 异步执行注册表与环境变量广播）。
    pub fn activate_software_version_at(
        data_dir: &Path,
        software_id: &str,
        version: &str,
    ) -> OxiResult<String> {
        oxihelm_runtime::activate_software_version(data_dir, software_id, version)
    }
}

/// 决定本地数据目录：优先检测可执行文件同级 `oxihelm-data` 目录（确保桌面快捷方式启动仍生效），
/// 其次检测当前工作目录 `oxihelm-data`，否则回退系统标准应用数据目录。
fn resolve_default_data_dir() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    resolve_data_dir_with(exe_dir.as_deref(), cwd.as_deref())
}

/// 可测试的便携模式数据目录解析函数（exe 同级 > cwd > 系统标准数据目录）。
fn resolve_data_dir_with(exe_dir: Option<&Path>, cwd: Option<&Path>) -> PathBuf {
    if let Some(dir) = exe_dir {
        let candidate = dir.join("oxihelm-data");
        if candidate.is_dir() {
            return candidate;
        }
    }
    if let Some(dir) = cwd {
        let candidate = dir.join("oxihelm-data");
        if candidate.is_dir() {
            return candidate;
        }
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("OxiHelm")
}

/// 生成内置模块能力清单，供工作台概览、CLI 与 MCP 展示。
fn default_module_capabilities() -> Vec<ModuleCapability> {
    let db_count = oxihelm_db::supported_engines().len();
    vec![
        ModuleCapability {
            id: "vault".to_string(),
            name: "零知识加密保险库".to_string(),
            category: "安全底座".to_string(),
            ready: true,
            description: "Argon2id + AES-256-GCM 本地加密 SQLite 存储，内存密钥自动擦除"
                .to_string(),
        },
        ModuleCapability {
            id: "ai-guard".to_string(),
            name: "BYOK AI 助手与三级风控".to_string(),
            category: "AI 风控".to_string(),
            ready: true,
            description: "已接入 DeepSeek/OpenAI/Ollama 对话、建议代码块提取及 L0/L1/L2 强制风控"
                .to_string(),
        },
        ModuleCapability {
            id: "dev-db".to_string(),
            name: "开发工作台（数据库 & Redis）".to_string(),
            category: "开发工作台".to_string(),
            ready: true,
            description: format!(
                "已接入 {} 种高频引擎（MySQL / PostgreSQL / SQLite / Redis）连通探测、对象树、SQL 与键空间执行",
                db_count
            ),
        },
        ModuleCapability {
            id: "ops-ssh".to_string(),
            name: "运维中枢（SSH / SFTP & Docker）".to_string(),
            category: "运维中枢".to_string(),
            ready: true,
            description:
                "已接入纯 Rust russh 终端、SFTP、主机监控及 bollard 本地 Docker 容器/镜像/日志"
                    .to_string(),
        },
        ModuleCapability {
            id: "test-api".to_string(),
            name: "测试实验室（抓包 / API / 压测 / 用例）".to_string(),
            category: "测试实验室".to_string(),
            ready: true,
            description:
                "已打通 MITM 抓包 → API 调试 → 高并发压测 → AI/离线自动化用例与断言报告四步闭环"
                    .to_string(),
        },
        ModuleCapability {
            id: "toolbox".to_string(),
            name: "本地离线工具箱".to_string(),
            category: "实用工具箱".to_string(),
            ready: true,
            description: "已接入端口查杀（风控守卫）、加密 2FA TOTP、JWT/哈希/密码生成与 TCP 探测"
                .to_string(),
        },
        ModuleCapability {
            id: "runtime".to_string(),
            name: "本地软件服务与环境中心".to_string(),
            category: "软件服务".to_string(),
            ready: true,
            description:
                "已接入 12 类运行环境巡检、快捷服务模板、静默进程守护/实时日志与一键建连"
                    .to_string(),
        },
        ModuleCapability {
            id: "cli".to_string(),
            name: "统一命令行工具（oxh）".to_string(),
            category: "生态集成".to_string(),
            ready: true,
            description:
                "已提供 oxh CLI，共享内核与三级风控，支持数据库/SSH/HTTP/压测/用例/Docker/环境巡检与 --json 输出"
                    .to_string(),
        },
        ModuleCapability {
            id: "mcp".to_string(),
            name: "内置 MCP Server 与配置同步".to_string(),
            category: "生态集成".to_string(),
            ready: true,
            description: "已接入本地 stdio MCP Server（默认只读安全模式，14 工具 + 3 资源）与 E2EE .oxhvault 加密备份/恢复"
                .to_string(),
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
                ssh_tunnel_connection_id: None,
                ssl_mode: None,
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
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
                ssh_tunnel_connection_id: None,
                ssl_mode: None,
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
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

    #[tokio::test]
    async fn test_core_ssh_exec_risk_guard_blocks_rm_rf() {
        let dir = std::env::temp_dir().join(format!(
            "oxihelm_core_ssh_guard_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize("SshGuard#2026").unwrap();

        let ssh_conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: "测试跳板机".to_string(),
                kind: ConnectionKind::Ssh,
                env: EnvironmentTag::Prod,
                host: "127.0.0.1".to_string(),
                port: 22,
                username: Some("root".to_string()),
                database: None,
                color: None,
                notes: None,
                ssh_tunnel_connection_id: None,
                ssl_mode: None,
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
                secret_payload: Some("dummy-pass".to_string()),
            })
            .unwrap();

        // 未确认高危 rm -rf 必须在建立 SSH 连接之前就被服务端强行拦截
        let res = core
            .ssh_exec_command(SshExecInput {
                connection_id: ssh_conn.id.clone(),
                command: "rm -rf /var/www".to_string(),
                confirmed: false,
                confirm_phrase: None,
            })
            .await;
        assert!(matches!(res, Err(OxiError::RiskBlocked(_))));

        // 口令不匹配同样必须拦截
        let res2 = core
            .ssh_exec_command(SshExecInput {
                connection_id: ssh_conn.id,
                command: "rm -rf /var/www".to_string(),
                confirmed: true,
                confirm_phrase: Some("WRONG".to_string()),
            })
            .await;
        assert!(matches!(res2, Err(OxiError::RiskBlocked(_))));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_resolve_data_dir_portable_precedence() {
        let root = std::env::temp_dir().join(format!(
            "oxihelm_portable_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let exe_dir = root.join("exe_dir");
        let cwd_dir = root.join("cwd_dir");
        std::fs::create_dir_all(exe_dir.join("oxihelm-data")).unwrap();
        std::fs::create_dir_all(cwd_dir.join("oxihelm-data")).unwrap();

        // 1. exe 同级与 cwd 同时存在时，优先 exe 同级
        assert_eq!(
            resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir)),
            exe_dir.join("oxihelm-data")
        );

        // 2. 仅 cwd 存在时使用 cwd
        std::fs::remove_dir_all(exe_dir.join("oxihelm-data")).unwrap();
        assert_eq!(
            resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir)),
            cwd_dir.join("oxihelm-data")
        );

        // 3. 都不存在时回退系统标准应用数据目录
        std::fs::remove_dir_all(cwd_dir.join("oxihelm-data")).unwrap();
        let fallback = resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir));
        assert!(fallback.ends_with("OxiHelm"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
