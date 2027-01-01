//! 运维扩展能力 API：网站部署 / SSL 证书 / 网页监控 / 内网穿透（从 `lib.rs` 拆分）。

use super::*;

impl OxiHelmCore {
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
}
