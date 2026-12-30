//! SFTP 文件管理与传输 IPC 命令。

use oxihelm_types::{
    SftpChmodInput, SftpDeleteInput, SftpListResult, SftpRenameInput, SftpWriteTextInput,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn sftp_list_dir(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<SftpListResult, String> {
    state
        .core
        .sftp_list_dir(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_read_text_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<String, String> {
    state
        .core
        .sftp_read_text_file(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_write_text_file(
    state: State<'_, AppState>,
    input: SftpWriteTextInput,
) -> Result<(), String> {
    state
        .core
        .sftp_write_text_file(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_upload_file(
    state: State<'_, AppState>,
    connection_id: String,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_upload_file(&connection_id, &local_path, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_download_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
    local_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_download_file(&connection_id, &remote_path, &local_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_mkdir(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .core
        .sftp_mkdir(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_delete(
    state: State<'_, AppState>,
    input: SftpDeleteInput,
) -> Result<(), String> {
    state
        .core
        .sftp_delete(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_rename(
    state: State<'_, AppState>,
    input: SftpRenameInput,
) -> Result<(), String> {
    state
        .core
        .sftp_rename(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn sftp_chmod(
    state: State<'_, AppState>,
    input: SftpChmodInput,
) -> Result<(), String> {
    state
        .core
        .sftp_chmod(input)
        .await
        .map_err(|e| e.to_string())
}
