//! 本地受管软件服务一键初始化与启停编排（MySQL / MariaDB / PostgreSQL / Redis / Nginx / Caddy / MinIO / MongoDB）。
//!
//! 关键工程特性：
//! - 版本隔离运行目录：`<install_dir>/.runtime/<software_id>/<version>/{data,logs,conf}`；
//! - 首次启动数据目录为空时自动静默执行冷初始化（如 `mysqld --initialize-insecure`、`initdb`）；
//! - 启动前 120ms 环回端口冲突检测 + 启动后 600ms 存活校验（若瞬退则返回具体日志尾部定位原因）；
//! - 全部进程统一注册进 `RuntimeServiceManager`，应用退出时随 `shutdown_all()` 彻底清理进程树。

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use oxihelm_types::{
    ManagedServiceStatus, OxiError, OxiResult, SaveManagedServiceInput, ServiceEnvVar,
};
use tokio::net::TcpStream;
use tokio::process::Command;

use crate::manager::RuntimeServiceManager;
use crate::software::{find_bin_in_dir, get_install_dir, resolve_software_version_bin};

/// 首次初始化命令超时（MySQL/PG 初始化最长 90 秒）。
const INIT_TIMEOUT: Duration = Duration::from_secs(90);
/// 启动前端口占用检测超时。
const PORT_CHECK_TIMEOUT: Duration = Duration::from_millis(120);
/// 启动后存活校验等待时间。
const LIVENESS_WAIT: Duration = Duration::from_millis(600);

/// 判断指定软件 ID 是否支持 OxiHelm 一键自动初始化与服务启停。
pub fn supports_quick_service(software_id: &str) -> bool {
    matches!(
        software_id,
        "mysql" | "mariadb" | "postgresql" | "redis" | "nginx" | "caddy" | "minio" | "mongodb"
    )
}

/// 将路径转换为正斜杠形式（MySQL `my.ini` 与 Nginx `nginx.conf` 在 Windows 下必须用 `/` 避免转义失效）。
fn to_slash_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// 生成受管 MySQL / MariaDB 最小配置文件。
pub fn render_mysql_ini(port: u16, data_dir: &Path, log_file: &Path) -> String {
    format!(
        "[mysqld]\nport={port}\nbind-address=127.0.0.1\ndatadir={}\nlog-error={}\ncharacter-set-server=utf8mb4\ncollation-server=utf8mb4_unicode_ci\n",
        to_slash_path(data_dir),
        to_slash_path(log_file),
    )
}

/// 生成受管 Redis 最小配置文件（默认仅监听本机 127.0.0.1）。
pub fn render_redis_conf(port: u16, data_dir: &Path) -> String {
    format!(
        "bind 127.0.0.1\nport {port}\nprotected-mode yes\ndaemonize no\ndir \"{}\"\nappendonly yes\n",
        to_slash_path(data_dir),
    )
}

/// 生成受管 Nginx 最小前台配置文件（`daemon off;` 以便托管管理器追踪 PID 与日志）。
pub fn render_nginx_conf(port: u16, logs_dir: &Path) -> String {
    let logs = to_slash_path(logs_dir);
    format!(
        "daemon off;\nworker_processes 1;\npid {logs}/nginx.pid;\nerror_log {logs}/error.log;\nevents {{ worker_connections 1024; }}\nhttp {{\n  access_log {logs}/access.log;\n  server {{\n    listen 127.0.0.1:{port};\n    server_name localhost;\n    location / {{\n      default_type text/plain;\n      return 200 'OxiHelm Nginx Ready';\n    }}\n  }}\n}}\n"
    )
}

async fn is_port_busy(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    matches!(
        tokio::time::timeout(PORT_CHECK_TIMEOUT, TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

async fn run_silent_init(program: &Path, args: &[String], work_dir: &Path) -> OxiResult<()> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let output = tokio::time::timeout(INIT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| OxiError::Execution("服务首次冷初始化超时（超过 90 秒）".to_string()))?
        .map_err(|e| OxiError::Execution(format!("执行初始化命令失败: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(OxiError::Execution(format!(
            "服务首次数据目录初始化失败: {}",
            detail.chars().take(400).collect::<String>()
        )));
    }
    Ok(())
}

/// 准备版本隔离运行目录、自动冷初始化、端口冲突检查并启动受管服务进程。
pub async fn prepare_and_start_software_service(
    data_dir: &Path,
    manager: &RuntimeServiceManager,
    software_id: &str,
    version: Option<&str>,
    port_override: Option<u16>,
) -> OxiResult<ManagedServiceStatus> {
    if !supports_quick_service(software_id) {
        return Err(OxiError::Validation(format!(
            "软件 `{software_id}` 暂不支持一键初始化启动，请使用「添加为托管服务」自定义命令"
        )));
    }

    let (display_name, category, clean_ver, bin_path, default_port) =
        resolve_software_version_bin(data_dir, software_id, version)?;
    let port = port_override
        .filter(|&p| p > 0)
        .or(default_port)
        .unwrap_or(8080);

    // 若当前已有同软件受管服务正在运行，直接先停止旧实例再重启/切端口
    let existing_list = manager.list_services().await?;
    let service_tag = format!("oxihelm-managed:{software_id}");
    let existing_svc = existing_list.iter().find(|s| {
        s.config
            .notes
            .as_deref()
            .is_some_and(|n| n.contains(&service_tag))
            || s.config.name.eq_ignore_ascii_case(&display_name)
    });

    if let Some(svc) = existing_svc {
        if svc.running {
            let _ = manager.stop_service(&svc.config.id);
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    // 启动前端口冲突检测
    if is_port_busy(port).await {
        return Err(OxiError::Execution(format!(
            "本机端口 {port} 已被其他进程占用，请先释放端口或更换监听端口后重试"
        )));
    }

    // 版本隔离运行目录：<install_dir>/.runtime/<software_id>/<clean_ver>/{data,logs,conf}
    let install_root = PathBuf::from(get_install_dir(data_dir).install_dir);
    let runtime_root = install_root
        .join(".runtime")
        .join(software_id)
        .join(&clean_ver);
    let data_path = runtime_root.join("data");
    let logs_path = runtime_root.join("logs");
    let conf_path = runtime_root.join("conf");
    for d in [&data_path, &logs_path, &conf_path] {
        fs::create_dir_all(d)
            .map_err(|e| OxiError::Execution(format!("创建运行目录失败 ({}): {e}", d.display())))?;
    }

    let bin_dir = bin_path.parent().unwrap_or(&runtime_root).to_path_buf();
    let mut env_vars: Vec<ServiceEnvVar> = Vec::new();
    let mut work_dir = runtime_root.clone();

    let args: Vec<String> = match software_id {
        "mysql" | "mariadb" => {
            let ini_file = conf_path.join("my.ini");
            let err_log = logs_path.join("mysql-error.log");
            fs::write(&ini_file, render_mysql_ini(port, &data_path, &err_log))
                .map_err(|e| OxiError::Execution(format!("写入 my.ini 失败: {e}")))?;

            let data_empty = !data_path.join("mysql").exists();
            if data_empty {
                let init_args = vec![
                    format!("--defaults-file={}", ini_file.display()),
                    "--initialize-insecure".to_string(),
                    format!("--datadir={}", data_path.display()),
                ];
                run_silent_init(&bin_path, &init_args, &bin_dir).await?;
            }
            work_dir = bin_dir.clone();
            vec![
                format!("--defaults-file={}", ini_file.display()),
                "--console".to_string(),
            ]
        }
        "postgresql" => {
            if !data_path.join("PG_VERSION").exists() {
                let initdb = find_bin_in_dir(&bin_dir, &["initdb"]).ok_or_else(|| {
                    OxiError::NotFound(
                        "在 PostgreSQL 安装目录中未找到 initdb 初始化工具".to_string(),
                    )
                })?;
                let init_args = vec![
                    "-D".to_string(),
                    data_path.to_string_lossy().to_string(),
                    "-U".to_string(),
                    "postgres".to_string(),
                    "--encoding=UTF8".to_string(),
                    "--auth=trust".to_string(),
                ];
                run_silent_init(&initdb, &init_args, &bin_dir).await?;
            }
            work_dir = bin_dir.clone();
            vec![
                "-D".to_string(),
                data_path.to_string_lossy().to_string(),
                "-p".to_string(),
                port.to_string(),
                "-h".to_string(),
                "127.0.0.1".to_string(),
            ]
        }
        "redis" => {
            let conf_file = conf_path.join("redis.conf");
            fs::write(&conf_file, render_redis_conf(port, &data_path))
                .map_err(|e| OxiError::Execution(format!("写入 redis.conf 失败: {e}")))?;
            vec![conf_file.to_string_lossy().to_string()]
        }
        "nginx" => {
            let conf_file = conf_path.join("nginx.conf");
            fs::write(&conf_file, render_nginx_conf(port, &logs_path))
                .map_err(|e| OxiError::Execution(format!("写入 nginx.conf 失败: {e}")))?;
            vec![
                "-c".to_string(),
                conf_file.to_string_lossy().to_string(),
                "-p".to_string(),
                runtime_root.to_string_lossy().to_string(),
            ]
        }
        "caddy" => {
            let caddyfile = conf_path.join("Caddyfile");
            if !caddyfile.exists() {
                let body = format!("127.0.0.1:{port} {{\n  respond \"OxiHelm Caddy Ready\"\n}}\n");
                fs::write(&caddyfile, body)
                    .map_err(|e| OxiError::Execution(format!("写入 Caddyfile 失败: {e}")))?;
            }
            vec![
                "run".to_string(),
                "--config".to_string(),
                caddyfile.to_string_lossy().to_string(),
            ]
        }
        "minio" => {
            let console_port = port.saturating_add(1);
            env_vars.push(ServiceEnvVar {
                key: "MINIO_ROOT_USER".to_string(),
                value: "minioadmin".to_string(),
            });
            env_vars.push(ServiceEnvVar {
                key: "MINIO_ROOT_PASSWORD".to_string(),
                value: "minioadmin".to_string(),
            });
            vec![
                "server".to_string(),
                data_path.to_string_lossy().to_string(),
                "--address".to_string(),
                format!("127.0.0.1:{port}"),
                "--console-address".to_string(),
                format!("127.0.0.1:{console_port}"),
            ]
        }
        "mongodb" => vec![
            "--dbpath".to_string(),
            data_path.to_string_lossy().to_string(),
            "--bind_ip".to_string(),
            "127.0.0.1".to_string(),
            "--port".to_string(),
            port.to_string(),
        ],
        _ => unreachable!(),
    };

    let saved = manager.save_service(SaveManagedServiceInput {
        id: existing_svc.map(|s| s.config.id.clone()),
        name: display_name.clone(),
        category,
        command: bin_path.to_string_lossy().to_string(),
        args,
        working_dir: Some(work_dir.to_string_lossy().to_string()),
        port: Some(port),
        env_vars,
        notes: Some(format!(
            "{service_tag} | 版本 {clean_ver} | 数据目录 {}",
            data_path.display()
        )),
    })?;

    manager.start_service(&saved.id)?;

    // 启动后 600ms 存活检查：若子进程立刻退出，提取尾部日志返回清晰报错
    tokio::time::sleep(LIVENESS_WAIT).await;
    let updated_list = manager.list_services().await?;
    let status = updated_list
        .into_iter()
        .find(|s| s.config.id == saved.id)
        .ok_or_else(|| OxiError::Execution("读取已启动服务状态失败".to_string()))?;

    if !status.running {
        let logs = manager.get_service_logs(&saved.id, 12);
        let tail = if logs.lines.is_empty() {
            "进程已退出（未输出日志，请检查端口或数据目录权限）".to_string()
        } else {
            logs.lines.join("\n")
        };
        return Err(OxiError::Execution(format!(
            "{display_name} 启动后立即退出（退出码 {:?}）：\n{tail}",
            status.last_exit_code
        )));
    }

    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_supports_quick_service_and_config_renderers() {
        assert!(supports_quick_service("mysql"));
        assert!(supports_quick_service("postgresql"));
        assert!(supports_quick_service("redis"));
        assert!(supports_quick_service("nginx"));
        assert!(!supports_quick_service("nodejs"));

        let ini = render_mysql_ini(
            3307,
            Path::new(r"D:\Oxi\.runtime\mysql\8.4\data"),
            Path::new(r"D:\Oxi\.runtime\mysql\8.4\logs\err.log"),
        );
        assert!(ini.contains("port=3307"));
        assert!(ini.contains("datadir=D:/Oxi/.runtime/mysql/8.4/data"));
        assert!(!ini.contains('\\'));

        let rconf = render_redis_conf(6380, Path::new(r"D:\Oxi\data"));
        assert!(rconf.contains("port 6380"));
        assert!(rconf.contains("daemonize no"));

        let nconf = render_nginx_conf(8088, Path::new(r"D:\Oxi\logs"));
        assert!(nconf.contains("daemon off;"));
        assert!(nconf.contains("listen 127.0.0.1:8088;"));
    }
}
