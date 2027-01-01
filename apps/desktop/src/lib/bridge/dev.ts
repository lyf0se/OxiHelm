/** 数据库与 Redis 真实驱动调用。 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  RedisBackupInput,
  RedisBatchDeleteInput,
  RedisDataIoResult,
  RedisRestoreInput,
  RedisScanPage,
  RedisSetTtlInput,
  RedisTransferInput,
} from "../../types/redisAdmin";
import type {
  DbBatchTxInput,
  DbBatchTxResult,
  DbBulkColumnsResult,
  DbDataPreviewInput,
  DbDataPreviewResult,
  DbDatabaseNode,
  DbDumpSqlInput,
  DbDumpSqlResult,
  DbExplainInput,
  DbExplainResult,
  DbImportDataInput,
  DbImportDataResult,
  DbImportSqlInput,
  DbImportSqlResult,
  DbKillSessionInput,
  DbKillSessionResult,
  DbQueryInput,
  DbQueryResult,
  DbSchemaTree,
  DbSessionListResult,
  DbSqlIoProgress,
  DbTableNode,
  DbTableStructure,
  DbTestResult,
  LocalDataQueryInput,
  LocalDataSessionInfo,
  MongoDeleteDocInput,
  MongoInsertDocInput,
  MongoMutationResult,
  MongoQueryInput,
  MongoQueryResult,
  MongoUpdateDocInput,
  RedisCommandInput,
  RedisCommandResult,
  RedisDeleteKeyInput,
  RedisKeyDetail,
  RedisKeyEntry,
  RedisSaveKeyInput,
  RedisScanInput,
} from "../../types/oxihelm";
import type { DbDatabaseDocsInput, DbDatabaseDocsResult } from "../../types/dbDocs";
import type { DbTriggerMeta } from "../../types/dbTriggers";
import type { DbFieldLineageInput, DbFieldLineageResult } from "../../types/dbLineage";
import type { DbExportExcelInput, DbExportExcelResult } from "../../types/excel";
import type {
  MongoAggregateInput,
  MongoBulkDeleteInput,
  MongoBulkInsertInput,
  MongoBulkMutationResult,
  MongoBulkUpdateInput,
  MongoCreateCollectionInput,
  MongoCreateIndexInput,
  MongoDropCollectionInput,
  MongoDropIndexInput,
  MongoRenameCollectionInput,
  MongoRestoreBsonInput,
} from "../../types/mongoAdmin";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const devBridge = {
  async dbTestConnection(connectionId: string): Promise<DbTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbTestResult>("db_test_connection", { connectionId });
  },

  async dbSchemaTree(connectionId: string): Promise<DbSchemaTree> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbSchemaTree>("db_schema_tree", { connectionId });
  },

  async dbListDatabaseTables(connectionId: string, database: string): Promise<DbTableNode[]> {
    if (!isTauriRuntime()) return [];
    return invoke<DbTableNode[]>("db_list_database_tables", { connectionId, database });
  },

  dbListDatabaseObjects: (
    connectionId: string,
    database: string,
  ): Promise<DbDatabaseNode> => {
    if (!isTauriRuntime()) {
      return Promise.resolve({ name: database, tables: [], objects: [] });
    }
    return invoke<DbDatabaseNode>("db_list_database_objects", { connectionId, database });
  },

  async dbTableStructure(
    connectionId: string,
    database: string | null,
    table: string,
  ): Promise<DbTableStructure> {
    if (!isTauriRuntime()) {
      return { database: database ?? "main", table, columns: [], ddl: null };
    }
    return invoke<DbTableStructure>("db_table_structure", {
      connectionId,
      database,
      table,
    });
  },

  async dbTableColumnsBulk(
    connectionId: string,
    database: string,
  ): Promise<DbBulkColumnsResult> {
    if (!isTauriRuntime()) {
      return { database, columnsByTable: {} };
    }
    return invoke<DbBulkColumnsResult>("db_table_columns_bulk", {
      connectionId,
      database,
    });
  },

  async dbExecuteQuery(input: DbQueryInput, queryId?: string | null): Promise<DbQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbQueryResult>("db_execute_query", {
      input,
      ...(queryId ? { queryId } : {}),
    });
  },

  async dbCancelQuery(queryId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_cancel_query", { queryId });
  },

  async dbDatabaseDocs(input: DbDatabaseDocsInput): Promise<DbDatabaseDocsResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbDatabaseDocsResult>("db_database_docs", { input });
  },

  async dbFieldLineage(input: DbFieldLineageInput): Promise<DbFieldLineageResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbFieldLineageResult>("db_field_lineage", { input });
  },

  async dbExplainQuery(input: DbExplainInput): Promise<DbExplainResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbExplainResult>("db_explain_query", { input });
  },

  async dbListSessions(
    connectionId: string,
    database?: string | null,
  ): Promise<DbSessionListResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbSessionListResult>("db_list_sessions", {
      connectionId,
      database: database ?? null,
    });
  },

  async dbListTriggers(
    connectionId: string,
    database: string | null,
    table: string,
  ): Promise<DbTriggerMeta[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbTriggerMeta[]>("db_list_triggers", { connectionId, database, table });
  },

  async dbKillSession(input: DbKillSessionInput): Promise<DbKillSessionResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbKillSessionResult>("db_kill_session", { input });
  },

  async mongoQueryDocuments(input: MongoQueryInput): Promise<MongoQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoQueryResult>("mongo_query_documents", { input });
  },

  async mongoInsertDocument(input: MongoInsertDocInput): Promise<MongoMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoMutationResult>("mongo_insert_document", { input });
  },

  async mongoUpdateDocument(input: MongoUpdateDocInput): Promise<MongoMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoMutationResult>("mongo_update_document", { input });
  },

  async mongoDeleteDocument(input: MongoDeleteDocInput): Promise<MongoMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoMutationResult>("mongo_delete_document", { input });
  },

  async mongoAggregate(input: MongoAggregateInput): Promise<Record<string, unknown>> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<Record<string, unknown>>("mongo_aggregate", { input });
  },

  async mongoListIndexes(connectionId: string, database: string, collection: string): Promise<Array<Record<string, unknown>>> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<Array<Record<string, unknown>>>("mongo_list_indexes", { connectionId, database, collection });
  },

  async mongoCreateIndex(input: MongoCreateIndexInput): Promise<Record<string, unknown>> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<Record<string, unknown>>("mongo_create_index", { input });
  },

  async mongoDropIndex(input: MongoDropIndexInput): Promise<Record<string, unknown>> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<Record<string, unknown>>("mongo_drop_index", { input });
  },

  async mongoCreateCollection(input: MongoCreateCollectionInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_create_collection", { input });
  },

  async mongoDropCollection(input: MongoDropCollectionInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_drop_collection", { input });
  },

  async mongoRenameCollection(input: MongoRenameCollectionInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_rename_collection", { input });
  },

  async mongoBulkInsert(input: MongoBulkInsertInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_bulk_insert", { input });
  },

  async mongoBulkUpdate(input: MongoBulkUpdateInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_bulk_update", { input });
  },

  async mongoBulkDelete(input: MongoBulkDeleteInput): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MongoBulkMutationResult>("mongo_bulk_delete", { input });
  },

  async mongoRestoreBson(
    input: MongoRestoreBsonInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<MongoBulkMutationResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("mongo-restore-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<MongoBulkMutationResult>("mongo_restore_bson", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async mongoCancelTask(taskId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("mongo_cancel_task", { taskId });
  },

  async dbExportExcel(input: DbExportExcelInput): Promise<DbExportExcelResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbExportExcelResult>("db_export_excel", { input });
  },

  async dbOpenLocalDataFile(filePath: string): Promise<LocalDataSessionInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<LocalDataSessionInfo>("db_open_local_data_file", { filePath });
  },

  async dbQueryLocalDataFile(input: LocalDataQueryInput): Promise<DbQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbQueryResult>("db_query_local_data_file", { input });
  },

  async dbCloseLocalDataFile(sessionId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_close_local_data_file", { sessionId });
  },

  async dbExecuteBatchTx(input: DbBatchTxInput): Promise<DbBatchTxResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbBatchTxResult>("db_execute_batch_tx", { input });
  },

  async dbDumpSql(
    input: DbDumpSqlInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbDumpSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<DbDumpSqlResult>("db_dump_sql", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbImportSql(
    input: DbImportSqlInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbImportSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<DbImportSqlResult>("db_import_sql", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbPreviewDataFile(input: DbDataPreviewInput): Promise<DbDataPreviewResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbDataPreviewResult>("db_preview_data_file", { input });
  },

  async dbImportDataFile(
    input: DbImportDataInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbImportDataResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<DbImportDataResult>("db_import_data_file", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbCancelSqlIo(taskId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_cancel_sql_io", { taskId });
  },

  async pickOpenFile(options?: {
    title?: string;
    filterName?: string;
    filterSpec?: string;
  }): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_open_file", {
      title: options?.title ?? null,
      filterName: options?.filterName ?? null,
      filterSpec: options?.filterSpec ?? null,
    });
  },

  async pickSaveFile(options?: {
    title?: string;
    defaultName?: string;
    filterName?: string;
    filterSpec?: string;
  }): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_save_file", {
      title: options?.title ?? null,
      defaultName: options?.defaultName ?? null,
      filterName: options?.filterName ?? null,
      filterSpec: options?.filterSpec ?? null,
    });
  },

  async pickDirectory(options?: {
    title?: string;
    initialDir?: string | null;
  }): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_directory", {
      title: options?.title ?? null,
      initialDir: options?.initialDir ?? null,
    });
  },

  async redisScanKeys(input: RedisScanInput): Promise<RedisKeyEntry[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyEntry[]>("redis_scan_keys", { input });
  },

  async redisKeyDetail(
    connectionId: string,
    key: string,
    db?: number | null,
  ): Promise<RedisKeyDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyDetail>("redis_key_detail", {
      connectionId,
      key,
      ...(typeof db === "number" ? { db } : {}),
    });
  },

  async redisExecuteCommand(input: RedisCommandInput): Promise<RedisCommandResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisCommandResult>("redis_execute_command", { input });
  },

  async redisSaveKey(input: RedisSaveKeyInput): Promise<RedisKeyDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyDetail>("redis_save_key", { input });
  },

  async redisDeleteKey(input: RedisDeleteKeyInput): Promise<number> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<number>("redis_delete_key", { input });
  },

  async redisScanKeysPage(input: RedisScanInput, cursor: string): Promise<RedisScanPage> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisScanPage>("redis_scan_keys_page", { input, cursor });
  },

  async redisDeleteKeys(input: RedisBatchDeleteInput): Promise<number> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<number>("redis_delete_keys", { input });
  },

  async redisSetKeyTtl(input: RedisSetTtlInput): Promise<boolean> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<boolean>("redis_set_key_ttl", { input });
  },

  async redisSlowlog(
    connectionId: string,
    db: number | null,
    count: number,
  ): Promise<unknown> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<unknown>("redis_slowlog", { connectionId, db, count });
  },

  async redisBackupToFile(
    input: RedisBackupInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<RedisDataIoResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("redis-backup-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<RedisDataIoResult>("redis_backup_to_file", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async redisRestoreFromFile(
    input: RedisRestoreInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<RedisDataIoResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("redis-restore-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<RedisDataIoResult>("redis_restore_from_file", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async redisTransferKeys(
    input: RedisTransferInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<RedisDataIoResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("redis-transfer-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<RedisDataIoResult>("redis_transfer_keys", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async redisCancelTask(taskId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("redis_cancel_task", { taskId });
  },
};
