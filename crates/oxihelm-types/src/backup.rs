//! 数据库定时备份任务类型。
//!
//! 迭代 C P1-6 在保持旧清单/旧前端载荷完全兼容（全部新字段 `#[serde(default)]`）的前提下，
//! 将调度模型从单一 `interval_hours` 扩展为 `interval | hourly | daily | weekly` + 时刻/星期/时区。

use serde::{Deserialize, Serialize};

/// 备份调度频率类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbBackupScheduleKind {
    /// 固定间隔 `interval_hours` 小时（旧版默认行为）。
    #[default]
    Interval,
    /// 每小时触发一次：分钟数取自 `time_of_day`（缺省 `00`，即每小时整点）。
    Hourly,
    /// 每日 `time_of_day`（`HH:MM`，24 小时制，按任务时区解释）触发。
    Daily,
    /// 每周 `weekday`（0=周日 .. 6=周六）的 `time_of_day` 触发。
    Weekly,
}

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
    /// 调度类型（旧任务清单缺省为固定间隔 `interval`）。
    #[serde(default)]
    pub schedule_kind: DbBackupScheduleKind,
    /// 每日/每周/每小时的触发时刻 `HH:MM`（24 小时制，按 `timezone` 解释）。
    #[serde(default)]
    pub time_of_day: Option<String>,
    /// 每周触发日：0=周日 .. 6=周六（仅 `schedule_kind=weekly` 生效）。
    #[serde(default)]
    pub weekday: Option<u8>,
    /// 固定时区偏移：`UTC`、`UTC+08:00`、`+08:00`、`UTC-05:30` 等；缺省按 `UTC` 解释。
    #[serde(default)]
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    /// 调度类型；缺省为固定间隔（兼容旧前端只传 `intervalHours`）。
    #[serde(default)]
    pub schedule_kind: DbBackupScheduleKind,
    /// 每日/每周/每小时的触发时刻 `HH:MM`。
    #[serde(default)]
    pub time_of_day: Option<String>,
    /// 每周触发日：0=周日 .. 6=周六。
    #[serde(default)]
    pub weekday: Option<u8>,
    /// 固定时区偏移（`UTC` / `UTC±HH:MM`）；缺省 UTC。
    #[serde(default)]
    pub timezone: Option<String>,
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

/// 按表恢复 SQL 备份输入参数（仅恢复所选表的 DDL 与数据语句）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableRestoreInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选目标数据库名。
    #[serde(default)]
    pub database: Option<String>,
    /// 备份 SQL 文件路径。
    pub file_path: String,
    /// 待恢复的表名列表（支持 `表名` 或 `schema.表名`）。
    pub tables: Vec<String>,
    /// 用户是否已完成 L1/L2 风控确认。
    #[serde(default)]
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    #[serde(default)]
    pub confirm_phrase: Option<String>,
    /// 可选任务 ID（用于 `db_cancel_sql_io` 取消按表恢复筛选）；缺省由核心生成。
    #[serde(default)]
    pub task_id: Option<String>,
}
