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
      targetKind: "sqlite",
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
    expect(summary).not.toContain("COPY");
    expect(summary).not.toContain("自适应拆批");
  });

  it("计划摘要：写入加速提示仅依赖目标引擎与模式，自动批大小显示引擎默认", () => {
    const base = {
      sourceConnectionName: "源库",
      sourceDatabase: "",
      sourceTables: ["t"],
      targetConnectionName: "目标库",
      targetDatabase: "",
      targetTables: ["t"],
      batchSize: null,
    };
    const pgAppend = buildRunnerPlanSummary({ ...base, targetKind: "postgres", mode: "append", autoCreate: false });
    expect(pgAppend).toContain("PostgreSQL 目标走 COPY 文本流批写");
    expect(pgAppend).toContain("每批按引擎默认");
    const pgCreate = buildRunnerPlanSummary({ ...base, targetKind: "postgres", mode: "append", autoCreate: true });
    expect(pgCreate).toContain("自动建表");
    expect(pgCreate).toContain("COPY 文本流批写");
    const pgUpsert = buildRunnerPlanSummary({ ...base, targetKind: "postgres", mode: "upsert", autoCreate: true });
    expect(pgUpsert).toContain("自动建表");
    expect(pgUpsert).not.toContain("COPY");
    expect(pgUpsert).not.toContain("自适应拆批");
    const myUpsert = buildRunnerPlanSummary({ ...base, targetKind: "mysql", mode: "upsert", autoCreate: false });
    expect(myUpsert).toContain("MySQL/MariaDB 按 1 MB 字节上限自适应拆批");
    const sqliteAppend = buildRunnerPlanSummary({ ...base, targetKind: "sqlite", mode: "append", autoCreate: true });
    expect(sqliteAppend).not.toContain("COPY");
    expect(sqliteAppend).not.toContain("自适应拆批");
  });
});
