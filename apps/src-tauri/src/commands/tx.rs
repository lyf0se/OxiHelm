//! 原生多结果集与手动事务会话 Tauri IPC 命令。

use oxihelm_types::{
    DbMultiQueryInput, DbMultiQueryResult, DbQueryResult, DbTxActionResult, DbTxExecuteInput,
    DbTxSessionInfo,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn db_execute_multi_result(
    state: State<'_, AppState>,
    input: DbMultiQueryInput,
) -> Result<DbMultiQueryResult, String> {
    state
        .core
        .db_execute_multi_result(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_begin_transaction(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
) -> Result<DbTxSessionInfo, String> {
    state
        .core
        .db_begin_transaction(&connection_id, database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_execute_in_transaction(
    state: State<'_, AppState>,
    input: DbTxExecuteInput,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_execute_in_transaction(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_commit_transaction(
    state: State<'_, AppState>,
    tx_id: String,
) -> Result<DbTxActionResult, String> {
    state
        .core
        .db_commit_transaction(&tx_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_rollback_transaction(
    state: State<'_, AppState>,
    tx_id: String,
) -> Result<DbTxActionResult, String> {
    state
        .core
        .db_rollback_transaction(&tx_id)
        .await
        .map_err(|e| e.to_string())
}
