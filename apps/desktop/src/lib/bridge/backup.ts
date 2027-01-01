import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./shared";
import type {
  DbBackupJob,
  DbBackupRunResult,
  DbTableRestoreInput,
  SaveDbBackupJobInput,
} from "../../types/backup";
import type { DbImportSqlInput, DbImportSqlResult, DbSqlIoProgress } from "../../types/oxihelm";

const DESKTOP_ONLY = "该功能需在桌面端运行";

export const backupBridge = {
  async dbListBackupJobs(): Promise<DbBackupJob[]> {
    if (!isTauriRuntime()) return [];
    return invoke<DbBackupJob[]>("db_list_backup_jobs");
  },
  async dbSaveBackupJob(input: SaveDbBackupJobInput): Promise<DbBackupJob> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbBackupJob>("db_save_backup_job", { input });
  },
  async dbDeleteBackupJob(id: string): Promise<boolean> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<boolean>("db_delete_backup_job", { id });
  },
  async dbRunBackupJobNow(id: string): Promise<DbBackupRunResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbBackupRunResult>("db_run_backup_job_now", { id });
  },
  async dbRestoreSqlBackup(input: DbImportSqlInput): Promise<DbImportSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbImportSqlResult>("db_restore_sql_backup", { input });
  },
  /**
   * 按表恢复 SQL 备份：仅导入所选表的 DDL 与数据语句（优先 MySQL/PG，同时支持 SQLite）。
   * 传入 `taskId` 时订阅 `db-sql-io-progress`（`phase: "table_restore"`）并可配合 `dbCancelSqlIo(taskId)` 取消。
   */
  async dbRestoreSqlBackupTables(
    input: DbTableRestoreInput,
    taskId?: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbImportSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    const effectiveTaskId = taskId ?? input.taskId ?? null;
    const unlisten =
      effectiveTaskId && onProgress
        ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
            if (evt.payload.taskId === effectiveTaskId) onProgress(evt.payload);
          })
        : null;
    try {
      return await invoke<DbImportSqlResult>("db_restore_sql_backup_tables", {
        input: { ...input, taskId: effectiveTaskId },
      });
    } finally {
      unlisten?.();
    }
  },
  /** 订阅后台定时备份调度错误（由 Tauri ticker 推送 `backup-scheduler-error` 事件）。 */
  async subscribeBackupSchedulerErrors(onError: (message: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("backup-scheduler-error", (evt) => {
      onError(evt.payload);
    });
  },
};
