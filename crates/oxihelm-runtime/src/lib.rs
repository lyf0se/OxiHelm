//! OxiHelm 本地软件服务管理、托管进程日志守护与本机运行环境巡检引擎（Phase 3.1）。

pub mod catalog;
pub mod detect;
pub mod manager;
pub mod software;

pub use catalog::builtin_service_templates;
pub use detect::detect_local_runtimes;
pub use manager::RuntimeServiceManager;
pub use software::{
    get_install_dir, install_software, open_install_dir, open_software_homepage,
    parse_concise_version, probe_software_catalog, read_software_config, set_install_dir,
    write_software_config,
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

        let _ = std::fs::remove_dir_all(&dir);
    }
}
