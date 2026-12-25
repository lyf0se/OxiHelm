//! OxiHelm 本地软件服务管理、托管进程日志守护与本机运行环境巡检引擎（Phase 3.1）。

pub mod catalog;
pub mod detect;
pub mod env_switch;
pub mod manager;
pub mod service_bootstrap;
pub mod software;

pub use catalog::builtin_service_templates;
pub use detect::detect_local_runtimes;
pub use manager::RuntimeServiceManager;
pub use service_bootstrap::{prepare_and_start_software_service, supports_quick_service};
pub use software::{
    activate_software_version, clean_version_folder, clear_software_logs, get_install_dir,
    has_portable_download, install_software, is_winget_already_installed, open_install_dir,
    open_software_dir, open_software_homepage, parse_concise_version, probe_software_catalog,
    read_software_config, read_software_logs, set_install_dir, uninstall_software_version,
    write_software_config, SoftwareInstallManager,
};

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::SaveManagedServiceInput;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn unique_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("oxihelm-runtime-{tag}-{nanos}"))
    }

    #[tokio::test]
    async fn test_detect_local_runtimes_and_catalog() {
        let runtimes = detect_local_runtimes().await;
        assert_eq!(runtimes.len(), 12);
        assert!(
            runtimes.iter().any(|r| r.id == "rustc" && r.installed),
            "当前开发环境应检测到 rustc"
        );
        let templates = builtin_service_templates();
        assert_eq!(templates.len(), 6);
        assert!(templates.iter().any(|t| t.id == "postgres-18"));
    }

    #[tokio::test]
    async fn test_managed_service_lifecycle_start_logs_restart_stop_delete() {
        let dir = unique_dir("lifecycle");
        let mgr = RuntimeServiceManager::new(dir.clone());

        #[cfg(target_os = "windows")]
        let (cmd, args) = (
            "cmd".to_string(),
            vec![
                "/C".to_string(),
                "echo OXI_RUNTIME_READY & ping -n 31 127.0.0.1 >NUL".to_string(),
            ],
        );
        #[cfg(not(target_os = "windows"))]
        let (cmd, args) = (
            "sh".to_string(),
            vec![
                "-c".to_string(),
                "echo OXI_RUNTIME_READY; sleep 30".to_string(),
            ],
        );

        let saved = mgr
            .save_service(SaveManagedServiceInput {
                id: None,
                name: "占位测试服务".to_string(),
                category: "研发辅助".to_string(),
                command: cmd,
                args,
                working_dir: None,
                port: None,
                env_vars: vec![],
                notes: Some("用于生命周期测试".to_string()),
            })
            .unwrap();

        let msg = mgr.start_service(&saved.id).unwrap();
        assert!(msg.contains("已启动"));

        // 等待后台读线程采集输出（放宽至 10 秒兼容 CI 共享节点调度）
        let mut saw_ready = false;
        let mut first_pid = None;
        let mut last_lines = Vec::new();
        for _ in 0..100 {
            let list = mgr.list_services().await.unwrap();
            let st = list.iter().find(|s| s.config.id == saved.id).unwrap();
            assert!(st.running);
            first_pid = st.pid;
            let logs = mgr.get_service_logs(&saved.id, 100);
            if logs.lines.iter().any(|l| l.contains("OXI_RUNTIME_READY")) {
                saw_ready = true;
                break;
            }
            last_lines = logs.lines;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            saw_ready,
            "未捕获到子进程预期输出 OXI_RUNTIME_READY，实际日志: {last_lines:?}"
        );

        // 重启后应生成新 PID
        mgr.restart_service(&saved.id).unwrap();
        let list_after_restart = mgr.list_services().await.unwrap();
        let st2 = list_after_restart
            .iter()
            .find(|s| s.config.id == saved.id)
            .unwrap();
        assert!(st2.running);
        assert!(st2.pid.is_some());
        if let (Some(p1), Some(p2)) = (first_pid, st2.pid) {
            assert_ne!(p1, p2);
        }

        // 停止与删除
        mgr.stop_service(&saved.id).unwrap();
        let list_stopped = mgr.list_services().await.unwrap();
        assert!(!list_stopped[0].running);

        mgr.delete_service(&saved.id).unwrap();
        assert!(mgr.list_services().await.unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_software_catalog_39_and_install_dir_and_config() {
        let dir = unique_dir("software39");
        let items = probe_software_catalog(&dir, &[]).await;
        assert_eq!(items.len(), 39);

        // 校验唯一 ID、HTTPS 官网及 6 大分类精确数量
        let mut ids = std::collections::HashSet::new();
        let mut counts = std::collections::HashMap::<&str, usize>::new();
        for item in &items {
            assert!(ids.insert(item.id.as_str()), "重复软件 ID: {}", item.id);
            assert!(
                item.homepage.starts_with("https://"),
                "非 HTTPS 官网: {}",
                item.homepage
            );
            *counts.entry(item.category.as_str()).or_insert(0) += 1;
        }
        assert_eq!(counts.get("Web 服务器").copied(), Some(6));
        assert_eq!(counts.get("数据库服务器").copied(), Some(6));
        assert_eq!(counts.get("缓存 & 消息队列").copied(), Some(3));
        assert_eq!(counts.get("语言 & 运行时").copied(), Some(16));
        assert_eq!(counts.get("AI 编码").copied(), Some(6));
        assert_eq!(counts.get("对象存储").copied(), Some(2));

        // 验证安装目录读写 roundtrip
        let custom_apps = dir.join("custom-apps");
        let saved_dir = set_install_dir(&dir, &custom_apps.to_string_lossy()).unwrap();
        assert!(saved_dir.exists);
        assert_eq!(saved_dir.install_dir, custom_apps.to_string_lossy());
        assert_eq!(get_install_dir(&dir).install_dir, saved_dir.install_dir);

        // 验证受控配置文件读写 roundtrip（Nginx 默认模板 + 写入覆盖）
        let cfg_initial = read_software_config(&dir, "nginx").unwrap();
        assert!(!cfg_initial.exists);
        assert!(cfg_initial.content.contains("worker_processes"));
        let updated = write_software_config(&dir, "nginx", "worker_processes 2;\n").unwrap();
        assert!(updated.exists);
        let cfg_reloaded = read_software_config(&dir, "nginx").unwrap();
        assert!(cfg_reloaded.exists);
        assert_eq!(cfg_reloaded.content, "worker_processes 2;\n");

        // 验证简洁版本号解析
        assert_eq!(parse_concise_version("v24.22.0"), "v24.22.0");
        assert_eq!(
            parse_concise_version("go version go1.24.2 windows/amd64"),
            "v1.24.2"
        );
        assert_eq!(
            parse_concise_version("git version 2.56.0.windows.2"),
            "v2.56.0.windows.2"
        );
        assert_eq!(parse_concise_version("Python 3.12.15"), "v3.12.15");
        assert_eq!(
            parse_concise_version("Server version: Apache/2.4.63 (Win64)"),
            "v2.4.63"
        );
        assert_eq!(
            parse_concise_version("nginx version: nginx/1.26.3"),
            "v1.26.3"
        );
        assert_eq!(
            parse_concise_version(
                r"C:\Program Files\MySQL\MySQL Server 8.4\bin\mysqld.exe  Ver 8.4.9 for Win64 on x86_64"
            ),
            "v8.4.9"
        );

        #[cfg(target_os = "windows")]
        for (id, ver) in [
            ("mysql", "v8.4.4"),
            ("apache", "v2.4.72"),
            ("redis", "v7.4.2"),
            ("mongodb", "v8.0.6"),
            ("postgresql", "v17.4"),
            ("mariadb", "v11.7.2"),
            ("nginx", "v1.28.0"),
            ("rustfs", "v1.0.7"),
            ("ruby", "v3.4.2-1"),
            ("dotnet", "v9.0.201"),
            ("erlang", "v27.3"),
            ("flutter", "v3.29.2"),
            ("perl", "v5.40.0.1"),
            ("zig", "v0.14.0"),
            ("rust", "rustup"),
        ] {
            assert!(
                has_portable_download(id, ver),
                "Windows 应支持 {id} {ver} 便携包直链下载"
            );
        }

        // 验证 WinGet 已安装退出码与输出识别
        assert!(is_winget_already_installed(Some(-1978335189), ""));
        assert!(is_winget_already_installed(Some(-1978335135), ""));
        assert!(is_winget_already_installed(
            Some(1),
            "Found an existing package already installed. No available upgrade found."
        ));
        assert!(!is_winget_already_installed(Some(1), "Network error"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_custom_install_dir_probe_uninstall_and_cancel() {
        let dir = unique_dir("custom-install");
        let custom_ver_dir = dir.join("my-custom-apps").join("rustfs").join("1.0.7");
        std::fs::create_dir_all(&custom_ver_dir).unwrap();
        let bin_name = if cfg!(target_os = "windows") {
            "rustfs.exe"
        } else {
            "rustfs"
        };
        std::fs::write(custom_ver_dir.join(bin_name), b"stub").unwrap();

        // 写入自定义安装路径映射（模拟便携包安装记录）
        let settings_json = serde_json::json!({
            "installDir": dir.join("default-apps").to_string_lossy(),
            "installedVersions": {
                "rustfs": {
                    "1.0.7": custom_ver_dir.to_string_lossy()
                }
            }
        });
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("soft_services_settings.json"),
            serde_json::to_string_pretty(&settings_json).unwrap(),
        )
        .unwrap();

        // 切换默认安装目录不应丢失已记录的自定义路径映射
        let other_root = dir.join("other-apps");
        set_install_dir(&dir, &other_root.to_string_lossy()).unwrap();

        let items = probe_software_catalog(&dir, &[]).await;
        let rustfs = items.iter().find(|i| i.id == "rustfs").unwrap();
        assert!(rustfs.installed, "应探测到自定义目录中已安装的 RustFS");
        assert_eq!(rustfs.installed_version.as_deref(), Some("v1.0.7"));
        let v107 = rustfs
            .available_versions
            .iter()
            .find(|v| v.version == "v1.0.7")
            .unwrap();
        assert!(v107.installed);
        assert_eq!(
            v107.install_path.as_deref(),
            Some(custom_ver_dir.to_string_lossy().as_ref())
        );

        // 安全卸载自定义路径并清理记录
        uninstall_software_version(&dir, "rustfs", "v1.0.7").unwrap();
        assert!(!custom_ver_dir.exists());

        // 验证取消不存在的任务返回 false
        let mgr = SoftwareInstallManager::new();
        assert!(!mgr.cancel_install("rustfs"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_start_install_without_tokio_returns_err_instead_of_panic() {
        let dir = unique_dir("no-tokio");
        let mgr = SoftwareInstallManager::new();
        let res = mgr.start_install(
            dir.clone(),
            "rustfs",
            Some("v1.0.7".to_string()),
            None,
            false,
        );
        assert!(res.is_err(), "无 Tokio 运行时上下文时应返回 Err 而非 panic");
        assert!(mgr.list_tasks().is_empty(), "失败时不应向任务表写入脏记录");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_find_bin_sbin_cmd_and_infer_root_and_install_mode() {
        let dir = unique_dir("sbin-cmd");
        let rmq_sbin = dir.join("rabbitmq_server-4.0.7").join("sbin");
        std::fs::create_dir_all(&rmq_sbin).unwrap();
        let rmq_bin = if cfg!(target_os = "windows") {
            "rabbitmq-server.bat"
        } else {
            "rabbitmq-server"
        };
        std::fs::write(rmq_sbin.join(rmq_bin), b"@echo off").unwrap();
        assert!(
            software::find_bin_in_dir(&dir, &["rabbitmq-server"]).is_some(),
            "应探测到 sbin/rabbitmq-server"
        );

        let git_cmd = dir.join("MinGit-2.48.1").join("cmd");
        std::fs::create_dir_all(&git_cmd).unwrap();
        let git_bin = if cfg!(target_os = "windows") {
            "git.exe"
        } else {
            "git"
        };
        std::fs::write(git_cmd.join(git_bin), b"stub").unwrap();
        assert!(
            software::find_bin_in_dir(&dir, &["git"]).is_some(),
            "应探测到 cmd/git"
        );

        // 严禁返回盘符根目录
        #[cfg(target_os = "windows")]
        assert!(
            software::infer_root_dir(std::path::Path::new(r"D:\mysql"), "mysql", "8.4.4").is_none()
        );
        #[cfg(not(target_os = "windows"))]
        assert!(
            software::infer_root_dir(std::path::Path::new("/mysql"), "mysql", "8.4.4").is_none()
        );

        // 校验 install_mode 分类准确
        let items = probe_software_catalog(&dir, &[]).await;
        let claude = items.iter().find(|i| i.id == "claude-code").unwrap();
        assert_eq!(claude.install_mode, "package_manager");
        #[cfg(target_os = "windows")]
        {
            let franken = items.iter().find(|i| i.id == "frankenphp").unwrap();
            assert_eq!(franken.install_mode, "manual");
            let mysql = items.iter().find(|i| i.id == "mysql").unwrap();
            assert_eq!(mysql.install_mode, "portable");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
