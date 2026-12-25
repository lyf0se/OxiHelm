//! 本机开发运行环境静默巡检（Windows 下严格附加 `CREATE_NO_WINDOW`，绝不闪窗或抢占焦点）。

use std::time::Duration;

use oxihelm_types::LocalRuntimeInfo;
use tokio::process::Command;
use tokio::task::JoinSet;

/// 单项环境探测最大等待时长。
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// 待探测工具链与客户端清单。
struct RuntimeSpec {
    id: &'static str,
    name: &'static str,
    category: &'static str,
    bin: &'static str,
    version_args: &'static [&'static str],
}

const SPECS: &[RuntimeSpec] = &[
    RuntimeSpec {
        id: "rustc",
        name: "Rust (rustc)",
        category: "语言工具链",
        bin: "rustc",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "cargo",
        name: "Cargo",
        category: "语言工具链",
        bin: "cargo",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "node",
        name: "Node.js",
        category: "语言工具链",
        bin: "node",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "pnpm",
        name: "pnpm",
        category: "包管理器",
        bin: "pnpm",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "python",
        name: "Python",
        category: "语言工具链",
        bin: "python",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "go",
        name: "Go",
        category: "语言工具链",
        bin: "go",
        version_args: &["version"],
    },
    RuntimeSpec {
        id: "java",
        name: "Java (JDK)",
        category: "语言工具链",
        bin: "java",
        version_args: &["-version"],
    },
    RuntimeSpec {
        id: "docker",
        name: "Docker CLI",
        category: "容器平台",
        bin: "docker",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "git",
        name: "Git",
        category: "研发工具",
        bin: "git",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "mysql",
        name: "MySQL 客户端",
        category: "数据库客户端",
        bin: "mysql",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "psql",
        name: "PostgreSQL (psql)",
        category: "数据库客户端",
        bin: "psql",
        version_args: &["--version"],
    },
    RuntimeSpec {
        id: "redis-cli",
        name: "Redis CLI",
        category: "数据库客户端",
        bin: "redis-cli",
        version_args: &["--version"],
    },
];

/// 并发静默扫描本机 12 类常见开发运行环境与客户端版本信息。
pub async fn detect_local_runtimes() -> Vec<LocalRuntimeInfo> {
    let live_path = tokio::task::spawn_blocking(crate::env_switch::read_live_system_path)
        .await
        .ok()
        .flatten();
    let mut set = JoinSet::new();
    for (idx, spec) in SPECS.iter().enumerate() {
        let path_override = live_path.clone();
        set.spawn(async move { (idx, probe_single(spec, path_override.as_deref()).await) });
    }

    let mut results = Vec::with_capacity(SPECS.len());
    while let Some(Ok(item)) = set.join_next().await {
        results.push(item);
    }
    results.sort_by_key(|(idx, _)| *idx);
    results.into_iter().map(|(_, info)| info).collect()
}

async fn probe_single(spec: &RuntimeSpec, path_override: Option<&str>) -> LocalRuntimeInfo {
    let version = run_quiet_first_line(spec.bin, spec.version_args, path_override).await;
    match version {
        Some(ver) => {
            let path = locate_executable(spec.bin, path_override).await;
            LocalRuntimeInfo {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                category: spec.category.to_string(),
                installed: true,
                version: ver,
                executable_path: path,
            }
        }
        None => LocalRuntimeInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            category: spec.category.to_string(),
            installed: false,
            version: "未检测到".to_string(),
            executable_path: None,
        },
    }
}

async fn locate_executable(bin: &str, path_override: Option<&str>) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        run_quiet_first_line("where.exe", &[bin], path_override).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        run_quiet_first_line("which", &[bin], path_override).await
    }
}

async fn run_quiet_first_line(
    program: &str,
    args: &[&str],
    path_override: Option<&str>,
) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(p) = path_override {
        cmd.env("PATH", p);
    }
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let output = tokio::time::timeout(PROBE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }

    // Java 等工具会将版本输出到 stderr
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|s| s.chars().take(120).collect())
}
