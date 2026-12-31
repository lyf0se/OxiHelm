import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./shared";
import type {
  DbBackupJob,
  DbBackupRunResult,
  SaveDbBackupJobInput,
} from "../../types/backup";
import type { DbImportSqlInput, DbImportSqlResult } from "../../types/oxihelm";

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
};
