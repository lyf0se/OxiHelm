import { describe, expect, it } from "vitest";
import {
  buildVisualWhereClause,
  detectUnixTimestamp,
  formatRowsAsInsertSql,
  formatRowsAsJson,
  formatRowsAsMarkdown,
  formatRowsAsTsv,
  inspectJsonCell,
  measureUtf8Size,
} from "./gridFormatters";
import type { VisualFilterRule } from "./gridFormatters";
import type { DbColumnMeta } from "../../types/oxihelm";

function colMetaMap(cols: DbColumnMeta[]): Map<string, DbColumnMeta> {
  return new Map(cols.map((c) => [c.name, c]));
}

describe("gridFormatters 可视化筛选与多格式序列化", () => {
  const sampleMeta = colMetaMap([
    {
      name: "id",
      dataType: "bigint",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: null,
      extra: "auto_increment",
      comment: null,
    },
    {
      name: "name",
      dataType: "varchar(100)",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
    {
      name: "deleted_at",
      dataType: "timestamp",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
  ]);

  it("按 MySQL 方言构造多规则 AND 条件并正确跳过未启用规则", () => {
    const rules: VisualFilterRule[] = [
      { id: "1", column: "id", operator: "gte", value: "100", enabled: true },
      { id: "2", column: "name", operator: "contains", value: "O'Neil", enabled: true },
      { id: "3", column: "deleted_at", operator: "is_null", value: "", enabled: true },
      { id: "4", column: "name", operator: "eq", value: "ignored", enabled: false },
    ];
    const clause = buildVisualWhereClause("mysql", rules, "AND", sampleMeta);
    expect(clause).toBe("`id` >= 100 AND `name` LIKE '%O''Neil%' AND `deleted_at` IS NULL");
  });

  it("按 PostgreSQL 方言构造 IN 与 OR 条件", () => {
    const rules: VisualFilterRule[] = [
      { id: "1", column: "id", operator: "in", value: "1, 2，3", enabled: true },
      { id: "2", column: "name", operator: "starts_with", value: "dev", enabled: true },
    ];
    const clause = buildVisualWhereClause("postgres", rules, "OR", sampleMeta);
    expect(clause).toBe('"id" IN (1, 2, 3) OR "name" LIKE \'dev%\'');
  });

  it("支持单行与多行复制为方言安全 INSERT SQL", () => {
    const sql = formatRowsAsInsertSql(
      "mysql",
      "app_db",
      "users",
      ["id", "name", "deleted_at"],
      [
        [1, "Alice", null],
        [2, "Bob's", "2026-12-30"],
      ],
      sampleMeta,
    );
    expect(sql).toBe(
      [
        "INSERT INTO `app_db`.`users` (`id`, `name`, `deleted_at`) VALUES (1, 'Alice', NULL);",
        "INSERT INTO `app_db`.`users` (`id`, `name`, `deleted_at`) VALUES (2, 'Bob''s', '2026-12-30');",
      ].join("\n"),
    );
  });

  it("支持格式化为 JSON（单行对象 / 多行数组）、Markdown 表格与 TSV", () => {
    const cols = ["id", "note"];
    const single = formatRowsAsJson(cols, [[1, "ok"]]);
    expect(JSON.parse(single)).toEqual({ id: 1, note: "ok" });

    const multi = formatRowsAsJson(cols, [
      [1, "a"],
      [2, null],
    ]);
    expect(JSON.parse(multi)).toEqual([
      { id: 1, note: "a" },
      { id: 2, note: null },
    ]);

    const md = formatRowsAsMarkdown(cols, [[1, "a|b\nc"]]);
    expect(md).toBe("| id | note |\n| --- | --- |\n| 1 | a\\|b<br/>c |");

    const tsv = formatRowsAsTsv(cols, [[1, "a\tb\nc"]]);
    expect(tsv).toBe("id\tnote\n1\ta b c");
  });

  it("正确识别结构化 JSON、秒/毫秒时间戳并避免误判", () => {
    const jsonOk = inspectJsonCell('{"k":1,"arr":[2,3]}');
    expect(jsonOk.valid).toBe(true);
    expect(jsonOk.isStructured).toBe(true);
    expect(jsonOk.formatted).toContain('\n  "k": 1');
    expect(jsonOk.minified).toBe('{"k":1,"arr":[2,3]}');

    expect(inspectJsonCell("12345").valid).toBe(false);
    expect(inspectJsonCell("{broken}").valid).toBe(false);

    const tsSec = detectUnixTimestamp("1735689600");
    expect(tsSec?.unit).toBe("s");
    expect(tsSec?.isoUtc).toBe("2025-01-01T00:00:00.000Z");

    const tsMs = detectUnixTimestamp(1735689600000);
    expect(tsMs?.unit).toBe("ms");
    expect(tsMs?.isoUtc).toBe("2025-01-01T00:00:00.000Z");

    // 非法长度或超出范围不应误判
    expect(detectUnixTimestamp("12345")).toBeNull();
    expect(detectUnixTimestamp("9999999999999")).toBeNull();

    const size = measureUtf8Size("锈舵");
    expect(size).toEqual({ chars: 2, bytes: 6 });
  });
});
