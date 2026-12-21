//! 本地 Docker 引擎异步驱动（基于纯 Rust `bollard 0.22`，零 OpenSSL/CMake 依赖）。
//!
//! Windows 优先自动探测 Docker Desktop 与经典 Named Pipe；Unix 使用默认 Socket。

use std::time::{Duration, Instant};

use bollard::query_parameters::{
    ListContainersOptionsBuilder, ListImagesOptionsBuilder, LogsOptionsBuilder,
    RemoveContainerOptionsBuilder, RemoveImageOptionsBuilder, RestartContainerOptionsBuilder,
    StartContainerOptions, StopContainerOptionsBuilder,
};
use bollard::Docker;
use futures_util::StreamExt;
use oxihelm_types::{
    DockerContainerAction, DockerContainerLogsInput, DockerContainerLogsResult,
    DockerContainerSummary, DockerImageSummary, DockerOverview, DockerPortMapping, OxiError,
    OxiResult,
};

/// 单次 Docker 引擎连通探测超时。
const PING_TIMEOUT: Duration = Duration::from_secs(4);
/// 单次拉取容器日志的超时上限。
const LOGS_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次容器日志最大收集字节数（512 KB），防止超大日志拖垮界面。
const MAX_LOG_BYTES: usize = 512 * 1024;

/// 探测并连接本地活跃的 Docker 守护进程，返回客户端与实际命中的端点名称。
pub async fn connect_local_docker() -> OxiResult<(Docker, String)> {
    // 1. 优先遵循环境变量 / 默认本地端点
    if let Ok(docker) = Docker::connect_with_local_defaults() {
        if ping_ok(&docker).await {
            #[cfg(target_os = "windows")]
            let label = std::env::var("DOCKER_HOST")
                .unwrap_or_else(|_| "npipe:////./pipe/docker_engine (default)".to_string());
            #[cfg(not(target_os = "windows"))]
            let label = std::env::var("DOCKER_HOST")
                .unwrap_or_else(|_| "unix:///var/run/docker.sock".to_string());
            return Ok((docker, label));
        }
    }

    // 2. Windows 下额外依次尝试 Docker Desktop Linux 引擎与传统引擎命名管道
    #[cfg(target_os = "windows")]
    {
        for pipe in [
            "//./pipe/dockerDesktopLinuxEngine",
            "//./pipe/docker_engine",
        ] {
            if let Ok(docker) =
                Docker::connect_with_named_pipe(pipe, 30, bollard::API_DEFAULT_VERSION)
            {
                if ping_ok(&docker).await {
                    return Ok((docker, format!("npipe://{pipe}")));
                }
            }
        }
    }

    Err(OxiError::Execution(
        "未检测到运行中的本地 Docker 引擎，请先启动 Docker Desktop 或 dockerd 服务".to_string(),
    ))
}

async fn ping_ok(docker: &Docker) -> bool {
    matches!(
        tokio::time::timeout(PING_TIMEOUT, docker.ping()).await,
        Ok(Ok(_))
    )
}

/// 采集本地 Docker 引擎概览（不可达时优雅返回 `available = false`，不抛出致命错误）。
pub async fn fetch_docker_overview() -> OxiResult<DockerOverview> {
    let (docker, endpoint) = match connect_local_docker().await {
        Ok(pair) => pair,
        Err(msg) => {
            return Ok(DockerOverview {
                available: false,
                endpoint: "local".to_string(),
                server_version: String::new(),
                os_info: String::new(),
                arch: String::new(),
                containers_running: 0,
                containers_stopped: 0,
                images_count: 0,
                message: msg.to_string(),
            });
        }
    };

    let version_info = docker
        .version()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Docker 版本信息失败: {e}")))?;
    let sys_info = docker
        .info()
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Docker 系统信息失败: {e}")))?;

    let server_version = version_info
        .version
        .unwrap_or_else(|| "unknown".to_string());
    let os_info = sys_info
        .operating_system
        .or(version_info.os)
        .unwrap_or_else(|| "unknown".to_string());
    let arch = sys_info
        .architecture
        .or(version_info.arch)
        .unwrap_or_else(|| "unknown".to_string());

    let total_containers = sys_info.containers.unwrap_or(0).max(0) as u64;
    let running = sys_info.containers_running.unwrap_or(0).max(0) as u64;
    let stopped = total_containers.saturating_sub(running);
    let images_count = sys_info.images.unwrap_or(0).max(0) as u64;

    Ok(DockerOverview {
        available: true,
        endpoint,
        server_version: server_version.clone(),
        os_info,
        arch,
        containers_running: running,
        containers_stopped: stopped,
        images_count,
        message: format!(
            "已连接 Docker {server_version}（运行中 {running} / 总容器 {total_containers}）"
        ),
    })
}

/// 列出本地 Docker 容器（支持包含已停止容器及关键字模糊过滤）。
pub async fn list_containers(
    include_all: bool,
    query: Option<&str>,
) -> OxiResult<Vec<DockerContainerSummary>> {
    let (docker, _) = connect_local_docker().await?;
    let opts = ListContainersOptionsBuilder::default()
        .all(include_all)
        .build();
    let raw = docker
        .list_containers(Some(opts))
        .await
        .map_err(|e| OxiError::Execution(format!("获取容器列表失败: {e}")))?;

    let items: Vec<DockerContainerSummary> = raw
        .into_iter()
        .map(|c| {
            let id = c.id.unwrap_or_default();
            let short_id = shorten_id(&id);
            let name = c
                .names
                .and_then(|mut names| {
                    if names.is_empty() {
                        None
                    } else {
                        Some(names.remove(0))
                    }
                })
                .map(|n| normalize_container_name(&n))
                .unwrap_or_else(|| short_id.clone());

            let ports = c
                .ports
                .unwrap_or_default()
                .into_iter()
                .map(|p| DockerPortMapping {
                    ip: p.ip,
                    private_port: p.private_port,
                    public_port: p.public_port,
                    protocol: p
                        .typ
                        .map(|t| t.as_ref().to_lowercase())
                        .unwrap_or_else(|| "tcp".to_string()),
                })
                .collect();

            let networks = c
                .network_settings
                .and_then(|ns| ns.networks)
                .map(|m| {
                    let mut keys: Vec<String> = m.into_keys().collect();
                    keys.sort();
                    keys
                })
                .unwrap_or_default();

            DockerContainerSummary {
                id,
                short_id,
                name,
                image: c.image.unwrap_or_else(|| "unknown".to_string()),
                state: c
                    .state
                    .map(|s| s.as_ref().to_lowercase())
                    .unwrap_or_else(|| "unknown".to_string()),
                status: c.status.unwrap_or_else(|| "—".to_string()),
                created_ts: c.created.unwrap_or(0),
                ports,
                networks,
            }
        })
        .collect();

    Ok(filter_and_sort_containers(items, query))
}

/// 只读拉取指定容器最近日志（带 10 秒超时与 512 KB 体积保护）。
pub async fn fetch_container_logs(
    input: &DockerContainerLogsInput,
) -> OxiResult<DockerContainerLogsResult> {
    let cid = input.container_id.trim();
    if cid.is_empty() {
        return Err(OxiError::Validation("容器 ID 不能为空".to_string()));
    }
    let tail_count = if input.tail == 0 {
        200
    } else {
        input.tail.clamp(1, 1000)
    };
    let tail_str = tail_count.to_string();

    let start = Instant::now();
    let (docker, _) = connect_local_docker().await?;
    let opts = LogsOptionsBuilder::default()
        .stdout(true)
        .stderr(true)
        .timestamps(input.timestamps)
        .tail(&tail_str)
        .build();

    let mut stream = docker.logs(cid, Some(opts));
    let mut raw_buf = String::new();
    let mut truncated = false;

    let collect_res = tokio::time::timeout(LOGS_TIMEOUT, async {
        while let Some(chunk_res) = stream.next().await {
            let chunk =
                chunk_res.map_err(|e| OxiError::Execution(format!("读取容器日志流失败: {e}")))?;
            let text = chunk.to_string();
            let remain = MAX_LOG_BYTES.saturating_sub(raw_buf.len());
            if text.len() > remain {
                // 按字符边界安全截断，避免切碎多字节 UTF-8
                let mut end = remain;
                while end > 0 && !text.is_char_boundary(end) {
                    end -= 1;
                }
                raw_buf.push_str(&text[..end]);
                truncated = true;
                break;
            }
            raw_buf.push_str(&text);
        }
        Ok::<(), OxiError>(())
    })
    .await;

    if let Ok(Err(e)) = collect_res {
        return Err(e);
    }
    if collect_res.is_err() {
        truncated = true;
    }

    let lines = split_log_lines(&raw_buf);
    Ok(DockerContainerLogsResult {
        container_id: cid.to_string(),
        lines,
        truncated,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

/// 执行容器生命周期操作（调用前须已通过 `oxihelm-core` 服务端风控校验）。
pub async fn container_action(
    container_id: &str,
    action: DockerContainerAction,
    force: bool,
) -> OxiResult<String> {
    let cid = container_id.trim();
    if cid.is_empty() {
        return Err(OxiError::Validation("容器 ID 不能为空".to_string()));
    }
    let (docker, _) = connect_local_docker().await?;
    let msg = match action {
        DockerContainerAction::Start => {
            docker
                .start_container(cid, None::<StartContainerOptions>)
                .await
                .map_err(|e| OxiError::Execution(format!("启动容器失败: {e}")))?;
            format!("容器 {} 已启动", shorten_id(cid))
        }
        DockerContainerAction::Stop => {
            let opts = StopContainerOptionsBuilder::default().t(10).build();
            docker
                .stop_container(cid, Some(opts))
                .await
                .map_err(|e| OxiError::Execution(format!("停止容器失败: {e}")))?;
            format!("容器 {} 已停止", shorten_id(cid))
        }
        DockerContainerAction::Restart => {
            let opts = RestartContainerOptionsBuilder::default().t(10).build();
            docker
                .restart_container(cid, Some(opts))
                .await
                .map_err(|e| OxiError::Execution(format!("重启容器失败: {e}")))?;
            format!("容器 {} 已重启", shorten_id(cid))
        }
        DockerContainerAction::Remove => {
            let opts = RemoveContainerOptionsBuilder::default()
                .force(force)
                .build();
            docker
                .remove_container(cid, Some(opts))
                .await
                .map_err(|e| OxiError::Execution(format!("删除容器失败: {e}")))?;
            format!("容器 {} 已移除", shorten_id(cid))
        }
    };
    Ok(msg)
}

/// 列出本地 Docker 镜像并支持关键字模糊过滤。
pub async fn list_images(query: Option<&str>) -> OxiResult<Vec<DockerImageSummary>> {
    let (docker, _) = connect_local_docker().await?;
    let opts = ListImagesOptionsBuilder::default().all(false).build();
    let raw = docker
        .list_images(Some(opts))
        .await
        .map_err(|e| OxiError::Execution(format!("获取镜像列表失败: {e}")))?;

    let items: Vec<DockerImageSummary> = raw
        .into_iter()
        .map(|img| {
            let id = img.id;
            let short_id = shorten_id(&id);
            let repo_tags = if img.repo_tags.is_empty() {
                vec!["<none>:<none>".to_string()]
            } else {
                img.repo_tags
            };
            DockerImageSummary {
                id,
                short_id,
                repo_tags,
                size_bytes: img.size,
                created_ts: img.created,
                containers: img.containers,
            }
        })
        .collect();

    Ok(filter_and_sort_images(items, query))
}

/// 删除本地 Docker 镜像（调用前须已通过 `oxihelm-core` L2 风控口令校验）。
pub async fn remove_image(image_id: &str, force: bool) -> OxiResult<String> {
    let id = image_id.trim();
    if id.is_empty() {
        return Err(OxiError::Validation("镜像 ID 不能为空".to_string()));
    }
    let (docker, _) = connect_local_docker().await?;
    let opts = RemoveImageOptionsBuilder::default().force(force).build();
    docker
        .remove_image(id, Some(opts), None)
        .await
        .map_err(|e| OxiError::Execution(format!("删除镜像失败: {e}")))?;
    Ok(format!("镜像 {} 已删除", shorten_id(id)))
}

/// 规整容器名称（去除 Docker API 默认带的前导 `/`）。
pub fn normalize_container_name(raw: &str) -> String {
    raw.trim().trim_start_matches('/').to_string()
}

/// 将容器或镜像完整 ID（含可选 `sha256:` 前缀）截断为 12 位短 ID。
pub fn shorten_id(id: &str) -> String {
    let stripped = id.trim().strip_prefix("sha256:").unwrap_or(id.trim());
    stripped.chars().take(12).collect()
}

fn split_log_lines(raw: &str) -> Vec<String> {
    raw.lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect()
}

fn filter_and_sort_containers(
    mut items: Vec<DockerContainerSummary>,
    query: Option<&str>,
) -> Vec<DockerContainerSummary> {
    if let Some(q) = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    {
        items.retain(|c| {
            c.name.to_lowercase().contains(&q)
                || c.image.to_lowercase().contains(&q)
                || c.short_id.to_lowercase().contains(&q)
                || c.state.to_lowercase().contains(&q)
        });
    }
    // 运行中容器排在前列，同状态按名称字母序排列
    items.sort_by(|a, b| {
        let a_run = a.state == "running";
        let b_run = b.state == "running";
        b_run
            .cmp(&a_run)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    items
}

fn filter_and_sort_images(
    mut items: Vec<DockerImageSummary>,
    query: Option<&str>,
) -> Vec<DockerImageSummary> {
    if let Some(q) = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    {
        items.retain(|img| {
            img.short_id.to_lowercase().contains(&q)
                || img.repo_tags.iter().any(|t| t.to_lowercase().contains(&q))
        });
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.created_ts));
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_and_shorten_helpers() {
        assert_eq!(normalize_container_name("/mysql"), "mysql");
        assert_eq!(normalize_container_name("redis"), "redis");
        assert_eq!(shorten_id("sha256:abcdef1234567890fedcba"), "abcdef123456");
        assert_eq!(shorten_id("31e448029d05abcd"), "31e448029d05");
    }

    #[test]
    fn test_filter_and_sort_containers_and_images() {
        let containers = vec![
            DockerContainerSummary {
                id: "1".into(),
                short_id: "111".into(),
                name: "zeta".into(),
                image: "nginx:1.27".into(),
                state: "exited".into(),
                status: "Exited".into(),
                created_ts: 1,
                ports: vec![],
                networks: vec![],
            },
            DockerContainerSummary {
                id: "2".into(),
                short_id: "222".into(),
                name: "redis".into(),
                image: "redis:8".into(),
                state: "running".into(),
                status: "Up".into(),
                created_ts: 2,
                ports: vec![],
                networks: vec![],
            },
            DockerContainerSummary {
                id: "3".into(),
                short_id: "333".into(),
                name: "mysql".into(),
                image: "mysql:8.4".into(),
                state: "running".into(),
                status: "Up".into(),
                created_ts: 3,
                ports: vec![],
                networks: vec![],
            },
        ];

        let sorted = filter_and_sort_containers(containers.clone(), None);
        assert_eq!(sorted[0].name, "mysql");
        assert_eq!(sorted[1].name, "redis");
        assert_eq!(sorted[2].name, "zeta");

        let filtered = filter_and_sort_containers(containers, Some("red"));
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "redis");

        let imgs = vec![
            DockerImageSummary {
                id: "a".into(),
                short_id: "aaa".into(),
                repo_tags: vec!["mysql:8.4".into()],
                size_bytes: 100,
                created_ts: 10,
                containers: 1,
            },
            DockerImageSummary {
                id: "b".into(),
                short_id: "bbb".into(),
                repo_tags: vec!["redis:8".into()],
                size_bytes: 50,
                created_ts: 20,
                containers: 1,
            },
        ];
        let img_sorted = filter_and_sort_images(imgs, None);
        assert_eq!(img_sorted[0].repo_tags[0], "redis:8");
    }

    #[test]
    fn test_split_log_lines_handles_crlf() {
        let lines = split_log_lines("line1\r\nline2\nline3");
        assert_eq!(lines, vec!["line1", "line2", "line3"]);
    }
}
