//! 运维扩展 IPC 命令：网站部署 / SSL 证书 / 网页监控 / 内网穿透。

use oxihelm_types::{
    DeploySiteInput, DeploySiteResult, IntranetTunnelOverview, IssueSslCertInput,
    IssueSslCertResult, RemoteSitesOverview, SaveIntranetTunnelInput, SaveMonitorChannelInput,
    SaveWebMonitorInput, SslCertInfo, WebMonitorSnapshot,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn ops_list_remote_sites(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<RemoteSitesOverview, String> {
    state
        .core
        .ops_list_remote_sites(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_deploy_site(
    state: State<'_, AppState>,
    input: DeploySiteInput,
) -> Result<DeploySiteResult, String> {
    state
        .core
        .ops_deploy_site(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_inspect_domain_ssl(
    state: State<'_, AppState>,
    domain: String,
    port: Option<u16>,
) -> Result<SslCertInfo, String> {
    state
        .core
        .ops_inspect_domain_ssl(&domain, port)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_list_remote_certs(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<SslCertInfo>, String> {
    state
        .core
        .ops_list_remote_certs(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_issue_or_renew_cert(
    state: State<'_, AppState>,
    input: IssueSslCertInput,
) -> Result<IssueSslCertResult, String> {
    state
        .core
        .ops_issue_or_renew_cert(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_monitor_snapshot(
    state: State<'_, AppState>,
) -> Result<WebMonitorSnapshot, String> {
    state.core.ops_monitor_snapshot().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_monitor_save_task(
    state: State<'_, AppState>,
    input: SaveWebMonitorInput,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_save_task(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_monitor_delete_task(
    state: State<'_, AppState>,
    id: String,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_delete_task(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_monitor_save_channel(
    state: State<'_, AppState>,
    input: SaveMonitorChannelInput,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_save_channel(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_monitor_delete_channel(
    state: State<'_, AppState>,
    id: String,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_delete_channel(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_monitor_test_channel(
    state: State<'_, AppState>,
    id: String,
) -> Result<String, String> {
    state
        .core
        .ops_monitor_test_channel(&id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ops_monitor_check_now(
    state: State<'_, AppState>,
    task_id: Option<String>,
) -> Result<WebMonitorSnapshot, String> {
    state
        .core
        .ops_monitor_check_now(task_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_tunnel_overview(
    state: State<'_, AppState>,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_overview().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_tunnel_save(
    state: State<'_, AppState>,
    input: SaveIntranetTunnelInput,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_save(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_tunnel_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_delete(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_tunnel_start(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_start(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ops_tunnel_stop(
    state: State<'_, AppState>,
    id: String,
) -> Result<IntranetTunnelOverview, String> {
    state.core.ops_tunnel_stop(&id).map_err(|e| e.to_string())
}
