import { describe, expect, it } from "vitest";
import { describeBackupSchedule, validateBackupScheduleInput } from "./backupScheduleUi";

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
    expect(validateBackupScheduleInput({ scheduleKind: "hourly", timezone: "Asia/Shanghai" })).toContain("UTC");
  });
});
