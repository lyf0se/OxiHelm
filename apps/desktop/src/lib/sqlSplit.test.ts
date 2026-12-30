import { describe, expect, it } from "vitest";
import { extractStatementAtCursor, splitSqlStatements } from "./sqlSplit";

describe("sqlSplit 词法感知 SQL 语句拆分", () => {
  it("正确拆分多条常规语句并忽略字符串与注释中的分号", () => {
    const sql = [
      "-- 首行注释; 不应拆分",
      "SELECT 'a;b' AS txt, 'it''s;ok' AS esc FROM users;",
      "/* 块注释 ; 内部分号 */",
      "UPDATE users SET bio = \"x;y\" WHERE id = 1;",
    ].join("\n");

    const spans = splitSqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(spans[0].sql).toContain("SELECT 'a;b'");
    expect(spans[1].sql).toContain('UPDATE users SET bio = "x;y"');
  });

  it("支持 PostgreSQL 美元引号函数体内的分号不误拆", () => {
    const sql = `
      CREATE FUNCTION demo() RETURNS int AS $$
      BEGIN
        RETURN 1;
      END;
      $$ LANGUAGE plpgsql;
      SELECT demo();
    `;
    const spans = splitSqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(spans[0].sql).toContain("RETURN 1;");
    expect(spans[1].sql).toBe("SELECT demo()");
  });

  it("按光标位置精确提取当前所在单条语句", () => {
    const sql = "SELECT 1 AS a;\nSELECT 2 AS b;\nSELECT 3 AS c;";
    const posFirst = sql.indexOf("1 AS");
    const posSecond = sql.indexOf("2 AS");
    const posEnd = sql.length;

    expect(extractStatementAtCursor(sql, posFirst)).toBe("SELECT 1 AS a");
    expect(extractStatementAtCursor(sql, posSecond)).toBe("SELECT 2 AS b");
    expect(extractStatementAtCursor(sql, posEnd)).toBe("SELECT 3 AS c");
  });
});
