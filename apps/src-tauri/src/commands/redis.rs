//! Redis 键空间扫描、详情、命令执行与写入 IPC 命令。

use oxihelm_types::{
    RedisBackupInput, RedisBatchDeleteInput, RedisCommandInput, RedisCommandResult,
    RedisDataIoResult, RedisDeleteKeyInput, RedisKeyDetail, RedisKeyEntry, RedisRestoreInput,
    RedisSaveKeyInput, RedisScanInput, RedisScanPage, RedisSetTtlInput, RedisTransferInput,
};
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn redis_scan_keys(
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
pub(crate) async fn redis_key_detail(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    db: Option<i64>,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_key_detail_in_db(&connection_id, &key, db)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_execute_command(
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
pub(crate) async fn redis_save_key(
    state: State<'_, AppState>,
    input: RedisSaveKeyInput,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_save_key(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_delete_key(
    state: State<'_, AppState>,
    input: RedisDeleteKeyInput,
) -> Result<u64, String> {
    state
        .core
        .redis_delete_key(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_scan_keys_page(
    state: State<'_, AppState>,
    input: RedisScanInput,
    cursor: String,
) -> Result<RedisScanPage, String> {
    let parsed_cursor = cursor
        .trim()
        .parse::<u64>()
        .map_err(|_| "Redis 扫描游标格式无效（应为十进制无符号整数）".to_string())?;
    state
        .core
        .redis_scan_keys_page(input, parsed_cursor)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_delete_keys(
    state: State<'_, AppState>,
    input: RedisBatchDeleteInput,
) -> Result<u64, String> {
    state
        .core
        .redis_delete_keys(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_set_key_ttl(
    state: State<'_, AppState>,
    input: RedisSetTtlInput,
) -> Result<bool, String> {
    state
        .core
        .redis_set_key_ttl(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_slowlog(
    state: State<'_, AppState>,
    connection_id: String,
    db: Option<i64>,
    count: Option<usize>,
) -> Result<serde_json::Value, String> {
    state
        .core
        .redis_slowlog(&connection_id, db, count.unwrap_or(20))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_backup_to_file(
    app: AppHandle,
    state: State<'_, AppState>,
    input: RedisBackupInput,
    task_id: String,
) -> Result<RedisDataIoResult, String> {
    state
        .core
        .redis_backup_to_file(input, task_id, move |progress| {
            let _ = app.emit("redis-backup-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_restore_from_file(
    app: AppHandle,
    state: State<'_, AppState>,
    input: RedisRestoreInput,
    task_id: String,
) -> Result<RedisDataIoResult, String> {
    state
        .core
        .redis_restore_from_file(input, task_id, move |progress| {
            let _ = app.emit("redis-restore-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn redis_transfer_keys(
    app: AppHandle,
    state: State<'_, AppState>,
    input: RedisTransferInput,
    task_id: String,
) -> Result<RedisDataIoResult, String> {
    state
        .core
        .redis_transfer_keys(input, task_id, move |progress| {
            let _ = app.emit("redis-transfer-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn redis_cancel_task(state: State<'_, AppState>, task_id: String) -> bool {
    state.core.redis_cancel_task(&task_id)
}
