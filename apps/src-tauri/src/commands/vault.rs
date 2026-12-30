//! 加密保险库、审计日志与 MCP 客户端配置 IPC 命令。

use oxihelm_types::{
    AuditLogEntry, McpClientConfigInfo, VaultChangePasswordInput, VaultExportResult,
    VaultImportInput, VaultImportResult, VaultStatus,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) fn vault_initialize(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_initialize(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn vault_unlock(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_unlock(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn vault_lock(state: State<'_, AppState>) -> Result<VaultStatus, String> {
    state.core.vault_lock().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn vault_export_bundle(
    state: State<'_, AppState>,
    backup_password: String,
) -> Result<VaultExportResult, String> {
    state
        .core
        .vault_export_bundle(&backup_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn vault_import_bundle(
    state: State<'_, AppState>,
    input: VaultImportInput,
) -> Result<VaultImportResult, String> {
    state
        .core
        .vault_import_bundle(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mcp_client_config(state: State<'_, AppState>) -> Result<McpClientConfigInfo, String> {
    state.core.mcp_client_config().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn vault_change_password(
    state: State<'_, AppState>,
    input: VaultChangePasswordInput,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_change_password(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn audit_list_logs(
    state: State<'_, AppState>,
    limit: usize,
) -> Result<Vec<AuditLogEntry>, String> {
    state.core.audit_list_logs(limit).map_err(|e| e.to_string())
}
