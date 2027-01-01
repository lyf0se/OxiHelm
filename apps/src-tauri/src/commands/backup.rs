//! 数据库定时备份任务与 SQL 恢复 IPC 命令。

use oxihelm_types::{
    DbBackupJob, DbBackupRunResult, DbImportSqlInput, DbImportSqlResult, DbTableRestoreInput,
    SaveDbBackupJobInput,
};
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

#[tauri::command]
pub(crate) fn db_list_backup_jobs(state: State<'_, AppState>) -> Result<Vec<DbBackupJob>, String> {
    state.core.list_backup_jobs().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_save_backup_job(
    state: State<'_, AppState>,
    input: SaveDbBackupJobInput,
) -> Result<DbBackupJob, String> {
    state.core.save_backup_job(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_delete_backup_job(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    state.core.delete_backup_job(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_run_backup_job_now(
    state: State<'_, AppState>,
    id: String,
) -> Result<DbBackupRunResult, String> {
    state
        .core
        .run_backup_job_now(&id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_restore_sql_backup(
    state: State<'_, AppState>,
    input: DbImportSqlInput,
) -> Result<DbImportSqlResult, String> {
    state
        .core
        .restore_sql_backup(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_restore_sql_backup_tables(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbTableRestoreInput,
) -> Result<DbImportSqlResult, String> {
    state
        .core
        .restore_sql_backup_tables_with_progress(input, None, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}
