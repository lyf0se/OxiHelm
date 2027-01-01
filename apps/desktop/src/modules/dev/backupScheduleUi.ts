import type { DbBackupJob, SaveDbBackupJobInput } from "../../types/backup";

/** 定时备份调度展示与前端校验（与后端 `backup_schedule.rs` 校验口径一致）。 */

export const BACKUP_WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const TIME_OF_DAY_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const TIMEZONE_PATTERN = /^UTC(?:[+-](?:0\d|1[0-4]):[0-5]\d)?$/;

export function describeBackupSchedule(
  job: Pick<DbBackupJob, "scheduleKind" | "intervalHours" | "timeOfDay" | "weekday" | "timezone">,
): string {
  const kind = job.scheduleKind ?? "interval";
  const tz = job.timezone?.trim() || "UTC";
  if (kind === "hourly") return `每小时整点（${tz}）`;
  if (kind === "daily") return `每天 ${job.timeOfDay || "00:00"}（${tz}）`;
  if (kind === "weekly") {
    const idx = job.weekday ?? 0;
    const day = idx >= 0 && idx < BACKUP_WEEKDAY_LABELS.length ? BACKUP_WEEKDAY_LABELS[idx] : "周日";
    return `每${day} ${job.timeOfDay || "00:00"}（${tz}）`;
  }
  return `每 ${job.intervalHours} 小时`;
}

export function validateBackupScheduleInput(
  input: Pick<SaveDbBackupJobInput, "scheduleKind" | "timeOfDay" | "weekday" | "timezone">,
): string | null {
  const kind = input.scheduleKind ?? "interval";
  const tz = input.timezone?.trim();
  if (tz && !TIMEZONE_PATTERN.test(tz)) {
    return "时区仅支持 UTC 或 UTC±HH:MM（例如 UTC+08:00）";
  }
  if (kind === "daily" || kind === "weekly") {
    if (!TIME_OF_DAY_PATTERN.test(input.timeOfDay ?? "")) {
      return "请填写 HH:MM 格式的执行时间";
    }
  }
  if (kind === "weekly") {
    const weekday = input.weekday;
    if (weekday === null || weekday === undefined || weekday < 0 || weekday > 6) {
      return "请选择周几执行";
    }
  }
  return null;
}
