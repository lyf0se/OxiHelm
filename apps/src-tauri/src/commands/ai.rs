//! BYOK AI 助手配置与对话 IPC 命令。

use oxihelm_types::{AiChatInput, AiChatReply, AiChatStreamChunk, AiConfigView, SaveAiConfigInput};
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

#[tauri::command]
pub(crate) fn ai_get_config(state: State<'_, AppState>) -> Result<AiConfigView, String> {
    state.core.ai_get_config().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ai_save_config(
    state: State<'_, AppState>,
    input: SaveAiConfigInput,
) -> Result<AiConfigView, String> {
    state.core.ai_save_config(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ai_test_config(state: State<'_, AppState>) -> Result<String, String> {
    state.core.ai_test_config().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ai_chat(
    state: State<'_, AppState>,
    input: AiChatInput,
) -> Result<AiChatReply, String> {
    state.core.ai_chat(input).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn ai_chat_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: String,
    input: AiChatInput,
) -> Result<AiChatReply, String> {
    let sid = stream_id.trim().to_string();
    if sid.is_empty() {
        return Err("流式对话标识不能为空".to_string());
    }
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut map = state
            .ai_stream_cancels
            .lock()
            .map_err(|_| "AI 流式状态锁异常".to_string())?;
        map.insert(sid.clone(), cancel_tx);
    }

    let event_name = format!("ai-chat-stream://{sid}");
    let app_for_emit = app.clone();
    let sid_for_emit = sid.clone();
    let res = state
        .core
        .ai_chat_stream(input, Some(cancel_rx), move |kind, text, model| {
            let payload = AiChatStreamChunk {
                stream_id: sid_for_emit.clone(),
                kind: kind.to_string(),
                text: text.to_string(),
                model: model.map(str::to_string),
            };
            let _ = app_for_emit.emit(&event_name, &payload);
        })
        .await;

    if let Ok(mut map) = state.ai_stream_cancels.lock() {
        map.remove(&sid);
    }
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn ai_chat_cancel_stream(state: State<'_, AppState>, stream_id: String) -> bool {
    let sid = stream_id.trim();
    if sid.is_empty() {
        return false;
    }
    if let Ok(map) = state.ai_stream_cancels.lock() {
        if let Some(tx) = map.get(sid) {
            return tx.send(true).is_ok();
        }
    }
    false
}
