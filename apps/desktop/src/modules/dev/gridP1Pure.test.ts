import { describe, expect, it } from "vitest";
import {
  EMPTY_GRID_LAYOUT,
  buildDisplayColumns,
  clampColumnWidth,
  clearColumnWidth,
  computeFloatingMenuPosition,
  computeVirtualWindow,
  gridLayoutStorageKey,
  maxVirtualScrollTop,
  moveColumnBy,
  normalizeColumnLayout,
  parseStoredColumnLayout,
  partitionFrozenFirst,
  reorderColumnTo,
  resolveFilteredRowPosition,
  rowHeightForDensity,
  setColumnWidth,
  toggleFrozenColumn,
} from "./gridLayout";
import { computeColumnStats, formatNullRate } from "./gridStats";
import {
  isEditablePasteTarget,
  parseTsvMatrix,
  selectedRowKeysToRows,
  shouldBulkPasteMatrix,
} from "./gridClipboard";
import {
  buildTableCountSql,
  parseCountResult,
  resolvePageSizeOptions,
} from "./gridPagination";
import {
  buildMarkdownTableContent,
  buildProtectedCsvContent,
  buildProtectedTsvContent,
  buildTableFullSelectSql,
  formatCellForSpreadsheet,
} from "./gridExport";
import type { DbQueryResult } from "../../types/oxihelm";

function emptyResult(rows: unknown[][]): DbQueryResult {
  return {
    columns: ["row_count"],
    rows,
    affectedRows: 0,
    elapsedMs: 1,
    truncated: false,
    message: "",
  };
}

describe("P1-3 网格布局纯函数（列宽/列序/冻结/虚拟窗口/行密度）", () => {
  it("clampColumnWidth 限制在合法区间并兜底非法值", () => {
    expect(clampColumnWidth(10)).toBe(60);
    expect(clampColumnWidth(220.4)).toBe(220);
    expect(clampColumnWidth(99999)).toBe(800);
    expect(clampColumnWidth(Number.NaN)).toBe(140);
  });

  it("normalizeColumnLayout 丢弃消失列、补齐新列并保留冻结顺序", () => {
    const normalized = normalizeColumnLayout(
      { order: ["email", "ghost"], widths: { email: 200, ghost: 100 }, frozen: ["ghost", "email"] },
      ["id", "name", "email"],
    );
    expect(normalized.order).toEqual(["email", "id", "name"]);
    expect(normalized.widths).toEqual({ email: 200 });
    expect(normalized.frozen).toEqual(["email"]);
  });

  it("buildDisplayColumns 计算源列下标、生效宽度与冻结列 sticky 偏移", () => {
    const cols = buildDisplayColumns(["id", "name", "email"], {
      order: ["email", "id", "name"],
      widths: { email: 200, id: 80 },
      frozen: ["email", "id"],
    });
    expect(cols.map((c) => [c.name, c.sourceIndex, c.width, c.frozen, c.left])).toEqual([
      ["email", 2, 200, true, 44],
      ["id", 0, 80, true, 244],
      ["name", 1, null, false, null],
    ]);
  });

  it("buildDisplayColumns 对未设宽度的冻结列使用默认宽度 140 并累计偏移", () => {
    const cols = buildDisplayColumns(["id", "name"], { order: [], widths: {}, frozen: ["id"] });
    expect(cols[0]).toMatchObject({ name: "id", width: 140, frozen: true, left: 44 });
    expect(cols[1]).toMatchObject({ name: "name", width: null, frozen: false, left: null });
  });

  it("列序调整：拖拽插入式重排与按位移移动", () => {
    const cols = ["id", "name", "email"];
    expect(reorderColumnTo(cols, EMPTY_GRID_LAYOUT, "email", "id").order).toEqual([
      "email",
      "id",
      "name",
    ]);
    expect(reorderColumnTo(cols, EMPTY_GRID_LAYOUT, "id", "name").order).toEqual([
      "name",
      "id",
      "email",
    ]);
    expect(moveColumnBy(cols, EMPTY_GRID_LAYOUT, "id", 1).order).toEqual(["name", "id", "email"]);
    expect(moveColumnBy(cols, EMPTY_GRID_LAYOUT, "id", -1).order).toEqual(cols);
    expect(moveColumnBy(cols, EMPTY_GRID_LAYOUT, "email", 1).order).toEqual(cols);
  });

  it("冻结切换、列宽设置与清除", () => {
    const frozen = toggleFrozenColumn(EMPTY_GRID_LAYOUT, "email");
    expect(frozen.frozen).toEqual(["email"]);
    expect(toggleFrozenColumn(frozen, "email").frozen).toEqual([]);

    const sized = setColumnWidth(["id", "name"], EMPTY_GRID_LAYOUT, "name", 9999);
    expect(sized.widths).toEqual({ name: 800 });
    expect(clearColumnWidth(["id", "name"], sized, "name").widths).toEqual({});
  });

  it("持久化解析：合法 JSON 还原布局，非法输入返回 null", () => {
    expect(parseStoredColumnLayout("not-json")).toBeNull();
    expect(parseStoredColumnLayout(null)).toBeNull();
    const restored = parseStoredColumnLayout(
      JSON.stringify({ order: ["name", "id"], widths: { name: 30 }, frozen: ["id", 123] }),
    );
    expect(restored).toEqual({ order: ["name", "id"], widths: { name: 60 }, frozen: ["id"] });
    expect(gridLayoutStorageKey("c1", "db", "tbl")).toContain("c1::db::tbl");
  });

  it("computeVirtualWindow 随行密度变化，并限定在合法区间", () => {
    const standard = computeVirtualWindow(2000, 1000 * 34, 460, 34, 48, 12);
    expect(standard).toEqual({
      startIndex: 986,
      endIndex: 1026,
      topSpacerHeight: 986 * 34,
      bottomSpacerHeight: (2000 - 1026) * 34,
    });
    const compact = computeVirtualWindow(2000, 1000 * 26, 460, rowHeightForDensity("compact"), 48, 12);
    expect(compact.startIndex).toBe(986);
    expect(compact.endIndex).toBe(1030);
    expect(compact.topSpacerHeight).toBe(986 * 26);
    expect(computeVirtualWindow(0, 0, 460, 34, 48, 12)).toMatchObject({ startIndex: 0, endIndex: 0 });
    expect(maxVirtualScrollTop(2000, 460, 34, 48)).toBe(48 + 2000 * 34 - 460);
  });

  it("resolveFilteredRowPosition 将原始 rIdx 映射到过滤后布局位置", () => {
    const indexed = [{ rIdx: 5 }, { rIdx: 9 }, { rIdx: 12 }];
    expect(resolveFilteredRowPosition(indexed, 12)).toBe(2);
    expect(resolveFilteredRowPosition(indexed, 5)).toBe(0);
    expect(resolveFilteredRowPosition(indexed, 7)).toBe(-1);
    expect(resolveFilteredRowPosition(indexed, null)).toBe(-1);
  });
});

describe("P1-3 字段统计（当前页）", () => {
  it("统计空值数/空值率/唯一数及数值最小最大", () => {
    const stats = computeColumnStats([[1], [2], [null], ["x"], [1], [undefined]], 0);
    expect(stats).toMatchObject({
      total: 6,
      nonNull: 4,
      nullCount: 2,
      uniqueCount: 3,
      min: "1",
      max: "2",
    });
    expect(stats.nullRate).toBeCloseTo(2 / 6);
    expect(formatNullRate(stats.nullRate)).toBe("33.3%");
  });

  it("纯文本列按字典序给出最小/最大，空结果安全兜底", () => {
    const textStats = computeColumnStats([["b"], ["a"], [null], ["c"]], 0);
    expect(textStats.min).toBe("a");
    expect(textStats.max).toBe("c");
    expect(textStats.uniqueCount).toBe(3);
    expect(formatNullRate(textStats.nullRate)).toBe("25.0%");

    const empty = computeColumnStats([], 0);
    expect(empty).toMatchObject({
      total: 0,
      nonNull: 0,
      nullCount: 0,
      nullRate: 0,
      uniqueCount: 0,
      min: null,
      max: null,
    });
  });
});

describe("P1-3 剪贴板 TSV 解析", () => {
  it("解析 CRLF、引号字段、内嵌制表符/换行与转义引号，且尾随换行不产生空行", () => {
    const matrix = parseTsvMatrix('a\tb\r\n"hello\tworld"\t"x""y"\n"line1\nline2"\tz\n');
    expect(matrix).toEqual([
      ["a", "b"],
      ["hello\tworld", 'x"y'],
      ["line1\nline2", "z"],
    ]);
    expect(parseTsvMatrix("")).toEqual([]);
    expect(parseTsvMatrix("single")).toEqual([["single"]]);
  });

  it("仅多行或多列才判定为批量粘贴矩阵", () => {
    expect(shouldBulkPasteMatrix([])).toBe(false);
    expect(shouldBulkPasteMatrix([["a"]])).toBe(false);
    expect(shouldBulkPasteMatrix([["a", "b"]])).toBe(true);
    expect(shouldBulkPasteMatrix([["a"], ["b"]])).toBe(true);
  });

  it("识别输入控件粘贴目标，并按原始下标升序还原选中行", () => {
    expect(isEditablePasteTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditablePasteTarget({ tagName: "DIV" } as unknown as EventTarget)).toBe(false);
    expect(isEditablePasteTarget(null)).toBe(false);

    const rows = [["r0"], ["r1"], ["r2"], ["r3"]];
    expect(selectedRowKeysToRows(["row:3", "new:tmp", "row:0", "row:3", "row:99"], rows)).toEqual([
      ["r0"],
      ["r3"],
    ]);
  });
});

describe("P1-3 COUNT(*) 与分页纯函数", () => {
  it("按方言安全引用表名构造 COUNT(*) 并拒绝分号", () => {
    expect(buildTableCountSql("sqlite", "main", "orders", "")).toEqual({
      ok: true,
      sql: 'SELECT COUNT(*) AS row_count FROM "orders";',
    });
    expect(buildTableCountSql("postgres", "public", "orders", "status = 'a'")).toEqual({
      ok: true,
      sql: "SELECT COUNT(*) AS row_count FROM \"orders\" WHERE status = 'a';",
    });
    expect(buildTableCountSql("mysql", "shop", "orders", "id > 1")).toEqual({
      ok: true,
      sql: "SELECT COUNT(*) AS row_count FROM `shop`.`orders` WHERE id > 1;",
    });
    expect(buildTableCountSql("sqlserver", "dbo", "orders", "")).toEqual({
      ok: true,
      sql: "SELECT COUNT(*) AS row_count FROM [orders];",
    });
    const rejected = buildTableCountSql("sqlite", "main", "orders", "id > 1; DROP TABLE x");
    expect(rejected.ok).toBe(false);
  });

  it("解析 COUNT(*) 结果并丢弃非法值", () => {
    expect(parseCountResult(emptyResult([[42]]))).toBe(42);
    expect(parseCountResult(emptyResult([["0042"]]))).toBe(42);
    expect(parseCountResult(emptyResult([["abc"]]))).toBeNull();
    expect(parseCountResult(emptyResult([[-1]]))).toBeNull();
    expect(parseCountResult(emptyResult([[null]]))).toBeNull();
    expect(parseCountResult(emptyResult([]))).toBeNull();
  });

  it("每页条数选项放宽到 2000 且始终包含当前值", () => {
    expect(resolvePageSizeOptions(100)).toEqual([50, 100, 200, 500, 1000, 2000]);
    expect(resolvePageSizeOptions(300)).toEqual([50, 100, 200, 300, 500, 1000, 2000]);
  });
});

describe("P1-3 导出公式防护与全量 SQL", () => {
  it("电子表格公式注入防护：危险前缀加单引号，纯数字/负数不误伤", () => {
    expect(formatCellForSpreadsheet("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(formatCellForSpreadsheet("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(formatCellForSpreadsheet("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(formatCellForSpreadsheet("\t=1")).toBe("'\t=1");
    expect(formatCellForSpreadsheet("\r=1")).toBe("'\r=1");
    expect(formatCellForSpreadsheet("-12.5")).toBe("-12.5");
    expect(formatCellForSpreadsheet("-")).toBe("'-");
    expect(formatCellForSpreadsheet("007")).toBe("007");
    expect(formatCellForSpreadsheet("hello")).toBe("hello");
    expect(formatCellForSpreadsheet(null)).toBe("");
    expect(formatCellForSpreadsheet(undefined)).toBe("");
    expect(formatCellForSpreadsheet(-3.5)).toBe("-3.5");
    // 对象序列化后以 `{` 开头，不属于公式危险前缀，保持原样
    expect(formatCellForSpreadsheet({ a: "=1" })).toBe('{"a":"=1"}');
  });

  it("生成带公式防护的 CSV / TSV / Markdown 内容", () => {
    const columns = ["id", "note"];
    const rows = [
      [1, "=SUM(A1)"],
      [2, "a,b"],
      [3, "line1\nline2"],
    ];
    expect(buildProtectedCsvContent(columns, rows)).toBe(
      'id,note\n1,\'=SUM(A1)\n2,"a,b"\n3,"line1\nline2"',
    );
    expect(buildProtectedTsvContent(columns, [[1, "=1"], [2, "a\tb"]])).toBe(
      "id\tnote\n1\t'=1\n2\ta b",
    );
    expect(buildMarkdownTableContent(["a", "b"], [["x|y", "z"]])).toBe(
      "| a | b |\n| --- | --- |\n| x\\|y | z |",
    );
    expect(buildProtectedCsvContent([], rows)).toBe("");
  });

  it("构造导出全量数据的 SELECT（无 LIMIT）并拒绝分号", () => {
    expect(buildTableFullSelectSql("mysql", "shop", "orders", "id > 1", "id desc")).toEqual({
      ok: true,
      sql: "SELECT * FROM `shop`.`orders` WHERE id > 1 ORDER BY id desc;",
    });
    expect(buildTableFullSelectSql("sqlite", "main", "orders", "", "")).toEqual({
      ok: true,
      sql: 'SELECT * FROM "orders";',
    });
    expect(buildTableFullSelectSql("postgres", "public", "orders", "id > 1; ", "").ok).toBe(false);
  });
});

describe("P1-3 冻结列前序不变量（sticky left 连续无交叠）", () => {
  it("冻结非首列时移到冻结区（展示最左），取消冻结后回到未冻结列", () => {
    const cols = ["id", "name", "email"];
    const frozenEmail = toggleFrozenColumn(
      normalizeColumnLayout(EMPTY_GRID_LAYOUT, cols),
      "email",
    );
    expect(frozenEmail.order).toEqual(["email", "id", "name"]);
    const display = buildDisplayColumns(cols, frozenEmail);
    expect(display.map((c) => [c.name, c.sourceIndex, c.left])).toEqual([
      ["email", 2, 44],
      ["id", 0, null],
      ["name", 1, null],
    ]);
    const unfrozen = toggleFrozenColumn(frozenEmail, "email");
    // 取消冻结保留当前列序（不跳回原位置），仅解除 sticky 冻结
    expect(unfrozen.order).toEqual(["email", "id", "name"]);
    expect(unfrozen.frozen).toEqual([]);
    expect(buildDisplayColumns(cols, unfrozen).map((c) => c.left)).toEqual([null, null, null]);
  });

  it("多冻结列偏移按列宽累计，重排/取消后偏移仍正确且冻结列并集不交叠", () => {
    const cols = ["a", "b", "c", "d"];
    let layout = normalizeColumnLayout(EMPTY_GRID_LAYOUT, cols);
    layout = setColumnWidth(cols, layout, "b", 200);
    layout = toggleFrozenColumn(layout, "b");
    layout = toggleFrozenColumn(layout, "d");
    expect(layout.order).toEqual(["b", "d", "a", "c"]);
    expect(layout.frozen).toEqual(["b", "d"]);
    let display = buildDisplayColumns(cols, layout);
    expect(display.map((c) => [c.name, c.left, c.width])).toEqual([
      ["b", 44, 200],
      ["d", 244, 140],
      ["a", null, null],
      ["c", null, null],
    ]);
    // 冻结区内左移 b：b 与 d 互换，偏移随新顺序重算
    layout = moveColumnBy(cols, layout, "b", 1);
    expect(layout.order).toEqual(["d", "b", "a", "c"]);
    display = buildDisplayColumns(cols, layout);
    expect(display.map((c) => [c.name, c.left])).toEqual([
      ["d", 44],
      ["b", 184],
      ["a", null],
      ["c", null],
    ]);
    // 冻结列拖到未冻结列上时只会在冻结区末尾落位，不会越过未冻结列
    const moved = reorderColumnTo(cols, layout, "d", "c");
    expect(moved.order).toEqual(["b", "d", "a", "c"]);
    // 取消 b 冻结后 b 落入未冻结区首位，d 仍固定最左
    layout = toggleFrozenColumn(layout, "b");
    expect(layout.order).toEqual(["d", "b", "a", "c"]);
    expect(layout.frozen).toEqual(["d"]);
  });

  it("partitionFrozenFirst 保持两组内部相对顺序且不修改入参", () => {
    const order = ["a", "b", "c", "d"];
    expect(partitionFrozenFirst(order, ["c", "a"])).toEqual(["a", "c", "b", "d"]);
    expect(order).toEqual(["a", "b", "c", "d"]);
    expect(partitionFrozenFirst([], ["x"])).toEqual([]);
  });
});

describe("P1-3 浮动列菜单视口定位纯函数", () => {
  const viewport = { width: 1024, height: 768 };

  it("默认贴在锚点下方，左边界夹紧到安全边距", () => {
    expect(
      computeFloatingMenuPosition({ left: 100, top: 100, bottom: 120 }, viewport, {
        width: 240,
        height: 300,
      }),
    ).toEqual({ left: 100, top: 124, placement: "below" });
    expect(
      computeFloatingMenuPosition({ left: -20, top: 100, bottom: 120 }, viewport, {
        width: 240,
        height: 300,
      }),
    ).toEqual({ left: 8, top: 124, placement: "below" });
    // 锚点为 0 的 jsdom/未布局场景也落在安全边距内
    expect(
      computeFloatingMenuPosition({ left: 0, top: 0, bottom: 0 }, viewport, {
        width: 240,
        height: 300,
      }),
    ).toEqual({ left: 8, top: 8, placement: "below" });
  });

  it("右下角锚点向左夹紧并在下方空间不足时向上翻转", () => {
    expect(
      computeFloatingMenuPosition({ left: 900, top: 700, bottom: 720 }, viewport, {
        width: 240,
        height: 300,
      }),
    ).toEqual({ left: 776, top: 396, placement: "above" });
    // 刚好放得下则保持向下
    expect(
      computeFloatingMenuPosition({ left: 900, top: 420, bottom: 440 }, viewport, {
        width: 240,
        height: 300,
      }),
    ).toEqual({ left: 776, top: 444, placement: "below" });
  });

  it("视口比菜单还小时上下左右均夹紧到安全边距内", () => {
    const pos = computeFloatingMenuPosition(
      { left: 50, top: 220, bottom: 240 },
      { width: 300, height: 260 },
      { width: 240, height: 300 },
    );
    expect(pos.left).toBeGreaterThanOrEqual(8);
    expect(pos.left + 240).toBeLessThanOrEqual(300 - 8);
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.placement).toBe("below");
  });
});

describe("P1-3 字段统计边界（布尔/数值字符串/大整数/混合类型）", () => {
  it("全 NULL 与空表安全兜底，空值率与唯一数正确", () => {
    expect(computeColumnStats([[null], [undefined], [null]], 0)).toMatchObject({
      total: 3,
      nonNull: 0,
      nullCount: 3,
      nullRate: 1,
      uniqueCount: 0,
      min: null,
      max: null,
    });
    expect(formatNullRate(1)).toBe("100.0%");
  });

  it("布尔列按文本比较 min/max，唯一值按类型区分", () => {
    const stats = computeColumnStats([[true], [false], [true], [null]], 0);
    expect(stats).toMatchObject({
      nonNull: 3,
      nullCount: 1,
      uniqueCount: 2,
      min: "false",
      max: "true",
    });
  });

  it("数值字符串按数值比较并保留原始文本（不被字典序误判 10 < 9）", () => {
    const stats = computeColumnStats([["10"], ["9"], ["100"], ["-2.5"], [null]], 0);
    expect(stats.min).toBe("-2.5");
    expect(stats.max).toBe("100");
    expect(stats.uniqueCount).toBe(4);
    const ints = computeColumnStats([["010"], ["9"]], 0);
    expect(ints.min).toBe("9");
    expect(ints.max).toBe("010");
  });

  it("超出安全整数范围的大整数（bigint 与大整数字符串）保持精确极值", () => {
    const bigints = computeColumnStats(
      [[9007199254740993n], [2n], [null], [9007199254740992n]],
      0,
    );
    expect(bigints.min).toBe("2");
    expect(bigints.max).toBe("9007199254740993");
    const bigStrings = computeColumnStats(
      [["9007199254740993"], ["9007199254740992"], ["-9007199254740995"]],
      0,
    );
    expect(bigStrings.min).toBe("-9007199254740995");
    expect(bigStrings.max).toBe("9007199254740993");
  });

  it("混合类型：数值集合参与极值，非数值文本忽略；纯数值字符串与浮点混合走数值比较", () => {
    const mixed = computeColumnStats([[1], [2], [null], ["x"], [1], [undefined]], 0);
    expect(mixed).toMatchObject({
      nonNull: 4,
      uniqueCount: 3,
      min: "1",
      max: "2",
    });
    const decimalMix = computeColumnStats([[2], ["10.5"], ["3"]], 0);
    expect(decimalMix.min).toBe("2");
    expect(decimalMix.max).toBe("10.5");
    const textAndNumericString = computeColumnStats([["10"], ["abc"], ["9"]], 0);
    expect(textAndNumericString.min).toBe("9");
    expect(textAndNumericString.max).toBe("10");
    // 非有限数值不参与数值极值
    const nonFinite = computeColumnStats([[Number.NaN], [5], [null]], 0);
    expect(nonFinite).toMatchObject({ nonNull: 2, uniqueCount: 2, min: "5", max: "5" });
  });

  it("对象单元格按 JSON 文本参与文本极值且同内容去重", () => {
    const stats = computeColumnStats([[{ a: 1 }], [{ a: 1 }], [{ b: 2 }]], 0);
    expect(stats.uniqueCount).toBe(2);
    expect(stats.min).toBe('{"a":1}');
    expect(stats.max).toBe('{"b":2}');
  });
});

describe("P1-3 审查回归：公式防护表头与精确十进制统计", () => {
  it("CSV/TSV 表头同样应用公式防护，普通与纯数字表头不受影响", () => {
    expect(buildProtectedCsvContent(["=SUM(A1)", "id", "a,b", "-12.5"], [[1, 2, 3, 4]])).toBe(
      '\'=SUM(A1),id,"a,b",-12.5\n1,2,3,4',
    );
    expect(buildProtectedTsvContent(["+cmd", "note"], [[1, "=1"]])).toBe(
      "'+cmd\tnote\n1\t'=1",
    );
    expect(buildProtectedCsvContent(["@rate", "\tlead"], [[1, 2]])).toBe(
      "'@rate,'\tlead\n1,2",
    );
  });

  it("大精度小数按精确十进制比较（不经 Number 舍入）", () => {
    const stats = computeColumnStats(
      [["90071992547409.93"], ["90071992547409.94"], ["9007199254740993.01"], ["9007199254740993.02"]],
      0,
    );
    expect(stats.min).toBe("90071992547409.93");
    expect(stats.max).toBe("9007199254740993.02");
    // 双精度下 9007199254740993.01 / .02 会坍缩为同一浮点值，精确比较必须区分
    const near = computeColumnStats([["9007199254740993.02"], ["9007199254740993.01"]], 0);
    expect(near.min).toBe("9007199254740993.01");
    expect(near.max).toBe("9007199254740993.02");
  });

  it("科学计数法、负值与混合类型精确比较并保留原始展示文本", () => {
    const exponent = computeColumnStats([["1e-3"], ["0.0009"], ["1.0000000000000001e-3"]], 0);
    expect(exponent.min).toBe("0.0009");
    expect(exponent.max).toBe("1.0000000000000001e-3");

    const negative = computeColumnStats([["-1.5"], ["-10.25"], ["-1.5000000000000001"], ["0"]], 0);
    expect(negative.min).toBe("-10.25");
    expect(negative.max).toBe("0");

    const mixed = computeColumnStats([[2], ["10.5"], ["3"], [0.0000000000000001]], 0);
    expect(mixed.min).toBe("1e-16");
    expect(mixed.max).toBe("10.5");

    const bigExponent = computeColumnStats([["1.5e3"], ["1499.999"], ["-2E2"]], 0);
    expect(bigExponent.min).toBe("-2E2");
    expect(bigExponent.max).toBe("1.5e3");

    // 非数值文本仍被忽略，且非法指数不参与数值极值
    const invalid = computeColumnStats([["1e"], ["abc"], ["42"]], 0);
    expect(invalid.min).toBe("42");
    expect(invalid.max).toBe("42");
  });
});
