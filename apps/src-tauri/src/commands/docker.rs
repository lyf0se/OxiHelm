//! 本地 Docker 容器与镜像运维 IPC 命令。

use oxihelm_types::{
    DockerContainerActionInput, DockerContainerLogsInput, DockerContainerLogsResult,
    DockerContainerSummary, DockerImageSummary, DockerOverview, DockerRemoveImageInput,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn docker_overview(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<DockerOverview, String> {
    state
        .core
        .docker_overview_target(connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_list_containers(
    state: State<'_, AppState>,
    include_all: bool,
    query: Option<String>,
    connection_id: Option<String>,
) -> Result<Vec<DockerContainerSummary>, String> {
    state
        .core
        .docker_list_containers_target(include_all, query.as_deref(), connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_inspect_container(
    state: State<'_, AppState>,
    container_id: String,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_inspect_container(&container_id, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_container_logs(
    state: State<'_, AppState>,
    input: DockerContainerLogsInput,
    connection_id: Option<String>,
) -> Result<DockerContainerLogsResult, String> {
    state
        .core
        .docker_container_logs_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_container_action(
    state: State<'_, AppState>,
    input: DockerContainerActionInput,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_container_action_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_list_images(
    state: State<'_, AppState>,
    query: Option<String>,
    connection_id: Option<String>,
) -> Result<Vec<DockerImageSummary>, String> {
    state
        .core
        .docker_list_images_target(query.as_deref(), connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn docker_remove_image(
    state: State<'_, AppState>,
    input: DockerRemoveImageInput,
    connection_id: Option<String>,
) -> Result<String, String> {
    state
        .core
        .docker_remove_image_target(input, connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}
