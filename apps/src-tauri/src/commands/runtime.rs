//! 本地软件服务管理、软件安装与本机环境巡检 IPC 命令。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionSummary, LocalRuntimeInfo, ManagedServiceConfig, ManagedServiceStatus,
    RegisterServiceConnectionInput, RuntimeDeleteServiceInput, RuntimeServiceActionInput,
    RuntimeServiceLogsResult, SaveManagedServiceInput, ServiceTemplateItem, SoftwareCatalogItem,
    SoftwareConfigFile, SoftwareInstallDirInfo, SoftwareInstallInput, SoftwareInstallResult,
    SoftwareInstallTaskState, SoftwareLogsResult,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn runtime_detect_environments(
    state: State<'_, AppState>,
) -> Result<Vec<LocalRuntimeInfo>, String> {
    Ok(state.core.runtime_detect_environments().await)
}

#[tauri::command]
pub(crate) fn runtime_service_templates(state: State<'_, AppState>) -> Vec<ServiceTemplateItem> {
    state.core.runtime_service_templates()
}

#[tauri::command]
pub(crate) async fn runtime_list_services(
    state: State<'_, AppState>,
) -> Result<Vec<ManagedServiceStatus>, String> {
    state
        .core
        .runtime_list_services()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_save_service(
    state: State<'_, AppState>,
    input: SaveManagedServiceInput,
) -> Result<ManagedServiceConfig, String> {
    state
        .core
        .runtime_save_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_service_action(
    state: State<'_, AppState>,
    input: RuntimeServiceActionInput,
) -> Result<String, String> {
    state
        .core
        .runtime_service_action(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_delete_service(
    state: State<'_, AppState>,
    input: RuntimeDeleteServiceInput,
) -> Result<String, String> {
    state
        .core
        .runtime_delete_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_service_logs(
    state: State<'_, AppState>,
    service_id: String,
    tail: usize,
) -> RuntimeServiceLogsResult {
    state.core.runtime_service_logs(&service_id, tail)
}

#[tauri::command]
pub(crate) fn runtime_register_connection(
    state: State<'_, AppState>,
    input: RegisterServiceConnectionInput,
) -> Result<ConnectionSummary, String> {
    state
        .core
        .runtime_register_connection(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_software_catalog(
    state: State<'_, AppState>,
) -> Result<Vec<SoftwareCatalogItem>, String> {
    Ok(state.core.runtime_software_catalog().await)
}

#[tauri::command]
pub(crate) fn runtime_get_install_dir(state: State<'_, AppState>) -> SoftwareInstallDirInfo {
    state.core.runtime_get_install_dir()
}

#[tauri::command]
pub(crate) fn runtime_set_install_dir(
    state: State<'_, AppState>,
    install_dir: String,
) -> Result<SoftwareInstallDirInfo, String> {
    state
        .core
        .runtime_set_install_dir(&install_dir)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_open_install_dir(state: State<'_, AppState>) -> Result<(), String> {
    state
        .core
        .runtime_open_install_dir()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_install_software(
    state: State<'_, AppState>,
    input: SoftwareInstallInput,
) -> Result<SoftwareInstallResult, String> {
    state
        .core
        .runtime_install_software(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_read_software_config(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<SoftwareConfigFile, String> {
    state
        .core
        .runtime_read_software_config(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_write_software_config(
    state: State<'_, AppState>,
    software_id: String,
    content: String,
) -> Result<SoftwareConfigFile, String> {
    state
        .core
        .runtime_write_software_config(&software_id, &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_open_homepage(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<(), String> {
    state
        .core
        .runtime_open_homepage(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_open_software_dir(
    state: State<'_, AppState>,
    software_id: String,
    scope: String,
) -> Result<(), String> {
    state
        .core
        .runtime_open_software_dir(&software_id, &scope)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_software_logs(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<SoftwareLogsResult, String> {
    state
        .core
        .runtime_software_logs(&software_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn runtime_clear_software_logs(
    state: State<'_, AppState>,
    software_id: String,
) -> Result<(), String> {
    state
        .core
        .runtime_clear_software_logs(&software_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_uninstall_software_version(
    state: State<'_, AppState>,
    software_id: String,
    version: String,
) -> Result<(), String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        OxiHelmCore::uninstall_software_version_at(&data_dir, &software_id, &version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("卸载任务异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn runtime_quick_start_software(
    state: State<'_, AppState>,
    software_id: String,
    version: Option<String>,
    port: Option<u16>,
) -> Result<ManagedServiceStatus, String> {
    state
        .core
        .runtime_quick_start_software(&software_id, version.as_deref(), port)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn runtime_activate_software_version(
    state: State<'_, AppState>,
    software_id: String,
    version: String,
) -> Result<String, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        OxiHelmCore::activate_software_version_at(&data_dir, &software_id, &version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("切换全局默认版本异常: {e}"))?
}

/// 启动后台非阻塞软件下载/安装任务并立即返回初始状态快照。
#[tauri::command]
pub(crate) async fn runtime_start_software_install(
    state: State<'_, AppState>,
    input: SoftwareInstallInput,
) -> Result<SoftwareInstallTaskState, String> {
    state
        .core
        .runtime_start_software_install(input)
        .map_err(|e| e.to_string())
}

/// 取消指定软件正在进行的后台下载/安装任务。
#[tauri::command]
pub(crate) fn runtime_cancel_software_install(
    state: State<'_, AppState>,
    software_id: String,
) -> bool {
    state.core.runtime_cancel_software_install(&software_id)
}

/// 列出全部后台软件下载/安装任务快照。
#[tauri::command]
pub(crate) fn runtime_list_install_tasks(
    state: State<'_, AppState>,
) -> Vec<SoftwareInstallTaskState> {
    state.core.runtime_list_install_tasks()
}

/// 关闭并清理已结束的软件安装任务状态提示。
#[tauri::command]
pub(crate) fn runtime_dismiss_install_task(state: State<'_, AppState>, software_id: String) {
    state.core.runtime_dismiss_install_task(&software_id);
}
