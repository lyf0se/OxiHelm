//! 数据库定时备份任务类型。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBackupRunSummary {
    pub ran_at: String,
    pub file_path: String,
    pub success: bool,
    pub message: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBackupJob {
    pub id: String,
    pub name: String,
    pub connection_id: String,
    pub database: String,
    pub interval_hours: u64,
    pub output_dir: String,
    pub retention_count: u32,
    pub enabled: bool,
    pub last_run_at: Option<String>,
    pub next_run_at: String,
    pub last_status: String,
    #[serde(default)]
    pub recent_runs: Vec<DbBackupRunSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDbBackupJobInput {
    pub id: Option<String>,
    pub name: String,
    pub connection_id: String,
    pub database: String,
    pub interval_hours: u64,
    pub output_dir: String,
    pub retention_count: u32,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBackupRunResult {
    pub job_id: String,
    pub file_path: String,
    pub size_bytes: u64,
    pub elapsed_ms: u64,
    pub message: String,
}
