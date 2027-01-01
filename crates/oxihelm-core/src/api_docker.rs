//! 本地 / 远端 SSH 主机 Docker 容器与镜像运维 API（从 `lib.rs` 拆分）。

use super::*;

impl OxiHelmCore {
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
}
