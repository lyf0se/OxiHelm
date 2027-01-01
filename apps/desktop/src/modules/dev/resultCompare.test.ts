import { describe, expect, it } from "vitest";
import {
  cellCompareKey,
  cellsEqual,
  commonColumns,
  compareResultSets,
  formatCompareValue,
} from "./resultCompare";

describe("多结果集对比纯函数", () => {
  it("按行序对比：统计相同/变更/新增/删除行与变更单元格", () => {
    const left = {
      columns: ["id", "name", "status"],
      rows: [
        [1, "Alice", "active"],
        [2, "Bob", "pending"],
        [3, "Carol", "active"],
      ],
    };
    const right = {
      columns: ["id", "name", "status"],
      rows: [
        [1, "Alice", "active"],
        [2, "Bobby", "pending"],
        [4, "Dave", "active"],
        [5, "Eve", "active"],
      ],
    };
    const diff = compareResultSets(left, right);
    expect(diff.columns).toEqual(["id", "name", "status"]);
    expect(diff.summary.sameRows).toBe(1);
    expect(diff.summary.changedRows).toBe(2);
    expect(diff.summary.removedRows).toBe(0);
    expect(diff.summary.addedRows).toBe(1);
    // 第 2 行 name 变更（1 格）+ 第 3 行 id/name 变更（2 格）
    expect(diff.summary.changedCells).toBe(3);
    expect(diff.rows[1].status).toBe("changed");
    expect(diff.rows[1].cells.find((c) => c.column === "name")).toMatchObject({
      left: "Bob",
      right: "Bobby",
      changed: true,
    });
    expect(diff.rows[2].status).toBe("changed");
    expect(diff.rows[3].status).toBe("added");

    // 左侧多出行时按行序归为 removed
    const removedDiff = compareResultSets(right, left);
    expect(removedDiff.summary.removedRows).toBe(1);
    expect(removedDiff.rows[3].status).toBe("removed");
  });

  it("列并集与新增/删除列统计，缺失侧单元格按 NULL 比较", () => {
    const left = { columns: ["id", "old_col"], rows: [[1, "x"]] };
    const right = { columns: ["id", "new_col"], rows: [[1, "y"]] };
    const diff = compareResultSets(left, right);
    expect(diff.columns).toEqual(["id", "old_col", "new_col"]);
    expect(diff.summary.addedColumns).toEqual(["new_col"]);
    expect(diff.summary.removedColumns).toEqual(["old_col"]);
    expect(diff.summary.changedRows).toBe(1);
    expect(diff.summary.changedCells).toBe(2);
    expect(commonColumns(left, right)).toEqual(["id"]);
  });

  it("按键列对齐：乱序行仍正确配对，重复键按出现顺序匹配", () => {
    const left = {
      columns: ["id", "name"],
      rows: [
        [1, "A"],
        [2, "B"],
        [2, "B-dup"],
      ],
    };
    const right = {
      columns: ["name", "id"], // 键列位置不同也应正确对齐
      rows: [
        ["B", 2],
        ["A", 1],
        [undefined, 3],
      ],
    };
    const diff = compareResultSets(left, right, { keyColumn: "id" });
    // id=1 / id=2 配对成功，id=2 第二行右侧缺失（removed），id=3 右侧新增
    expect(diff.summary.sameRows).toBe(2);
    expect(diff.summary.removedRows).toBe(1);
    expect(diff.summary.addedRows).toBe(1);
    expect(diff.rows[0].key).toContain("1");
    expect(diff.rows[0].status).toBe("same");
    const removed = diff.rows.find((r) => r.status === "removed");
    expect(removed?.cells.find((c) => c.column === "name")?.left).toBe("B-dup");
    const added = diff.rows.find((r) => r.status === "added");
    expect(added?.cells.find((c) => c.column === "id")?.right).toBe(3);
  });

  it("键列仅一侧存在时回落行序对齐；对象值比较与键序无关", () => {
    const left = { columns: ["id", "meta"], rows: [[1, { b: 2, a: 1 }]] };
    const right = { columns: ["meta", "id"], rows: [[{ a: 1, b: 2 }, 1]] };
    expect(cellsEqual({ b: 2, a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(cellCompareKey({ a: 1 })).toBe('{"a":1}');
    expect(cellsEqual(null, undefined)).toBe(true);
    expect(cellsEqual(null, 0)).toBe(false);
    const diff = compareResultSets(left, right, { keyColumn: "missing_key" });
    expect(diff.summary.changedRows).toBe(0);
    expect(diff.summary.sameRows).toBe(1);
  });

  it("maxRows 仅截断展示行，汇总统计覆盖全部行", () => {
    const left = { columns: ["id"], rows: Array.from({ length: 10 }, (_, i) => [i]) };
    const right = { columns: ["id"], rows: Array.from({ length: 10 }, (_, i) => [i + 1]) };
    const diff = compareResultSets(left, right, { maxRows: 3 });
    expect(diff.rows).toHaveLength(3);
    expect(diff.truncated).toBe(true);
    expect(diff.summary.leftRows).toBe(10);
    expect(diff.summary.changedRows).toBe(10);
  });

  it("formatCompareValue 处理 NULL / 对象 / 原始值", () => {
    expect(formatCompareValue(null)).toBe("NULL");
    expect(formatCompareValue(undefined)).toBe("NULL");
    expect(formatCompareValue("abc")).toBe("abc");
    expect(formatCompareValue(42)).toBe("42");
    expect(formatCompareValue({ a: 1 })).toBe('{"a":1}');
  });

  it("onlyDiff 在截断前过滤：差异行位于 2000 行之后也能展示，且 totalRows 记录对齐总行数", () => {
    const left = { columns: ["id"], rows: [[1], [2], [3], [4]] };
    const right = { columns: ["id"], rows: [[1], [2], [3], [99]] };
    const diff = compareResultSets(left, right, { maxRows: 1, onlyDiff: true });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0].status).toBe("changed");
    expect(diff.rows[0].key).toBe("第 4 行");
    expect(diff.summary.changedRows).toBe(1);
    expect(diff.summary.sameRows).toBe(3);
    expect(diff.totalRows).toBe(4);
    expect(diff.truncated).toBe(false);

    const allChanged = compareResultSets(
      { columns: ["id"], rows: [[1], [2], [3]] },
      { columns: ["id"], rows: [[10], [20], [30]] },
      { maxRows: 1, onlyDiff: true },
    );
    expect(allChanged.rows).toHaveLength(1);
    expect(allChanged.truncated).toBe(true);
    expect(allChanged.totalRows).toBe(3);
  });
});
