import { describe, expect, it } from "vitest";
import {
  backupTimezoneError,
  describeBackupSchedule,
  parseBackupTimezoneOffsetMinutes,
  validateBackupScheduleInput,
} from "./backupScheduleUi";

describe("定时备份调度展示与校验", () => {
  it("按调度类型展示可读文案并兼容旧任务的 interval 缺省", () => {
    expect(describeBackupSchedule({ intervalHours: 6 })).toBe("每 6 小时");
    expect(describeBackupSchedule({ intervalHours: 24, scheduleKind: "interval" })).toBe("每 24 小时");
    expect(describeBackupSchedule({ intervalHours: 24, scheduleKind: "hourly", timezone: "UTC+08:00" })).toBe(
      "每小时整点（UTC+08:00）",
    );
    expect(
      describeBackupSchedule({ intervalHours: 24, scheduleKind: "daily", timeOfDay: "02:30", timezone: "UTC" }),
    ).toBe("每天 02:30（UTC）");
    expect(
      describeBackupSchedule({
        intervalHours: 24,
        scheduleKind: "weekly",
        timeOfDay: "23:05",
        weekday: 3,
        timezone: "UTC-05:00",
      }),
    ).toBe("每周三 23:05（UTC-05:00）");
  });

  it("拒绝非法时区、执行时间与星期，合法输入返回 null", () => {
    expect(validateBackupScheduleInput({ scheduleKind: "interval" })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "UTC" })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "daily", timeOfDay: "02:00", timezone: "UTC+08:00" })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "weekly", timeOfDay: "02:00", weekday: 0 })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "daily", timeOfDay: "25:00" })).toContain("HH:MM");
    expect(validateBackupScheduleInput({ scheduleKind: "weekly", timeOfDay: "02:00", weekday: 9 })).toContain("周几");
    expect(validateBackupScheduleInput({ scheduleKind: "daily", timeOfDay: "02:30", timezone: "Asia/Shanghai" })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "weekly", timeOfDay: "09:00", weekday: 1, timezone: "Europe/Berlin" })).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "Not a zone" })).toContain("不受支持");
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "../etc/passwd" })).toContain("不受支持");
  });
});

describe("时区偏移解析前后端同口径（对照 backup_schedule.rs 单测）", () => {
  it("接受 UTC/GMT/Z、±HH、±HHMM、±HH:MM 与裸偏移", () => {
    expect(parseBackupTimezoneOffsetMinutes(undefined)).toBe(0);
    expect(parseBackupTimezoneOffsetMinutes("")).toBe(0);
    expect(parseBackupTimezoneOffsetMinutes("UTC")).toBe(0);
    expect(parseBackupTimezoneOffsetMinutes("GMT")).toBe(0);
    expect(parseBackupTimezoneOffsetMinutes("Z")).toBe(0);
    expect(parseBackupTimezoneOffsetMinutes("utc+8")).toBe(480);
    expect(parseBackupTimezoneOffsetMinutes("UTC+08:00")).toBe(480);
    expect(parseBackupTimezoneOffsetMinutes("+08:00")).toBe(480);
    expect(parseBackupTimezoneOffsetMinutes("UTC-05:30")).toBe(-330);
    expect(parseBackupTimezoneOffsetMinutes("UTC+0530")).toBe(330);
    expect(parseBackupTimezoneOffsetMinutes("GMT-12:00")).toBe(-720);
    expect(parseBackupTimezoneOffsetMinutes("UTC+14:00")).toBe(840);
    expect(backupTimezoneError("UTC+14:00")).toBeNull();
  });

  it("拒绝越界偏移与非法格式，并接受 IANA 时区名形态", () => {
    for (const bad of ["UTC+15:00", "UTC+14:01", "UTC-13:00", "UTC+08:60", "UTC+ab", "UTC+"]) {
      expect(parseBackupTimezoneOffsetMinutes(bad)).toBeNull();
      const err = backupTimezoneError(bad);
      expect(err).not.toBeNull();
      expect(err).toContain(bad);
    }
    expect(backupTimezoneError("UTC+15:00")).toContain("超出合法范围（-12:00 ~ +14:00）");
    expect(backupTimezoneError("UTC+ab")).toContain("格式非法");
    expect(backupTimezoneError("Asia/Shanghai")).toBeNull();
    expect(backupTimezoneError("Europe/Berlin")).toBeNull();
    expect(backupTimezoneError("America/Argentina/Buenos_Aires")).toBeNull();
    expect(backupTimezoneError("Etc/GMT+8")).toBeNull();
    expect(backupTimezoneError("Asia/Shanghai; DROP")).not.toBeNull();
    expect(parseBackupTimezoneOffsetMinutes("Asia/Shanghai")).toBeNull();
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "UTC-13:00" })).toContain(
      "超出合法范围",
    );
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "GMT+08:00" })).toBeNull();
  });
});
