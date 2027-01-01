//! 连接资产与风控评估 IPC 命令。

use oxihelm_types::{
    ConnectionSummary, DbTestResult, ExternalImportApplyInput, ExternalImportPreview,
    RiskAssessInput, RiskAssessment, SaveConnectionInput,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) fn list_connections(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionSummary>, String> {
    state.core.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn save_connection(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<ConnectionSummary, String> {
    state.core.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn test_connection_draft(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<DbTestResult, String> {
    state
        .core
        .test_connection_draft(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn delete_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), String> {
    state
        .core
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn assess_command_risk(
    state: State<'_, AppState>,
    input: RiskAssessInput,
) -> RiskAssessment {
    state.core.assess_risk(input)
}

#[tauri::command]
pub(crate) fn connections_preview_external_import(
    state: State<'_, AppState>,
    file_path: String,
) -> Result<ExternalImportPreview, String> {
    state
        .core
        .preview_external_connections(&file_path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn connections_import_external(
    state: State<'_, AppState>,
    input: ExternalImportApplyInput,
) -> Result<Vec<ConnectionSummary>, String> {
    state
        .core
        .import_external_connections(input)
        .map_err(|e| e.to_string())
}
