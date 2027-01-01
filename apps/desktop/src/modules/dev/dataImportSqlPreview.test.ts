import { describe, expect, it } from "vitest";
import { buildImportSqlPreview } from "./dataImportSqlPreview";
import type { DbColumnMeta, DbColumnMapping } from "../../types/oxihelm";

const TARGET_COLUMNS: DbColumnMeta[] = [
  { name: "id", dataType: "INTEGER", nullable: false, isPrimaryKey: true },
  { name: "name", dataType: "TEXT", nullable: true, isPrimaryKey: false },
  { name: "score", dataType: "REAL", nullable: true, isPrimaryKey: false },
  { name: "active", dataType: "BOOLEAN", nullable: true, isPrimaryKey: false },
];

const MAPPINGS: DbColumnMapping[] = [
  { sourceColumn: "id", targetColumn: "id", emptyAsNull: true },
  { sourceColumn: "name", targetColumn: "name", emptyAsNull: true },
  { sourceColumn: "score", targetColumn: "score", emptyAsNull: true },
  { sourceColumn: "active", targetColumn: "active", emptyAsNull: true },
];

describe("dataImportSqlPreview 写入 SQL 预览", () => {
  it("MySQL 转义字符串/空串转 NULL/布尔与数值类型，并限制前 N 条", () => {
    const result = buildImportSqlPreview({
      kind: "mysql",
      database: "app",
      table: "users",
      sourceColumns: ["id", "name", "score", "active"],
      mappings: MAPPINGS,
      rows: [
        [1, "O'Neil\\x", "12.5", "true"],
        [2, "", null, "false"],
        [3, "tail", 9.5, true],
      ],
      targetColumns: TARGET_COLUMNS,
      conflictMode: "abort",
      maxStatements: 2,
    });
    expect(result.totalRows).toBe(3);
    expect(result.shownRows).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.warning).toBeNull();
    const lines = result.sql.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "INSERT INTO `app`.`users` (`id`, `name`, `score`, `active`) VALUES (1, 'O''Neil\\\\x', 12.5, TRUE);",
    );
    expect(lines[1]).toBe(
      "INSERT INTO `app`.`users` (`id`, `name`, `score`, `active`) VALUES (2, NULL, NULL, FALSE);",
    );
  });

  it("冲突策略：SQLite IGNORE/REPLACE、PostgreSQL ON CONFLICT DO UPDATE/DO NOTHING、不支持引擎给出告警", () => {
    const base = {
      sourceColumns: ["id", "name", "score", "active"],
      mappings: MAPPINGS,
      rows: [[1, "Alice", 1.5, false]],
      targetColumns: TARGET_COLUMNS,
    };
    const sqliteSkip = buildImportSqlPreview({ ...base, kind: "sqlite", table: "users", conflictMode: "skip" });
    expect(sqliteSkip.sql).toContain('INSERT OR IGNORE INTO "users" ("id", "name", "score", "active") VALUES (1, \'Alice\', 1.5, 0);');

    const sqliteReplace = buildImportSqlPreview({ ...base, kind: "sqlite", table: "users", conflictMode: "replace" });
    expect(sqliteReplace.sql).toContain('INSERT OR REPLACE INTO "users"');

    const pgReplace = buildImportSqlPreview({ ...base, kind: "postgres", table: "public.users", conflictMode: "replace" });
    expect(pgReplace.sql).toContain(
      'ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name", "score" = EXCLUDED."score", "active" = EXCLUDED."active";',
    );

    const pgNoPk = buildImportSqlPreview({
      ...base,
      kind: "postgres",
      table: "users",
      targetColumns: TARGET_COLUMNS.map((c) => ({ ...c, isPrimaryKey: false })),
      conflictMode: "replace",
    });
    expect(pgNoPk.warning).toContain("主键");
    expect(pgNoPk.sql).not.toContain("ON CONFLICT");

    const mssqlSkip = buildImportSqlPreview({ ...base, kind: "sqlserver", table: "users", conflictMode: "skip" });
    expect(mssqlSkip.warning).toContain("不支持忽略冲突语法");
    expect(mssqlSkip.sql).toContain("INSERT INTO [users] ([id], [name], [score], [active])");

    // 标识符引用统一走 devSqlMutation（与 Rust dialect 模块一致）：ClickHouse 使用反引号
    const chSkip = buildImportSqlPreview({ ...base, kind: "clickhouse", table: "events", conflictMode: "skip" });
    expect(chSkip.sql).toContain("INSERT INTO `events` (`id`");
  });

  it("跳过未映射列、空映射与空数据返回提示，空串不转 NULL 时保留空字符串字面量", () => {
    const noMap = buildImportSqlPreview({
      kind: "sqlite",
      table: "users",
      sourceColumns: ["id"],
      mappings: [{ sourceColumn: "id", targetColumn: "", emptyAsNull: true }],
      rows: [[1]],
      targetColumns: TARGET_COLUMNS,
      conflictMode: "abort",
    });
    expect(noMap.sql).toBe("");
    expect(noMap.warning).toContain("尚未映射任何列");

    const partial = buildImportSqlPreview({
      kind: "sqlite",
      table: "users",
      sourceColumns: ["id", "name"],
      mappings: [
        { sourceColumn: "name", targetColumn: "name", emptyAsNull: false },
        { sourceColumn: "id", targetColumn: "", emptyAsNull: true },
      ],
      rows: [["x", ""]],
      targetColumns: TARGET_COLUMNS,
      conflictMode: "abort",
    });
    expect(partial.sql).toBe('INSERT INTO "users" ("name") VALUES (\'\');');
  });
});
