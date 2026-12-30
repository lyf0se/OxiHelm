//! HTTP 请求调试与请求模板管理 IPC 命令。

use oxihelm_types::{HttpRequestInput, HttpResponseResult, SaveHttpRequestInput, SavedHttpRequest};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn http_send_request(
    state: State<'_, AppState>,
    input: HttpRequestInput,
) -> Result<HttpResponseResult, String> {
    state
        .core
        .http_send_request(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn http_parse_curl(
    state: State<'_, AppState>,
    raw: String,
) -> Result<HttpRequestInput, String> {
    state.core.http_parse_curl(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn http_export_curl(state: State<'_, AppState>, input: HttpRequestInput) -> String {
    state.core.http_export_curl(&input)
}

#[tauri::command]
pub(crate) fn list_http_requests(
    state: State<'_, AppState>,
) -> Result<Vec<SavedHttpRequest>, String> {
    state.core.list_http_requests().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn save_http_request(
    state: State<'_, AppState>,
    input: SaveHttpRequestInput,
) -> Result<SavedHttpRequest, String> {
    state
        .core
        .save_http_request(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn delete_http_request(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .delete_http_request(&id)
        .map_err(|e| e.to_string())
}
