import { describe, expect, it } from "vitest";
import { locateSqlErrorOffset, offsetToLineColumn } from "./sqlErrorLocation";

describe("locateSqlErrorOffset 驱动错误定位", () => {
  const sql = "SELECT id, name\nFROM users\nWHERE id = 1";

  it("sqlparser 风格 Line/Column（1 起始）换算为文档偏移", () => {
    const loc = locateSqlErrorOffset(sql, "Expected: end of statement, found: FORM at Line: 2, Column: 6");
    expect(loc).not.toBeNull();
    expect(loc?.line).toBe(2);
    expect(loc?.column).toBe(6);
    expect(sql.slice(loc?.from ?? 0, loc?.to ?? 0)).toBe("u");
  });

  it("MySQL at line N 与 at line N, column M", () => {
    const lineOnly = locateSqlErrorOffset(sql, "You have an error in your SQL syntax; check the manual at line 3");
    expect(lineOnly?.line).toBe(3);
    expect(lineOnly?.column).toBe(1);
    expect(sql.slice(lineOnly?.from ?? 0, lineOnly?.to ?? 0)).toBe("W");

    const withColumn = locateSqlErrorOffset(sql, "syntax error at line 2, column 3");
    expect(withColumn?.line).toBe(2);
    expect(withColumn?.column).toBe(3);
    expect(sql.slice(withColumn?.from ?? 0, withColumn?.to ?? 0)).toBe("O");
  });

  it("PostgreSQL at character N / 本地化位置 / ClickHouse failed at position", () => {
    const pg = locateSqlErrorOffset(sql, "ERROR: syntax error at or near \"name\" at character 13");
    expect(pg?.line).toBe(1);
    expect(pg?.column).toBe(13);
    expect(sql.slice(pg?.from ?? 0, pg?.to ?? 0)).toBe("a");

    const zh = locateSqlErrorOffset(sql, "[42601] 语法错误（位置：18）");
    expect(zh?.line).toBe(2);
    expect(zh?.column).toBe(2);

    const ch = locateSqlErrorOffset(sql, "Code: 62. Syntax error: failed at position 8 ('FROM')");
    expect(ch?.line).toBe(1);
    expect(ch?.column).toBe(8);
  });

  it("SQLite / SQL Server near 记号按词边界定位并返回记号范围", () => {
    const sqlite = locateSqlErrorOffset(
      "SELECT * FROM orders WHERE order_id = 1",
      'near "order_id": syntax error',
    );
    expect(sqlite).not.toBeNull();
    const sqliteFrom = sqlite?.from ?? -1;
    expect(sqliteFrom).toBe("SELECT * FROM orders WHERE ".length);
    expect(sqlite?.to).toBe(sqliteFrom + "order_id".length);

    const mssql = locateSqlErrorOffset("SELECT * FORM users", "Incorrect syntax near 'FORM'.");
    expect(mssql?.from).toBe("SELECT * ".length);
    expect(mssql?.to).toBe((mssql?.from ?? 0) + 4);
  });

  it("near 记号不存在、无法解析或空输入时返回 null", () => {
    expect(locateSqlErrorOffset(sql, 'near "missing_token": syntax error')).toBeNull();
    expect(locateSqlErrorOffset(sql, "connection refused")).toBeNull();
    expect(locateSqlErrorOffset("", "near \"x\"")).toBeNull();
    expect(locateSqlErrorOffset(sql, null)).toBeNull();
  });

  it("越界行列被夹紧到合法文档范围，offsetToLineColumn 处理边界", () => {
    const loc = locateSqlErrorOffset("SELECT 1", "at line 99, column 99");
    expect(loc?.from).toBe(7);
    expect(loc?.to).toBe(8);
    expect(offsetToLineColumn("a\nb", 0)).toEqual({ line: 1, column: 1 });
    expect(offsetToLineColumn("a\nb", 2)).toEqual({ line: 2, column: 1 });
  });
});
