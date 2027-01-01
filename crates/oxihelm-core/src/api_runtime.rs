//! 本机运行环境巡检、本地服务管理与软件目录安装 API（从 `lib.rs` 拆分）。

use super::*;

impl OxiHelmCore {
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
