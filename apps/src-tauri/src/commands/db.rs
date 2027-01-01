//! 关系型数据库连接、查询、结构巡检与 SQL 导入导出 IPC 命令。

use oxihelm_types::{
    DbBatchTxInput, DbBatchTxResult, DbBulkColumnsResult, DbDataPreviewInput, DbDataPreviewResult,
    DbDatabaseDocsInput, DbDatabaseDocsResult, DbDatabaseNode, DbDumpSqlInput, DbDumpSqlResult,
    DbExplainInput, DbExplainResult, DbFieldLineageInput, DbFieldLineageResult, DbImportDataInput,
    DbImportDataResult, DbImportSqlInput, DbImportSqlResult, DbKillSessionInput,
    DbKillSessionResult, DbQueryInput, DbQueryResult, DbSchemaTree, DbSessionListResult,
    DbTableNode, DbTableStructure, DbTestResult, DbTriggerMeta, LocalDataQueryInput,
    LocalDataSessionInfo, MongoAggregateInput, MongoBulkDeleteInput, MongoBulkInsertInput,
    MongoBulkMutationResult, MongoBulkUpdateInput, MongoCreateCollectionInput,
    MongoCreateIndexInput, MongoDeleteDocInput, MongoDropCollectionInput, MongoDropIndexInput,
    MongoInsertDocInput, MongoMutationResult, MongoQueryInput, MongoQueryResult,
    MongoRenameCollectionInput, MongoRestoreBsonInput, MongoUpdateDocInput,
};
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn db_test_connection(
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
pub(crate) async fn db_schema_tree(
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
pub(crate) async fn db_list_database_tables(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<Vec<DbTableNode>, String> {
    state
        .core
        .db_list_database_tables(&connection_id, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_list_database_objects(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<DbDatabaseNode, String> {
    state
        .core
        .db_list_database_objects(&connection_id, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_table_structure(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    table: String,
) -> Result<DbTableStructure, String> {
    state
        .core
        .db_table_structure(&connection_id, database.as_deref(), &table)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_table_columns_bulk(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<DbBulkColumnsResult, String> {
    state
        .core
        .db_table_columns_bulk(&connection_id, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_execute_query(
    state: State<'_, AppState>,
    input: DbQueryInput,
    query_id: Option<String>,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_execute_query_with_id(input, query_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_cancel_query(state: State<'_, AppState>, query_id: String) -> bool {
    state.core.db_cancel_query(&query_id)
}

#[tauri::command]
pub(crate) async fn db_database_docs(
    state: State<'_, AppState>,
    input: DbDatabaseDocsInput,
) -> Result<DbDatabaseDocsResult, String> {
    state
        .core
        .db_database_docs(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_field_lineage(
    state: State<'_, AppState>,
    input: DbFieldLineageInput,
) -> Result<DbFieldLineageResult, String> {
    state
        .core
        .db_field_lineage(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_explain_query(
    state: State<'_, AppState>,
    input: DbExplainInput,
) -> Result<DbExplainResult, String> {
    state
        .core
        .db_explain_query(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_list_sessions(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
) -> Result<DbSessionListResult, String> {
    state
        .core
        .db_list_sessions(&connection_id, database.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_kill_session(
    state: State<'_, AppState>,
    input: DbKillSessionInput,
) -> Result<DbKillSessionResult, String> {
    state
        .core
        .db_kill_session(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_dump_sql(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbDumpSqlInput,
    task_id: String,
) -> Result<DbDumpSqlResult, String> {
    state
        .core
        .db_dump_sql(input, task_id, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_import_sql(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbImportSqlInput,
    task_id: String,
) -> Result<DbImportSqlResult, String> {
    state
        .core
        .db_import_sql(input, task_id, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_preview_data_file(
    state: State<'_, AppState>,
    input: DbDataPreviewInput,
) -> Result<DbDataPreviewResult, String> {
    state
        .core
        .db_preview_data_file(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_import_data_file(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DbImportDataInput,
    task_id: String,
) -> Result<DbImportDataResult, String> {
    state
        .core
        .db_import_data_file(input, task_id, move |progress| {
            let _ = app.emit("db-sql-io-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_cancel_sql_io(state: State<'_, AppState>, task_id: String) -> bool {
    state.core.db_cancel_sql_io(&task_id)
}

#[tauri::command]
pub(crate) async fn db_execute_batch_tx(
    state: State<'_, AppState>,
    input: DbBatchTxInput,
) -> Result<DbBatchTxResult, String> {
    state
        .core
        .db_execute_batch_tx(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_query_documents(
    state: State<'_, AppState>,
    input: MongoQueryInput,
) -> Result<MongoQueryResult, String> {
    state
        .core
        .mongo_query_documents(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_insert_document(
    state: State<'_, AppState>,
    input: MongoInsertDocInput,
) -> Result<MongoMutationResult, String> {
    state
        .core
        .mongo_insert_document(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_update_document(
    state: State<'_, AppState>,
    input: MongoUpdateDocInput,
) -> Result<MongoMutationResult, String> {
    state
        .core
        .mongo_update_document(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_delete_document(
    state: State<'_, AppState>,
    input: MongoDeleteDocInput,
) -> Result<MongoMutationResult, String> {
    state
        .core
        .mongo_delete_document(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_aggregate(
    state: State<'_, AppState>,
    input: MongoAggregateInput,
) -> Result<serde_json::Value, String> {
    state
        .core
        .mongo_aggregate(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_list_indexes(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
    collection: String,
) -> Result<serde_json::Value, String> {
    state
        .core
        .mongo_list_indexes(&connection_id, &database, &collection)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_create_index(
    state: State<'_, AppState>,
    input: MongoCreateIndexInput,
) -> Result<serde_json::Value, String> {
    state
        .core
        .mongo_create_index(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_drop_index(
    state: State<'_, AppState>,
    input: MongoDropIndexInput,
) -> Result<serde_json::Value, String> {
    state
        .core
        .mongo_drop_index(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_create_collection(
    state: State<'_, AppState>,
    input: MongoCreateCollectionInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_create_collection(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_drop_collection(
    state: State<'_, AppState>,
    input: MongoDropCollectionInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_drop_collection(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_rename_collection(
    state: State<'_, AppState>,
    input: MongoRenameCollectionInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_rename_collection(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_bulk_insert(
    state: State<'_, AppState>,
    input: MongoBulkInsertInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_bulk_insert(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_bulk_update(
    state: State<'_, AppState>,
    input: MongoBulkUpdateInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_bulk_update(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_bulk_delete(
    state: State<'_, AppState>,
    input: MongoBulkDeleteInput,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_bulk_delete(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn mongo_restore_bson(
    app: AppHandle,
    state: State<'_, AppState>,
    input: MongoRestoreBsonInput,
    task_id: String,
) -> Result<MongoBulkMutationResult, String> {
    state
        .core
        .mongo_restore_bson(input, task_id, move |progress| {
            let _ = app.emit("mongo-restore-progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn mongo_cancel_task(state: State<'_, AppState>, task_id: String) -> bool {
    state.core.mongo_cancel_task(&task_id)
}

#[tauri::command]
pub(crate) async fn db_list_triggers(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    table: String,
) -> Result<Vec<DbTriggerMeta>, String> {
    state
        .core
        .db_list_triggers(&connection_id, database.as_deref(), &table)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_open_local_data_file(
    state: State<'_, AppState>,
    file_path: String,
) -> Result<LocalDataSessionInfo, String> {
    state
        .core
        .db_open_local_data_file(file_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn db_query_local_data_file(
    state: State<'_, AppState>,
    input: LocalDataQueryInput,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_query_local_data_file(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_close_local_data_file(state: State<'_, AppState>, session_id: String) -> bool {
    state.core.db_close_local_data_file(&session_id)
}
