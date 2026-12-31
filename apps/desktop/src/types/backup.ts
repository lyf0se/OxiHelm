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
