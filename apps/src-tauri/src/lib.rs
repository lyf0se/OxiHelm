//! OxiHelm Tauri 2 桌面端薄壳。
//!
//! 本模块只负责窗口启动与 IPC 命令转发，所有业务逻辑、加密保险库与风控规则
//! 均下沉在 `oxihelm-core` 中，确保桌面端、CLI 与 MCP 共享完全一致的内核。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    AppOverview, ConnectionSummary, RiskAssessInput, RiskAssessment, SaveConnectionInput,
    VaultStatus,
};
use tauri::State;

/// 共享应用状态包装。
pub struct AppState {
    pub core: OxiHelmCore,
}

#[tauri::command]
fn get_app_overview(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.core.overview().map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_initialize(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_initialize(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_unlock(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_unlock(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_lock(state: State<'_, AppState>) -> Result<VaultStatus, String> {
    state.core.vault_lock().map_err(|e| e.to_string())
}

#[tauri::command]
fn list_connections(state: State<'_, AppState>) -> Result<Vec<ConnectionSummary>, String> {
    state.core.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_connection(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<ConnectionSummary, String> {
    state.core.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_connection(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    state
        .core
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn assess_command_risk(state: State<'_, AppState>, input: RiskAssessInput) -> RiskAssessment {
    state.core.assess_risk(input)
}

/// 启动 Tauri 2 桌面应用运行时。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let core = OxiHelmCore::open_default().expect("初始化 OxiHelm 本地内核失败");

    tauri::Builder::default()
        .manage(AppState { core })
        .invoke_handler(tauri::generate_handler![
            get_app_overview,
            vault_initialize,
            vault_unlock,
            vault_lock,
            list_connections,
            save_connection,
            delete_connection,
            assess_command_risk,
        ])
        .run(tauri::generate_context!())
        .expect("启动 OxiHelm 桌面客户端失败");
}
