//! OxiHelm Tauri 2 桌面端薄壳。
//!
//! 本模块只负责窗口启动与 IPC 命令转发，所有业务逻辑、加密保险库与风控规则
//! 均下沉在 `oxihelm-core` 中，确保桌面端、CLI 与 MCP 共享完全一致的内核。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    AppOverview, ConnectionSummary, DbQueryInput, DbQueryResult, DbSchemaTree, DbTestResult,
    HttpRequestInput, HttpResponseResult, RedisCommandInput, RedisCommandResult, RedisKeyDetail,
    RedisKeyEntry, RedisScanInput, RiskAssessInput, RiskAssessment, SaveConnectionInput,
    SaveHttpRequestInput, SavedHttpRequest, VaultStatus,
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

#[tauri::command]
async fn db_test_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbTestResult, String> {
    state
        .core
        .db_test_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_schema_tree(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbSchemaTree, String> {
    state
        .core
        .db_schema_tree(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_execute_query(
    state: State<'_, AppState>,
    input: DbQueryInput,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_execute_query(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_scan_keys(
    state: State<'_, AppState>,
    input: RedisScanInput,
) -> Result<Vec<RedisKeyEntry>, String> {
    state
        .core
        .redis_scan_keys(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_key_detail(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_key_detail(&connection_id, &key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_execute_command(
    state: State<'_, AppState>,
    input: RedisCommandInput,
) -> Result<RedisCommandResult, String> {
    state
        .core
        .redis_execute_command(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn http_send_request(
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
fn http_parse_curl(state: State<'_, AppState>, raw: String) -> Result<HttpRequestInput, String> {
    state.core.http_parse_curl(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
fn http_export_curl(state: State<'_, AppState>, input: HttpRequestInput) -> String {
    state.core.http_export_curl(&input)
}

#[tauri::command]
fn list_http_requests(state: State<'_, AppState>) -> Result<Vec<SavedHttpRequest>, String> {
    state.core.list_http_requests().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_http_request(
    state: State<'_, AppState>,
    input: SaveHttpRequestInput,
) -> Result<SavedHttpRequest, String> {
    state
        .core
        .save_http_request(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_http_request(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .delete_http_request(&id)
        .map_err(|e| e.to_string())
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
            db_test_connection,
            db_schema_tree,
            db_execute_query,
            redis_scan_keys,
            redis_key_detail,
            redis_execute_command,
            http_send_request,
            http_parse_curl,
            http_export_curl,
            list_http_requests,
            save_http_request,
            delete_http_request,
        ])
        .run(tauri::generate_context!())
        .expect("启动 OxiHelm 桌面客户端失败");
}
