//! OxiHelm Tauri 2 桌面端薄壳。
//!
//! 本模块只负责窗口启动、事件推流与 IPC 命令转发，所有业务逻辑、加密保险库与风控规则
//! 均下沉在 `oxihelm-core` 中，确保桌面端、CLI 与 MCP 共享完全一致的内核。

mod commands;
mod desktop_settings;
mod state;
mod updater;
mod window;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use desktop_settings::{is_autostart_enabled, load_desktop_settings};
use oxihelm_core::OxiHelmCore;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};
use window::show_main_window;

#[cfg(target_os = "windows")]
use window::{should_update_rasterization_scale, win_webview_dpi};

pub use state::AppState;

/// 启动 Tauri 2 桌面应用运行时。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let core = OxiHelmCore::open_default().expect("初始化 OxiHelm 本地内核失败");
    let data_dir = core
        .vault_status()
        .map(|s| PathBuf::from(s.data_dir))
        .unwrap_or_else(|_| PathBuf::from("./oxihelm-data"));
    let mut initial_settings = load_desktop_settings(&data_dir);
    initial_settings.auto_start = is_autostart_enabled();
    let initial_tray_visible = initial_settings.tray_enabled;
    // 启动时把持久化的语句超时策略应用到内核（非法旧值已在加载阶段回退默认策略）
    initial_settings.apply_statement_timeout();

    tauri::Builder::default()
        .manage(AppState {
            core,
            data_dir,
            desktop_settings: Mutex::new(initial_settings),
            quitting: AtomicBool::new(false),
            ai_stream_cancels: Mutex::new(HashMap::new()),
            update_download_cancel: Mutex::new(None),
            ssh_output_buffers: Mutex::new(HashMap::new()),
            // 与 tauri.conf.json 默认 "theme": "Light" 对齐，首帧浅色模式跳过重复 set_theme
            last_window_theme: Mutex::new(Some("light".to_string())),
            last_scale_factor: Mutex::new(None),
        })
        .setup(move |app| {
            let sched_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                loop {
                    ticker.tick().await;
                    if let Err(err) = sched_handle
                        .state::<AppState>()
                        .core
                        .run_due_backup_jobs()
                        .await
                    {
                        // 不再吞掉后台调度错误：记录日志并向桌面端推送事件，由前端 toast 显式呈现
                        eprintln!("[OxiHelm] 定时备份调度失败: {err}");
                        let _ = sched_handle.emit("backup-scheduler-error", err.to_string());
                    }
                }
            });
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 OxiHelm", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("OxiHelm")
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => show_main_window(app_handle),
                    "quit" => {
                        let state = app_handle.state::<AppState>();
                        state.quitting.store(true, Ordering::SeqCst);
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            let tray = tray_builder.build(app)?;
            let _ = tray.set_visible(initial_tray_visible);

            // Windows 多屏异 DPI 最小化/还原防缩放跳变护栏
            #[cfg(target_os = "windows")]
            if let Some(main_win) = app.get_webview_window("main") {
                let initial_scale = main_win.scale_factor().unwrap_or(1.0);
                if let Ok(mut guard) = app.state::<AppState>().last_scale_factor.lock() {
                    *guard = Some(initial_scale);
                }
                win_webview_dpi::install_guard(&main_win, initial_scale);
            }

            // 启动兜底：若前端首帧异常未能及时唤醒窗口，1500ms 后自动显示主窗口避免隐身
            let fallback_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                if let Some(w) = fallback_handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        show_main_window(&fallback_handle);
                    }
                }
            });

            // 后台转发 MITM 实时抓包请求事件到前端 WebView
            let app_handle_mitm = app.handle().clone();
            let mut mitm_rx = app.state::<AppState>().core.subscribe_mitm_captures();
            tauri::async_runtime::spawn(async move {
                loop {
                    match mitm_rx.recv().await {
                        Ok(summary) => {
                            let _ = app_handle_mitm.emit("mitm-entry-captured", &summary);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // 后台转发软件下载/安装流式进度事件到前端 WebView
            let app_handle = app.handle().clone();
            let mut install_rx = app
                .state::<AppState>()
                .core
                .subscribe_software_install_events();
            tauri::async_runtime::spawn(async move {
                loop {
                    match install_rx.recv().await {
                        Ok(evt) => {
                            let _ = app_handle.emit("software-install-progress", &evt);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<AppState>();
                let quitting = state.quitting.load(Ordering::SeqCst);
                let should_hide = state
                    .desktop_settings
                    .lock()
                    .map(|cfg| cfg.tray_enabled && cfg.close_to_tray)
                    .unwrap_or(false);
                if !quitting && should_hide {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            #[cfg(target_os = "windows")]
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                // 仅窗口处于非最小化状态时同步真实跨屏 DPI 缩放
                if !window.is_minimized().unwrap_or(false) {
                    let state = window.state::<AppState>();
                    let mut should_apply = false;
                    if let Ok(mut guard) = state.last_scale_factor.lock() {
                        if should_update_rasterization_scale(*guard, *scale_factor) {
                            *guard = Some(*scale_factor);
                            should_apply = true;
                        }
                    }
                    if should_apply {
                        if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                            win_webview_dpi::apply_scale(&wv, *scale_factor);
                        }
                    }
                }
            }
            #[cfg(target_os = "windows")]
            WindowEvent::Resized(size) => {
                // 还原窗口后核对真实缩放倍率（同屏还原不触发任何变更，避免闪烁）
                if size.width > 0 && size.height > 0 && !window.is_minimized().unwrap_or(false) {
                    if let Ok(scale) = window.scale_factor() {
                        let state = window.state::<AppState>();
                        let mut should_apply = false;
                        if let Ok(mut guard) = state.last_scale_factor.lock() {
                            if should_update_rasterization_scale(*guard, scale) {
                                *guard = Some(scale);
                                should_apply = true;
                            }
                        }
                        if should_apply {
                            if let Some(wv) = window.app_handle().get_webview_window(window.label())
                            {
                                win_webview_dpi::apply_scale(&wv, scale);
                            }
                        }
                    }
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::get_app_overview,
            commands::app::set_window_theme,
            commands::app::show_app_window,
            commands::app::get_desktop_settings,
            commands::app::save_desktop_settings,
            commands::update::check_app_update,
            commands::update::download_app_update,
            commands::update::cancel_app_update_download,
            commands::update::install_app_update,
            commands::app::open_external_url,
            commands::vault::vault_initialize,
            commands::vault::vault_unlock,
            commands::vault::vault_lock,
            commands::vault::vault_export_bundle,
            commands::vault::vault_import_bundle,
            commands::vault::vault_change_password,
            commands::vault::audit_list_logs,
            commands::vault::mcp_client_config,
            commands::connections::list_connections,
            commands::connections::save_connection,
            commands::connections::test_connection_draft,
            commands::connections::delete_connection,
            commands::connections::assess_command_risk,
            commands::connections::connections_preview_external_import,
            commands::connections::connections_import_external,
            commands::db::db_test_connection,
            commands::db::db_schema_tree,
            commands::db::db_list_database_tables,
            commands::db::db_list_database_objects,
            commands::db::db_table_structure,
            commands::db::db_table_columns_bulk,
            commands::db::db_execute_query,
            commands::db::db_cancel_query,
            commands::db::db_explain_query,
            commands::db::db_field_lineage,
            commands::db::db_database_docs,
            commands::db::db_list_sessions,
            commands::db::db_kill_session,
            commands::db::db_execute_batch_tx,
            commands::db::mongo_query_documents,
            commands::db::mongo_insert_document,
            commands::db::mongo_update_document,
            commands::db::mongo_delete_document,
            commands::db::mongo_aggregate,
            commands::db::mongo_list_indexes,
            commands::db::mongo_create_index,
            commands::db::mongo_drop_index,
            commands::db::mongo_create_collection,
            commands::db::mongo_drop_collection,
            commands::db::mongo_rename_collection,
            commands::db::mongo_bulk_insert,
            commands::db::mongo_bulk_update,
            commands::db::mongo_bulk_delete,
            commands::db::mongo_restore_bson,
            commands::db::mongo_cancel_task,
            commands::db::db_list_triggers,
            commands::excel::db_export_excel,
            commands::tx::db_execute_multi_result,
            commands::tx::db_begin_transaction,
            commands::tx::db_execute_in_transaction,
            commands::tx::db_commit_transaction,
            commands::tx::db_rollback_transaction,
            commands::backup::db_list_backup_jobs,
            commands::backup::db_save_backup_job,
            commands::backup::db_delete_backup_job,
            commands::backup::db_run_backup_job_now,
            commands::backup::db_restore_sql_backup,
            commands::backup::db_restore_sql_backup_tables,
            commands::db::db_open_local_data_file,
            commands::db::db_query_local_data_file,
            commands::db::db_close_local_data_file,
            commands::db::db_dump_sql,
            commands::db::db_import_sql,
            commands::db::db_preview_data_file,
            commands::db::db_import_data_file,
            commands::db::db_cancel_sql_io,
            commands::transfer::db_transfer_data,
            commands::transfer::db_cancel_transfer,
            commands::dialogs::pick_open_file,
            commands::dialogs::pick_save_file,
            commands::dialogs::pick_directory,
            commands::redis::redis_scan_keys,
            commands::redis::redis_key_detail,
            commands::redis::redis_execute_command,
            commands::redis::redis_save_key,
            commands::redis::redis_delete_key,
            commands::redis::redis_scan_keys_page,
            commands::redis::redis_delete_keys,
            commands::redis::redis_set_key_ttl,
            commands::redis::redis_slowlog,
            commands::redis::redis_backup_to_file,
            commands::redis::redis_restore_from_file,
            commands::redis::redis_transfer_keys,
            commands::redis::redis_cancel_task,
            commands::http::http_send_request,
            commands::http::http_parse_curl,
            commands::http::http_export_curl,
            commands::http::list_http_requests,
            commands::http::save_http_request,
            commands::http::delete_http_request,
            commands::test::test_run_load_test,
            commands::test::test_stop_load_test,
            commands::mitm::mitm_status,
            commands::mitm::mitm_start,
            commands::mitm::mitm_stop,
            commands::mitm::mitm_regenerate_ca,
            commands::mitm::mitm_install_ca_cert,
            commands::mitm::mitm_list_entries,
            commands::mitm::mitm_get_entry_detail,
            commands::mitm::mitm_clear_entries,
            commands::test::test_generate_cases,
            commands::test::test_run_suite,
            commands::ssh::ssh_list_local_keys,
            commands::ssh::ssh_read_local_key,
            commands::ssh::ssh_test_connection,
            commands::ssh::ssh_open_terminal,
            commands::ssh::ssh_attach_terminal,
            commands::ssh::ssh_write_terminal,
            commands::ssh::ssh_resize_terminal,
            commands::ssh::ssh_close_terminal,
            commands::ssh::ssh_exec_command,
            commands::ssh::ssh_host_metrics,
            commands::sftp::sftp_list_dir,
            commands::sftp::sftp_read_text_file,
            commands::sftp::sftp_write_text_file,
            commands::sftp::sftp_upload_file,
            commands::sftp::sftp_download_file,
            commands::sftp::sftp_mkdir,
            commands::sftp::sftp_delete,
            commands::sftp::sftp_rename,
            commands::sftp::sftp_chmod,
            commands::ai::ai_get_config,
            commands::ai::ai_save_config,
            commands::ai::ai_test_config,
            commands::ai::ai_chat,
            commands::ai::ai_chat_stream,
            commands::ai::ai_chat_cancel_stream,
            commands::toolbox::toolbox_list_ports,
            commands::toolbox::toolbox_kill_process,
            commands::toolbox::toolbox_list_totp_codes,
            commands::toolbox::toolbox_save_totp,
            commands::toolbox::toolbox_delete_totp,
            commands::toolbox::toolbox_parse_otpauth_uri,
            commands::toolbox::toolbox_decode_jwt,
            commands::toolbox::toolbox_compute_hashes,
            commands::toolbox::toolbox_generate_passwords,
            commands::toolbox::toolbox_generate_uuids,
            commands::toolbox::toolbox_probe_tcp,
            commands::toolbox::toolbox_wechat_status,
            commands::toolbox::toolbox_wechat_pick_exe,
            commands::toolbox::toolbox_wechat_launch,
            commands::toolbox::toolbox_wechat_close_all,
            commands::toolbox::toolbox_compute_totp_ephemeral,
            commands::toolbox::toolbox_network_egress,
            commands::toolbox::toolbox_network_diagnose,
            commands::toolbox::toolbox_http_speed_test,
            commands::toolbox::toolbox_url_timing,
            commands::docker::docker_overview,
            commands::docker::docker_list_containers,
            commands::docker::docker_inspect_container,
            commands::docker::docker_container_logs,
            commands::docker::docker_container_action,
            commands::docker::docker_list_images,
            commands::docker::docker_remove_image,
            commands::ops::ops_list_remote_sites,
            commands::ops::ops_deploy_site,
            commands::ops::ops_inspect_domain_ssl,
            commands::ops::ops_list_remote_certs,
            commands::ops::ops_issue_or_renew_cert,
            commands::ops::ops_monitor_snapshot,
            commands::ops::ops_monitor_save_task,
            commands::ops::ops_monitor_delete_task,
            commands::ops::ops_monitor_save_channel,
            commands::ops::ops_monitor_delete_channel,
            commands::ops::ops_monitor_test_channel,
            commands::ops::ops_monitor_check_now,
            commands::ops::ops_tunnel_overview,
            commands::ops::ops_tunnel_save,
            commands::ops::ops_tunnel_delete,
            commands::ops::ops_tunnel_start,
            commands::ops::ops_tunnel_stop,
            commands::runtime::runtime_detect_environments,
            commands::runtime::runtime_service_templates,
            commands::runtime::runtime_list_services,
            commands::runtime::runtime_save_service,
            commands::runtime::runtime_service_action,
            commands::runtime::runtime_delete_service,
            commands::runtime::runtime_service_logs,
            commands::runtime::runtime_register_connection,
            commands::runtime::runtime_software_catalog,
            commands::runtime::runtime_get_install_dir,
            commands::runtime::runtime_set_install_dir,
            commands::runtime::runtime_open_install_dir,
            commands::runtime::runtime_install_software,
            commands::runtime::runtime_start_software_install,
            commands::runtime::runtime_cancel_software_install,
            commands::runtime::runtime_list_install_tasks,
            commands::runtime::runtime_dismiss_install_task,
            commands::runtime::runtime_read_software_config,
            commands::runtime::runtime_write_software_config,
            commands::runtime::runtime_open_homepage,
            commands::runtime::runtime_open_software_dir,
            commands::runtime::runtime_software_logs,
            commands::runtime::runtime_clear_software_logs,
            commands::runtime::runtime_uninstall_software_version,
            commands::runtime::runtime_quick_start_software,
            commands::runtime::runtime_activate_software_version,
            commands::dialogs::runtime_pick_directory,
        ])
        .build(tauri::generate_context!())
        .expect("构建 OxiHelm 桌面客户端失败")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.core.shutdown_all();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use crate::state::{SshOutputGate, SSH_PENDING_BUFFER_MAX_BYTES};
    use crate::window::{should_suppress_minimized_wm_move, should_update_rasterization_scale};

    #[test]
    fn test_ssh_output_gate_buffers_then_flushes_in_fifo_order() {
        let mut gate = SshOutputGate::default();
        let mut emitted: Vec<Vec<u8>> = Vec::new();
        let mut closed: Vec<String> = Vec::new();

        // 未获得 sid 且未就绪时必须缓冲，不丢失 MOTD 首包
        gate.push_or_emit(b"Welcome ".to_vec(), false, |b| emitted.push(b.to_vec()));
        gate.push_or_emit(b"to Ubuntu".to_vec(), true, |b| emitted.push(b.to_vec()));
        gate.mark_closed_or_emit("eof".to_string(), true, |r| closed.push(r.to_string()));
        assert!(emitted.is_empty());
        assert!(closed.is_empty());

        // 前端监听就绪后按 FIFO 顺序冲刷缓冲并补发关闭事件
        gate.attach_and_flush(|b| emitted.push(b.to_vec()), |r| closed.push(r.to_string()));
        assert_eq!(emitted, vec![b"Welcome ".to_vec(), b"to Ubuntu".to_vec()]);
        assert_eq!(closed, vec!["eof".to_string()]);

        // 就绪后后续输出直接透传
        gate.push_or_emit(b"prompt$ ".to_vec(), true, |b| emitted.push(b.to_vec()));
        assert_eq!(emitted.last().map(Vec::as_slice), Some(&b"prompt$ "[..]));
    }

    #[test]
    fn test_ssh_output_gate_enforces_buffer_limit() {
        let mut gate = SshOutputGate::default();
        let big_first = vec![b'A'; SSH_PENDING_BUFFER_MAX_BYTES - 10];
        let second = vec![b'B'; 64];

        gate.push_or_emit(big_first, true, |_| {});
        gate.push_or_emit(second.clone(), true, |_| {});
        assert!(gate.pending_bytes <= SSH_PENDING_BUFFER_MAX_BYTES);

        let mut flushed = Vec::new();
        gate.attach_and_flush(|b| flushed.extend_from_slice(b), |_| {});
        assert_eq!(flushed, second);
    }

    #[test]
    fn test_minimize_wm_move_guard_and_scale_dedupe() {
        // 最小化停泊坐标 (-32000, -32000) 或已最小化状态必须拦截
        assert!(should_suppress_minimized_wm_move(true, 272, 70));
        assert!(should_suppress_minimized_wm_move(false, -32000, -32000));
        // 左侧副屏正常坐标 (-1200, 120) 与主屏正常坐标 (272, 70) 必须放行
        assert!(!should_suppress_minimized_wm_move(false, -1200, 120));
        assert!(!should_suppress_minimized_wm_move(false, 272, 70));

        // 缩放比例去重：首次应用、跨屏变化触发更新；同屏与非法值跳过
        assert!(should_update_rasterization_scale(None, 1.0));
        assert!(!should_update_rasterization_scale(Some(1.0), 1.0));
        assert!(!should_update_rasterization_scale(Some(1.0), 1.0004));
        assert!(should_update_rasterization_scale(Some(1.0), 1.5));
        assert!(!should_update_rasterization_scale(Some(1.0), 0.0));
        assert!(!should_update_rasterization_scale(Some(1.0), f64::NAN));
    }
}
