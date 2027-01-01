//! 跨库数据传输 Tauri 命令（迭代 C P1-5）：薄封装，业务编排、风控与取消全部在 `oxihelm-core`。

use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn db_transfer_data(
    app: AppHandle,
    state: State<'_, AppState>,
    input: serde_json::Value,
    task_id: String,
) -> Result<serde_json::Value, String> {
    let input_json = input.to_string();
    state
        .core
        .db_transfer_data(&input_json, task_id, move |progress| {
            let _ = app.emit("db-transfer-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_cancel_transfer(state: State<'_, AppState>, task_id: String) -> bool {
    state.core.db_cancel_transfer(&task_id)
}
