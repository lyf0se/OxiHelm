import { describe, expect, it } from "vitest";
import { buildRunnerRiskCommand, buildRunnerPlanSummary, normalizeSelectedSourceTables, resolveRunnerTargetTables } from "./transferRunnerUi";

describe("transferRunnerUi 传输计划与代表性风控命令", () => {
  it("源表选择合并批量多选与手动输入并去重；目标表单表可改名、多表同名映射", () => {
    expect(normalizeSelectedSourceTables("orders", [])).toEqual(["orders"]);
    expect(normalizeSelectedSourceTables("orders", ["a", "b", "a", " "])).toEqual(["a", "b"]);
    expect(normalizeSelectedSourceTables("  ", [])).toEqual([]);
    expect(resolveRunnerTargetTables(["src"], "dst")).toEqual(["dst"]);
    expect(resolveRunnerTargetTables(["src"], "  ")).toEqual(["src"]);
    expect(resolveRunnerTargetTables(["a", "b"], "ignored")).toEqual(["a", "b"]);
  });

  it("append/replace/upsert + autoCreate 代表性风控命令按目标方言生成", () => {
    const mysqlReplace = buildRunnerRiskCommand({
      targetKind: "mysql",
      targetDatabase: "app",
      targetTables: ["users_new"],
      mode: "replace",
      autoCreate: true,
    });
    expect(mysqlReplace).toContain("CREATE TABLE IF NOT EXISTS `app`.`users_new`");
    expect(mysqlReplace).toContain("TRUNCATE TABLE `app`.`users_new`;");
    expect(mysqlReplace).toContain("INSERT INTO `app`.`users_new` (col1) VALUES (NULL);");

    const sqliteUpsert = buildRunnerRiskCommand({
      targetKind: "sqlite",
      targetDatabase: "main",
      targetTables: ["a", "b"],
      mode: "upsert",
      autoCreate: false,
    });
    expect(sqliteUpsert.split("\n")).toHaveLength(2);
    expect(sqliteUpsert).toContain('INSERT INTO "a" (col1) VALUES (NULL) ON CONFLICT (col1) DO UPDATE SET col1 = EXCLUDED.col1;');
    expect(sqliteUpsert).not.toContain("TRUNCATE");
    expect(sqliteUpsert).not.toContain("CREATE TABLE");

    const pgUpsert = buildRunnerRiskCommand({ targetKind: "postgres", targetDatabase: "analytics", targetTables: ["t"], mode: "upsert", autoCreate: false });
    expect(pgUpsert).toContain('ON CONFLICT (col1) DO UPDATE SET col1 = EXCLUDED.col1;');

    const sqReplace = buildRunnerRiskCommand({ targetKind: "sqlite", targetTables: ["t"], mode: "replace", autoCreate: false });
    expect(sqReplace).toContain('DELETE FROM "t";');
  });

  it("计划摘要说明多表、upsert/自动建表语义与不限 2000 行", () => {
    const summary = buildRunnerPlanSummary({
      sourceConnectionName: "源库",
      sourceDatabase: "shop",
      sourceTables: ["a", "b"],
      targetConnectionName: "目标库",
      targetDatabase: "analytics",
      targetTables: ["a", "b"],
      mode: "upsert",
      autoCreate: true,
      batchSize: 200,
    });
    expect(summary).toContain("共 2 张表");
    expect(summary).toContain("Upsert");
    expect(summary).toContain("自动建表");
    expect(summary).toContain("可移植默认值");
    expect(summary).toContain("不受 2000 行预览限制");
    expect(summary).toContain("每批 ≤200 行");
  });
});
