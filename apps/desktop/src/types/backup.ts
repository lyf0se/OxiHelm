export type DbBackupScheduleKind = "interval" | "hourly" | "daily" | "weekly";

export interface DbBackupRunSummary {
  ranAt: string;
  filePath: string;
  success: boolean;
  message: string;
  elapsedMs: number;
}

export interface DbBackupJob {
  id: string;
  name: string;
  connectionId: string;
  database: string;
  intervalHours: number;
  scheduleKind?: DbBackupScheduleKind;
  timeOfDay?: string | null;
  weekday?: number | null;
  timezone?: string | null;
  outputDir: string;
  retentionCount: number;
  enabled: boolean;
  lastRunAt?: string | null;
  nextRunAt: string;
  lastStatus: string;
  recentRuns: DbBackupRunSummary[];
}

export interface SaveDbBackupJobInput {
  id?: string | null;
  name: string;
  connectionId: string;
  database: string;
  intervalHours: number;
  scheduleKind?: DbBackupScheduleKind;
  timeOfDay?: string | null;
  weekday?: number | null;
  timezone?: string | null;
  outputDir: string;
  retentionCount: number;
  enabled: boolean;
}

export interface DbBackupRunResult {
  jobId: string;
  filePath: string;
  sizeBytes: number;
  elapsedMs: number;
  message: string;
}

/** 按表恢复 SQL 备份输入参数（仅恢复所选表的 DDL 与数据语句）。 */
export interface DbTableRestoreInput {
  connectionId: string;
  database?: string | null;
  filePath: string;
  tables: string[];
  confirmed: boolean;
  confirmPhrase?: string | null;
  /** 可选任务 ID（供 `db_cancel_sql_io` 取消筛选阶段；留空由核心生成）。 */
  taskId?: string | null;
}
