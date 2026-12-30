//! 本地 MITM HTTPS 抓包与一键回放 IPC 命令。

use oxihelm_types::{
    CapturedHttpDetail, CapturedHttpSummary, MitmCaInfo, MitmListFilter, MitmProxyStatus,
    MitmStartInput,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) fn mitm_status(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_status().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mitm_start(
    state: State<'_, AppState>,
    input: MitmStartInput,
) -> Result<MitmProxyStatus, String> {
    state
        .core
        .mitm_start(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mitm_stop(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_stop().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mitm_regenerate_ca(state: State<'_, AppState>) -> Result<MitmCaInfo, String> {
    state.core.mitm_regenerate_ca().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mitm_install_ca_cert(
    state: State<'_, AppState>,
    confirmed: bool,
    confirm_phrase: Option<String>,
) -> Result<String, String> {
    state
        .core
        .mitm_install_ca_cert(confirmed, confirm_phrase.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mitm_list_entries(
    state: State<'_, AppState>,
    filter: Option<MitmListFilter>,
) -> Vec<CapturedHttpSummary> {
    state.core.mitm_list_entries(filter)
}

#[tauri::command]
pub(crate) fn mitm_get_entry_detail(
    state: State<'_, AppState>,
    id: String,
) -> Result<CapturedHttpDetail, String> {
    state
        .core
        .mitm_get_entry_detail(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mitm_clear_entries(state: State<'_, AppState>) -> usize {
    state.core.mitm_clear_entries()
}
