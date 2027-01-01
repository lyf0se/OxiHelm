import { describe, expect, it } from "vitest";
import {
  executedRangeForCursor,
  executedRangesForSpans,
  mapErrorRange,
  planRunStatements,
} from "./sqlErrorRange";
import { splitSqlStatements } from "../../lib/sqlSplit";

describe("P1-4 修复：多语句错误位置换算到编辑器全文坐标", () => {
  const fullSql = "SELECT 1 AS a;\nSELECT * FORM broken;\nSELECT 3 AS c;";

  it("执行全部：每条语句记录完整编辑器起点，错误在语句内定位后加基址映射", () => {
    const plan = planRunStatements({
      sqlText: fullSql,
      mode: "all",
      selectedText: "",
      selectionFrom: null,
      cursorOffset: 0,
    });
    expect(plan.statements).toEqual([
      "SELECT 1 AS a",
      "SELECT * FORM broken",
      "SELECT 3 AS c",
    ]);
    const second = plan.ranges[1];
    expect(second?.baseOffset).toBe(fullSql.indexOf("SELECT * FORM"));
    // 驱动报错位置相对被执行的语句片段
    const range = mapErrorRange(fullSql, second, "Incorrect syntax near 'FORM'.");
    expect(range).toEqual({
      from: fullSql.indexOf("FORM"),
      to: fullSql.indexOf("FORM") + 4,
    });
    const from = range?.from ?? -1;
    expect(fullSql.slice(from, range?.to ?? -1)).toBe("FORM");
  });

  it("MySQL at line / column 相对语句片段解析后再映射回全文", () => {
    const plan = planRunStatements({
      sqlText: fullSql,
      mode: "all",
      selectedText: "",
      selectionFrom: null,
      cursorOffset: 0,
    });
    // 第二段语句内第 1 行第 10 列 → 全文对应位置（语句文本 "SELECT * FORM broken"）
    const range = mapErrorRange(
      fullSql,
      plan.ranges[1],
      "You have an error in your SQL syntax at line 1, column 10",
    );
    expect(range?.from).toBe(fullSql.indexOf("SELECT * FORM") + 9);
    expect(range?.from).toBe(fullSql.indexOf("FORM"));
  });

  it("执行当前语句：光标定位到第二条语句并使用第二条语句基址而非整篇偏移", () => {
    const cursor = fullSql.indexOf("FORM");
    const range = executedRangeForCursor(fullSql, cursor);
    expect(range?.sql).toBe("SELECT * FORM broken");
    expect(range?.baseOffset).toBe(fullSql.indexOf("SELECT * FORM"));
    expect(range).toEqual(executedRangeForCursor(fullSql, fullSql.indexOf("broken")));

    const mapped = mapErrorRange(fullSql, range, 'near "FORM": syntax error');
    expect(mapped).toEqual({
      from: fullSql.indexOf("FORM"),
      to: fullSql.indexOf("FORM") + 4,
    });
  });

  it("执行选中文本：语句基址叠加选区起点", () => {
    const selectionFrom = fullSql.indexOf("SELECT * FORM");
    const selectedText = fullSql.slice(selectionFrom, fullSql.indexOf(";", selectionFrom));
    const plan = planRunStatements({
      sqlText: fullSql,
      mode: "current",
      selectedText,
      selectionFrom,
      cursorOffset: selectionFrom,
    });
    expect(plan.statements).toEqual(["SELECT * FORM broken"]);
    expect(plan.ranges[0]).toEqual({
      sql: "SELECT * FORM broken",
      baseOffset: selectionFrom,
    });
    const mapped = mapErrorRange(fullSql, plan.ranges[0], 'near "FORM": syntax error');
    expect(mapped?.from).toBe(fullSql.indexOf("FORM"));
  });

  it("外部覆盖 SQL（不在编辑器原文中）范围为 null 时回退整篇定位", () => {
    const plan = planRunStatements({
      sqlText: fullSql,
      mode: "current",
      overrideSql: "SELECT 9",
      selectedText: "",
      selectionFrom: null,
      cursorOffset: 0,
    });
    expect(plan).toEqual({ statements: ["SELECT 9"], ranges: [null] });

    const fallback = mapErrorRange(
      fullSql,
      null,
      "Incorrect syntax near 'broken'.",
    );
    expect(fallback).toEqual({
      from: fullSql.indexOf("broken"),
      to: fullSql.indexOf("broken") + 6,
    });
  });

  it("片段无法解析位置时回退整篇；空文本/无消息返回 null；越界偏移被夹紧", () => {
    const plan = planRunStatements({
      sqlText: fullSql,
      mode: "all",
      selectedText: "",
      selectionFrom: null,
      cursorOffset: 0,
    });
    expect(mapErrorRange(fullSql, plan.ranges[1], null)).toBeNull();
    expect(mapErrorRange("", { sql: "SELECT 1", baseOffset: 0 }, 'near "x"')).toBeNull();
    // 片段内无该 token → 回退整篇仍可定位
    expect(mapErrorRange(fullSql, plan.ranges[0], 'near "FORM": syntax error')?.from).toBe(
      fullSql.indexOf("FORM"),
    );
    // 人为超大基址被夹紧到文档末尾且不抛错
    const clamped = mapErrorRange(
      "SELECT 1",
      { sql: 'SELECT "zz"', baseOffset: 999 },
      'near "zz": syntax error',
    );
    expect(clamped).toEqual({ from: 7, to: 8 });
  });

  it("多语句片段（执行全部）每条范围与 splitSqlStatements 对齐且不重复", () => {
    const spans = splitSqlStatements(fullSql);
    const ranges = executedRangesForSpans(fullSql, spans);
    expect(ranges).toHaveLength(3);
    ranges.forEach((range, idx) => {
      expect(fullSql.slice(range.baseOffset, range.baseOffset + range.sql.length)).toBe(range.sql);
      expect(ranges[idx].sql).toBe(spans[idx].sql);
    });
    expect(ranges[0].baseOffset).toBe(0);
  });
});
