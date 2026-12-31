//! Excel 导出 Tauri IPC 命令。

use oxihelm_types::{DbExportExcelInput, DbExportExcelResult};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn db_export_excel(
    state: State<'_, AppState>,
    input: DbExportExcelInput,
) -> Result<DbExportExcelResult, String> {
    state
        .core
        .db_export_excel(input)
        .await
        .map_err(|e| e.to_string())
}
