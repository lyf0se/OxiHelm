//! 本地 Docker 引擎异步驱动（基于纯 Rust `bollard 0.22`，零 OpenSSL/CMake 依赖）。
//!
//! Windows 优先自动探测 Docker Desktop 与经典 Named Pipe；Unix 使用默认 Socket。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use bollard::query_parameters::{
    InspectContainerOptions, ListContainersOptionsBuilder, ListImagesOptionsBuilder,
    LogsOptionsBuilder, RemoveContainerOptionsBuilder, RemoveImageOptionsBuilder,
    RestartContainerOptionsBuilder, StartContainerOptions, StopContainerOptionsBuilder,
};
use bollard::Docker;
use futures_util::StreamExt;
use oxihelm_types::{
    ConnectionSummary, DockerContainerAction, DockerContainerLogsInput, DockerContainerLogsResult,
    DockerContainerSummary, DockerImageSummary, DockerOverview, DockerPortMapping, OxiError,
    OxiResult,
};

use crate::session::exec_command;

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

            let compose_project = c
                .labels
                .as_ref()
                .and_then(|m| m.get("com.docker.compose.project"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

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
                compose_project,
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

/// 只读查看本地容器详细元数据（`docker inspect` JSON）。
pub async fn inspect_container(container_id: &str) -> OxiResult<String> {
    let cid = container_id.trim();
    if cid.is_empty() {
        return Err(OxiError::Validation("容器 ID 不能为空".to_string()));
    }
    let (docker, _) = connect_local_docker().await?;
    let detail = docker
        .inspect_container(cid, None::<InspectContainerOptions>)
        .await
        .map_err(|e| OxiError::Execution(format!("读取容器详情失败: {e}")))?;
    serde_json::to_string_pretty(&detail)
        .map_err(|e| OxiError::Execution(format!("序列化容器详情失败: {e}")))
}

// ===========================================================================
// 远端 SSH 服务器 Docker 引擎管理（复用全局 `russh` 连接池，零本地 Agent）
// ===========================================================================

/// 校验远端 Docker 容器 ID / 名称，严格拦截 Shell 注入与选项注入。
pub fn validate_docker_container_ref(raw: &str) -> OxiResult<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("容器 ID 不能为空".to_string()));
    }
    if trimmed.starts_with('-') {
        return Err(OxiError::Validation("容器 ID 不得以 `-` 开头".to_string()));
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
    {
        return Err(OxiError::Validation(
            "容器 ID 包含非法字符，已拦截执行".to_string(),
        ));
    }
    Ok(trimmed)
}

/// 校验远端 Docker 镜像 ID 或标签引用，严格拦截 Shell 注入。
pub fn validate_docker_image_ref(raw: &str) -> OxiResult<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("镜像 ID 不能为空".to_string()));
    }
    if trimmed.starts_with('-') {
        return Err(OxiError::Validation("镜像 ID 不得以 `-` 开头".to_string()));
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-' | ':' | '/' | '@'))
    {
        return Err(OxiError::Validation(
            "镜像标识包含非法字符，已拦截执行".to_string(),
        ));
    }
    Ok(trimmed)
}

/// 采集远端 SSH 主机上的 Docker 引擎概览（不可达或未安装时优雅降级返回 `available = false`）。
pub async fn remote_fetch_docker_overview(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<DockerOverview> {
    let endpoint = format!(
        "ssh://{}@{}:{}",
        conn_info.username.as_deref().unwrap_or("root"),
        conn_info.host,
        if conn_info.port == 0 {
            22
        } else {
            conn_info.port
        }
    );
    let cmd = "docker version --format '{{.Server.Version}}|{{.Server.Os}}|{{.Server.Arch}}' 2>&1 && echo '__OXI_DOCKER_SPLIT__' && docker info --format '{{.ContainersRunning}}|{{.Containers}}|{{.Images}}' 2>&1";
    let res = match exec_command(conn_info, secret, cmd).await {
        Ok(r) => r,
        Err(err) => {
            return Ok(DockerOverview {
                available: false,
                endpoint,
                server_version: String::new(),
                os_info: String::new(),
                arch: String::new(),
                containers_running: 0,
                containers_stopped: 0,
                images_count: 0,
                message: format!("SSH 连接失败：{err}"),
            });
        }
    };

    if res.exit_code != 0 || !res.stdout.contains("__OXI_DOCKER_SPLIT__") {
        let hint = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            "远端主机未安装 Docker 或当前 SSH 用户无权访问 docker.sock".to_string()
        };
        return Ok(DockerOverview {
            available: false,
            endpoint,
            server_version: String::new(),
            os_info: String::new(),
            arch: String::new(),
            containers_running: 0,
            containers_stopped: 0,
            images_count: 0,
            message: hint,
        });
    }

    let (ver_part, info_part) = res
        .stdout
        .split_once("__OXI_DOCKER_SPLIT__")
        .unwrap_or(("", ""));
    let ver_line = ver_part
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let info_line = info_part
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");

    let mut ver_cols = ver_line.split('|');
    let server_version = ver_cols.next().unwrap_or("unknown").trim().to_string();
    let os_info = ver_cols.next().unwrap_or("linux").trim().to_string();
    let arch = ver_cols.next().unwrap_or("unknown").trim().to_string();

    let mut info_cols = info_line.split('|');
    let running = info_cols
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let total = info_cols
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(running);
    let images_count = info_cols
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let stopped = total.saturating_sub(running);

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
            "已通过 SSH 连接远端 Docker {server_version}（运行中 {running} / 总容器 {total}）"
        ),
    })
}

/// 列出远端 SSH 主机上的 Docker 容器列表。
pub async fn remote_list_containers(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    include_all: bool,
    query: Option<&str>,
) -> OxiResult<Vec<DockerContainerSummary>> {
    let cmd = if include_all {
        "docker ps -a --no-trunc --format '{{json .}}'"
    } else {
        "docker ps --no-trunc --format '{{json .}}'"
    };
    let res = exec_command(conn_info, secret, cmd).await?;
    if res.exit_code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else {
            res.stdout.trim().to_string()
        };
        return Err(OxiError::Execution(format!("获取远端容器列表失败: {msg}")));
    }
    let items = parse_remote_container_json_lines(&res.stdout);
    Ok(filter_and_sort_containers(items, query))
}

/// 列出远端 SSH 主机上的 Docker 镜像列表。
pub async fn remote_list_images(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    query: Option<&str>,
) -> OxiResult<Vec<DockerImageSummary>> {
    let res = exec_command(
        conn_info,
        secret,
        "docker images --no-trunc --format '{{json .}}'",
    )
    .await?;
    if res.exit_code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else {
            res.stdout.trim().to_string()
        };
        return Err(OxiError::Execution(format!("获取远端镜像列表失败: {msg}")));
    }
    let items = parse_remote_image_json_lines(&res.stdout);
    Ok(filter_and_sort_images(items, query))
}

/// 只读拉取远端 SSH 主机容器最近日志。
pub async fn remote_fetch_container_logs(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &DockerContainerLogsInput,
) -> OxiResult<DockerContainerLogsResult> {
    let cid = validate_docker_container_ref(&input.container_id)?;
    let tail_count = if input.tail == 0 {
        200
    } else {
        input.tail.clamp(1, 1000)
    };
    let ts_flag = if input.timestamps { " -t" } else { "" };
    let cmd = format!("docker logs --tail {tail_count}{ts_flag} -- {cid} 2>&1");

    let start = Instant::now();
    let res = exec_command(conn_info, secret, &cmd).await?;
    let mut raw = res.stdout;
    if !res.stderr.is_empty() {
        if !raw.is_empty() && !raw.ends_with('\n') {
            raw.push('\n');
        }
        raw.push_str(&res.stderr);
    }
    let truncated = raw.len() >= 256 * 1024;
    Ok(DockerContainerLogsResult {
        container_id: cid.to_string(),
        lines: split_log_lines(&raw),
        truncated,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

/// 只读查看远端 SSH 主机容器详细配置（`docker inspect`）。
pub async fn remote_inspect_container(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    container_id: &str,
) -> OxiResult<String> {
    let cid = validate_docker_container_ref(container_id)?;
    let cmd = format!("docker inspect -- {cid}");
    let res = exec_command(conn_info, secret, &cmd).await?;
    if res.exit_code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim()
        } else {
            res.stdout.trim()
        };
        return Err(OxiError::Execution(format!("读取远端容器详情失败: {msg}")));
    }
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&res.stdout) {
        if let Some(first) = val.as_array().and_then(|arr| arr.first()) {
            if let Ok(pretty) = serde_json::to_string_pretty(first) {
                return Ok(pretty);
            }
        }
        if let Ok(pretty) = serde_json::to_string_pretty(&val) {
            return Ok(pretty);
        }
    }
    Ok(res.stdout)
}

/// 执行远端 SSH 主机容器生命周期操作（调用前须经风控校验）。
pub async fn remote_container_action(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    container_id: &str,
    action: DockerContainerAction,
    force: bool,
) -> OxiResult<String> {
    let cid = validate_docker_container_ref(container_id)?;
    let (cmd, done_verb) = match action {
        DockerContainerAction::Start => (format!("docker start -- {cid}"), "已启动"),
        DockerContainerAction::Stop => (format!("docker stop -t 10 -- {cid}"), "已停止"),
        DockerContainerAction::Restart => (format!("docker restart -t 10 -- {cid}"), "已重启"),
        DockerContainerAction::Remove => (
            format!("docker rm{} -- {cid}", if force { " -f" } else { "" }),
            "已移除",
        ),
    };
    let res = exec_command(conn_info, secret, &cmd).await?;
    if res.exit_code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim()
        } else {
            res.stdout.trim()
        };
        return Err(OxiError::Execution(format!("远端容器操作失败: {msg}")));
    }
    Ok(format!("远端容器 {} {done_verb}", shorten_id(cid)))
}

/// 删除远端 SSH 主机 Docker 镜像（调用前须经 L2 风控口令校验）。
pub async fn remote_remove_image(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    image_id: &str,
    force: bool,
) -> OxiResult<String> {
    let id = validate_docker_image_ref(image_id)?;
    let cmd = format!("docker rmi{} -- {id}", if force { " -f" } else { "" });
    let res = exec_command(conn_info, secret, &cmd).await?;
    if res.exit_code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim()
        } else {
            res.stdout.trim()
        };
        return Err(OxiError::Execution(format!("删除远端镜像失败: {msg}")));
    }
    Ok(format!("远端镜像 {} 已删除", shorten_id(id)))
}

/// 解析 `docker ps --format '{{json .}}'` 的 JSON 行输出。
pub fn parse_remote_container_json_lines(stdout: &str) -> Vec<DockerContainerSummary> {
    let mut items = Vec::new();
    for line in stdout.lines().map(str::trim).filter(|l| l.starts_with('{')) {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let get_str = |key: &str| {
            val.get(key)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let id = get_str("ID");
        if id.is_empty() {
            continue;
        }
        let short_id = shorten_id(&id);
        let raw_name = get_str("Names");
        let name = raw_name
            .split(',')
            .next()
            .map(normalize_container_name)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| short_id.clone());
        let image = get_str("Image");
        let state = get_str("State").to_lowercase();
        let status = get_str("Status");
        let ports = parse_cli_ports(&get_str("Ports"));
        let mut networks: Vec<String> = get_str("Networks")
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        networks.sort();
        let compose_project = parse_compose_project_label(&get_str("Labels"));

        items.push(DockerContainerSummary {
            id,
            short_id,
            name,
            image: if image.is_empty() {
                "unknown".to_string()
            } else {
                image
            },
            state: if state.is_empty() {
                "unknown".to_string()
            } else {
                state
            },
            status: if status.is_empty() {
                "—".to_string()
            } else {
                status
            },
            created_ts: 0,
            ports,
            networks,
            compose_project,
        });
    }
    items
}

/// 解析 `docker images --format '{{json .}}'` 的 JSON 行输出（按镜像 ID 合并多标签）。
pub fn parse_remote_image_json_lines(stdout: &str) -> Vec<DockerImageSummary> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, DockerImageSummary> = HashMap::new();

    for line in stdout.lines().map(str::trim).filter(|l| l.starts_with('{')) {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let get_str = |key: &str| {
            val.get(key)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let id = get_str("ID");
        if id.is_empty() {
            continue;
        }
        let repo = get_str("Repository");
        let tag = get_str("Tag");
        let repo_tag = match (repo.is_empty(), tag.is_empty()) {
            (true, true) => "<none>:<none>".to_string(),
            (false, true) => format!("{repo}:<none>"),
            (true, false) => format!("<none>:{tag}"),
            (false, false) => format!("{repo}:{tag}"),
        };
        let size_bytes = parse_human_size(&get_str("Size"));

        if let Some(existing) = map.get_mut(&id) {
            if !existing.repo_tags.contains(&repo_tag) {
                existing.repo_tags.push(repo_tag);
            }
        } else {
            order.push(id.clone());
            map.insert(
                id.clone(),
                DockerImageSummary {
                    short_id: shorten_id(&id),
                    id,
                    repo_tags: vec![repo_tag],
                    size_bytes,
                    created_ts: 0,
                    containers: -1,
                },
            );
        }
    }

    order.into_iter().filter_map(|id| map.remove(&id)).collect()
}

/// 从 `docker ps` 的 `Labels` 逗号分隔键值对中提取 Compose 项目名。
pub fn parse_compose_project_label(labels: &str) -> Option<String> {
    for part in labels.split(',') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix("com.docker.compose.project=") {
            let v = val.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// 解析 Docker CLI 的端口列字符串（如 `0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp`）。
pub fn parse_cli_ports(raw: &str) -> Vec<DockerPortMapping> {
    let mut out = Vec::new();
    for segment in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((host_part, container_part)) = segment.split_once("->") {
            let (priv_str, proto) = container_part
                .split_once('/')
                .unwrap_or((container_part, "tcp"));
            let Ok(private_port) = priv_str.trim().parse::<u16>() else {
                continue;
            };
            let (ip, public_port) = if let Some((ip_part, pub_str)) = host_part.rsplit_once(':') {
                (
                    Some(ip_part.trim().to_string()).filter(|s| !s.is_empty()),
                    pub_str.trim().parse::<u16>().ok(),
                )
            } else {
                (None, host_part.trim().parse::<u16>().ok())
            };
            out.push(DockerPortMapping {
                ip,
                private_port,
                public_port,
                protocol: proto.trim().to_lowercase(),
            });
        } else {
            let (priv_str, proto) = segment.split_once('/').unwrap_or((segment, "tcp"));
            let Ok(private_port) = priv_str.trim().parse::<u16>() else {
                continue;
            };
            out.push(DockerPortMapping {
                ip: None,
                private_port,
                public_port: None,
                protocol: proto.trim().to_lowercase(),
            });
        }
    }
    out
}

/// 将 Docker CLI 输出的体积文本（如 `142MB` / `1.25GB` / `512kB`）解析为字节数。
pub fn parse_human_size(raw: &str) -> i64 {
    let s = raw.trim();
    if s.is_empty() {
        return 0;
    }
    let idx = s
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(s.len());
    let Ok(num) = s[..idx].parse::<f64>() else {
        return 0;
    };
    let unit = s[idx..].trim().to_ascii_lowercase();
    let factor = match unit.as_str() {
        "b" | "" => 1.0,
        "kb" | "kib" => 1024.0,
        "mb" | "mib" => 1024.0 * 1024.0,
        "gb" | "gib" => 1024.0 * 1024.0 * 1024.0,
        "tb" | "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    (num * factor).round() as i64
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
                || c.compose_project
                    .as_deref()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&q)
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
                compose_project: None,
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
                compose_project: Some("cache-stack".into()),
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
                compose_project: Some("db-stack".into()),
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

    #[test]
    fn test_remote_docker_parsers_and_ref_validation() {
        assert!(validate_docker_container_ref("app_web-1.prod").is_ok());
        assert!(validate_docker_container_ref("-f").is_err());
        assert!(validate_docker_container_ref("web; rm -rf /").is_err());
        assert!(validate_docker_container_ref("$(id)").is_err());

        assert!(validate_docker_image_ref("ghcr.io/org/app:v1.2.3").is_ok());
        assert!(validate_docker_image_ref("sha256:abcdef123456").is_ok());
        assert!(validate_docker_image_ref("nginx && id").is_err());

        let ports = parse_cli_ports("0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp");
        assert_eq!(ports.len(), 3);
        assert_eq!(ports[0].public_port, Some(8080));
        assert_eq!(ports[0].private_port, 80);
        assert_eq!(ports[2].public_port, None);
        assert_eq!(ports[2].private_port, 443);

        let project = parse_compose_project_label(
            "com.docker.compose.service=api,com.docker.compose.project=shop-prod,maintainer=ops",
        );
        assert_eq!(project.as_deref(), Some("shop-prod"));

        assert_eq!(parse_human_size("142MB"), 142 * 1024 * 1024);
        assert_eq!(
            parse_human_size("1.5GB"),
            (1.5 * 1024.0 * 1024.0 * 1024.0) as i64
        );

        let ps_out = r#"{"ID":"a1b2c3d4e5f60000","Names":"shop-api-1","Image":"shop/api:1.0","State":"running","Status":"Up 3 hours","Ports":"0.0.0.0:3000->3000/tcp","Networks":"shop_default","Labels":"com.docker.compose.project=shop-prod"}"#;
        let parsed = parse_remote_container_json_lines(ps_out);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "shop-api-1");
        assert_eq!(parsed[0].compose_project.as_deref(), Some("shop-prod"));
        assert_eq!(parsed[0].ports[0].public_port, Some(3000));

        let img_out = concat!(
            r#"{"ID":"sha256:1111222233334444","Repository":"nginx","Tag":"1.27","Size":"187MB"}"#,
            "\n",
            r#"{"ID":"sha256:1111222233334444","Repository":"nginx","Tag":"latest","Size":"187MB"}"#
        );
        let imgs = parse_remote_image_json_lines(img_out);
        assert_eq!(imgs.len(), 1);
        assert_eq!(imgs[0].repo_tags, vec!["nginx:1.27", "nginx:latest"]);
    }
}
