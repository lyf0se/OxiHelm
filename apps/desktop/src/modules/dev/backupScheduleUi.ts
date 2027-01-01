import type { DbBackupJob, SaveDbBackupJobInput } from "../../types/backup";

/** 定时备份调度展示与前端校验（与后端 `backup_schedule.rs` 校验口径一致）。 */

export const BACKUP_WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const TIME_OF_DAY_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** IANA 时区名形态校验（如 `Asia/Shanghai` / `Europe/Berlin` / `America/Argentina/Buenos_Aires` / `Etc/GMT+8`）。 */
const IANA_TIMEZONE_PATTERN = /^[A-Za-z_][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/;

/** 是否为形态合法的 IANA 时区名（真实存在性以后端 jiff 捆绑的 IANA 时区数据库为准）。 */
export function isIanaTimezoneName(raw: string | null | undefined): boolean {
  const text = (raw ?? "").trim();
  return text.length > 0 && text.length <= 64 && IANA_TIMEZONE_PATTERN.test(text);
}

/**
 * 解析固定时区偏移（分钟，东为正），与后端 `backup_schedule::parse_timezone_offset` 同口径：
 * 接受 `UTC`/`GMT`/`Z`、`UTC±HH`/`UTC±HHMM`/`UTC±HH:MM`、`GMT±...` 及裸 `±HH:MM`；
 * 合法范围 `-12:00 ~ +14:00`（+14 仅允许整点）；返回 `null` 表示非法（IANA 名称由 `isIanaTimezoneName` 判断）。
 */
export function parseBackupTimezoneOffsetMinutes(raw: string | null | undefined): number | null {
  const text = (raw ?? "").trim();
  if (!text) return 0;
  const upper = text.toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "Z") return 0;
  const rest = upper.startsWith("UTC")
    ? upper.slice(3)
    : upper.startsWith("GMT")
      ? upper.slice(3)
      : upper;
  const signChar = rest[0];
  if (signChar !== "+" && signChar !== "-") return null;
  const sign = signChar === "+" ? 1 : -1;
  const digits = rest.slice(1).replaceAll(":", "");
  if (!/^\d{1,4}$/.test(digits)) return null;
  let hours: number;
  let minutes: number;
  if (digits.length <= 2) {
    hours = Number(digits);
    minutes = 0;
  } else {
    const split = digits.length - 2;
    hours = Number(digits.slice(0, split));
    minutes = Number(digits.slice(split));
  }
  if (minutes > 59 || hours > 14 || (hours === 14 && minutes > 0)) return null;
  const total = sign * (hours * 60 + minutes);
  if (total < -12 * 60) return null;
  return total;
}

/** 生成与后端一致的时区校验错误文案；合法返回 `null`。 */
export function backupTimezoneError(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  if (parseBackupTimezoneOffsetMinutes(text) !== null) return null;
  if (isIanaTimezoneName(text)) return null;
  const upper = text.toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "Z") return null;
  const rest = upper.startsWith("UTC")
    ? upper.slice(3)
    : upper.startsWith("GMT")
      ? upper.slice(3)
      : upper;
  if (rest[0] !== "+" && rest[0] !== "-") {
    return `时区 \`${text}\` 不受支持：仅支持 IANA 时区名（如 Asia/Shanghai / Europe/Berlin）或 UTC 固定偏移（如 UTC+08:00 / UTC-05:30）`;
  }
  const digits = rest.slice(1).replaceAll(":", "");
  if (!/^\d{1,4}$/.test(digits)) {
    return `时区偏移 \`${text}\` 格式非法：应为 UTC±HH:MM 或 UTC±HHMM`;
  }
  return `时区偏移 \`${text}\` 超出合法范围（-12:00 ~ +14:00）`;
}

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
  const tzError = backupTimezoneError(input.timezone);
  if (tzError) return tzError;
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
