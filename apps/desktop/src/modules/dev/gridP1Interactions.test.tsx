import { useState } from "react";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbQueryResult } from "../../types/oxihelm";
import type { ImeGate } from "../../lib/ime";
import { TableDataGrid } from "./TableDataGrid";
import { TablePaginationBar } from "./TablePaginationBar";
import { TableContextMenu } from "./TableContextMenu";
import { GridToolbar } from "./gridToolbar";
import { getGridDensity, setGridDensity } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { ActiveInlineCell, TableContextMenuState } from "./types";

const conn: ConnectionSummary = {
  id: "conn-1",
  name: "测试库",
  kind: "sqlite",
  env: "dev",
  host: ":memory:",
  port: 0,
  hasSecret: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function makeResult(columns: string[], rows: unknown[][]): DbQueryResult {
  return {
    columns,
    rows,
    affectedRows: 0,
    elapsedMs: 1,
    truncated: false,
    message: `返回 ${rows.length} 行`,
  };
}

function makeTab(overrides: Partial<TableViewerTab> = {}): TableViewerTab {
  const columns = ["id", "name", "note"];
  return {
    id: "tab-1",
    kind: "table",
    title: "orders",
    database: "main",
    tableName: "orders",
    whereClause: "",
    orderByClause: "",
    page: 1,
    pageSize: 50,
    viewMode: "data",
    result: makeResult(columns, [
      [1, "alice", "hello"],
      [2, "bob", "world"],
      [3, null, "=SUM(A1)"],
    ]),
    structure: null,
    loading: false,
    loadingStructure: false,
    lastSql: "",
    ...overrides,
  };
}

function renderGrid(
  opts: {
    rows?: unknown[][];
    columns?: string[];
    tabColFilters?: Record<string, string[]>;
    activeColFilterEntries?: [string, string[]][];
    selectedKeySet?: Set<string>;
    indexedRows?: { row: unknown[]; rIdx: number }[];
    onBulkPasteRows?: (rows: string[][], startColIndex: number) => void;
    connOverride?: ConnectionSummary;
    page?: number;
    pageSize?: number;
    activeCellInTab?: ActiveInlineCell | null;
  } = {},
) {
  const columns = opts.columns ?? ["id", "name", "note"];
  const rows = opts.rows ?? [
    [1, "alice", "hello"],
    [2, "bob", "world"],
    [3, null, "=SUM(A1)"],
  ];
  const tab = makeTab({
    result: makeResult(columns, rows),
    page: opts.page ?? 1,
    pageSize: opts.pageSize ?? 50,
  });
  const view = render(
    <TableDataGrid
      dbPrefs={DEFAULT_DB_PREFS}
      setActiveInlineCell={vi.fn()}
      setActiveColFilter={vi.fn()}
      setTableContextMenu={vi.fn()}
      handleOpenInsertRow={vi.fn().mockResolvedValue(undefined)}
      handleSelectTableRow={vi.fn()}
      commitActiveInlineCell={vi.fn()}
      handleStartInlineEdit={vi.fn()}
      handleStartInsertCellEdit={vi.fn()}
      handleSortByColumn={vi.fn()}
      conn={opts.connOverride ?? conn}
      tab={tab}
      colMetaMap={new Map()}
      hasFilter={false}
      gridColumns={columns}
      activeCellInTab={opts.activeCellInTab ?? null}
      effectiveInserts={[]}
      effectivePending={{}}
      selectedKeySet={opts.selectedKeySet ?? new Set()}
      tabColFilters={opts.tabColFilters ?? {}}
      activeColFilterEntries={opts.activeColFilterEntries ?? []}
      indexedRows={opts.indexedRows ?? rows.map((row, rIdx) => ({ row, rIdx }))}
      onBulkPasteRows={opts.onBulkPasteRows}
    />,
  );
  const scrollEl = view.container.querySelector(
    '[data-virtual-scroll="table-grid"]',
  ) as HTMLElement;
  const headerNames = () =>
    Array.from(view.container.querySelectorAll("thead th[data-col-name]")).map((th) =>
      th.getAttribute("data-col-name"),
    );
  const dataRows = () => view.container.querySelectorAll("tbody tr[data-row-index]");
  return { view, tab, scrollEl, headerNames, dataRows };
}

beforeEach(() => {
  localStorage.clear();
  setGridDensity("standard");
});

afterEach(() => {
  // 先卸载组件再重置全局行密度，避免通知仍挂载的订阅者触发 act 警告
  cleanup();
  vi.restoreAllMocks();
  setGridDensity("standard");
  localStorage.clear();
});

describe("P1-3 列筛选开启后虚拟滚动定位（修复原始 rIdx 错位）", () => {
  it("selectedKey 使用原始 rIdx 时自动滚动按过滤后布局位置定位并渲染该行", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [i, `note-${i}`]);
    const indexedRows = rows
      .map((row, rIdx) => ({ row, rIdx }))
      .filter(({ rIdx }) => rIdx % 10 === 2);
    const { view, scrollEl } = renderGrid({
      columns: ["id", "note"],
      rows,
      indexedRows,
      selectedKeySet: new Set(["row:1002"]),
      pageSize: 2000,
    });

    // 1002 在过滤结果（200 行）中的布局位置是 100（而不是原始下标 1002）
    expect(scrollEl.scrollTop).toBe(48 + 100 * 34 - 48 - 34 * 2);
    const row = view.container.querySelector(
      'tbody tr[data-row-index="1002"]',
    ) as HTMLTableRowElement | null;
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("note-1002");
    // 行号仍保留原始页内序号（1003），不因过滤而错位
    expect(row?.cells[0].textContent).toContain("1003");
    expect(view.container.querySelector('tbody tr[data-row-index="2"]')).toBeNull();
  });
});

describe("P1-3 悬停预览全文", () => {
  it("长文本/换行单元格悬停或聚焦显示全文浮层，短文本不显示，移出即隐藏", () => {
    const longText = "这是一段超过二十四个字符的长文本单元格内容，用于验证悬停预览浮层完整展示。";
    const { view } = renderGrid({
      columns: ["id", "note"],
      rows: [
        [1, "short"],
        [2, longText],
        [3, "line1\nline2"],
      ],
    });

    expect(screen.queryByRole("tooltip")).toBeNull();

    const shortCell = screen.getByText("short").closest("td") as HTMLElement;
    fireEvent.mouseEnter(shortCell);
    expect(screen.queryByRole("tooltip")).toBeNull();

    const longCell = screen.getByText(longText).closest("td") as HTMLElement;
    fireEvent.mouseEnter(longCell);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveAttribute("data-cell-preview", "true");
    expect(tooltip.textContent).toBe(longText);
    fireEvent.mouseLeave(longCell);
    expect(screen.queryByRole("tooltip")).toBeNull();

    // 键盘聚焦同样可触发预览（含换行文本按原样匹配）
    const multilineCell = Array.from(
      view.container.querySelectorAll("tbody td"),
    ).find((td) => td.textContent === "line1\nline2") as HTMLElement;
    expect(multilineCell).toBeTruthy();
    expect(multilineCell.tabIndex).toBe(0);
    fireEvent.focus(multilineCell);
    expect(screen.getByRole("tooltip").textContent).toBe("line1\nline2");
    fireEvent.blur(multilineCell);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(view.container.querySelector('[data-cell-preview="true"]')).toBeNull();
  });
});

describe("P1-3 列宽拖拽 / 列序调整 / 列冻结 / 字段统计", () => {
  it("拖拽列宽手柄按位移调整列宽并同步表头与单元格样式", () => {
    const { view } = renderGrid();
    const handle = screen.getByRole("separator", { name: "调整列宽 name" });
    fireEvent.mouseDown(handle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 180 });
    fireEvent.mouseUp(window);

    const nameTh = view.container.querySelector('th[data-col-name="name"]') as HTMLElement;
    expect(nameTh.style.width).toBe("220px");
    const firstRow = view.container.querySelector(
      'tbody tr[data-row-index="0"]',
    ) as HTMLTableRowElement;
    expect((firstRow.cells[2] as HTMLElement).style.width).toBe("220px");
    // 列宽被 clamp 到合法区间
    const idHandle = screen.getByRole("separator", { name: "调整列宽 id" });
    fireEvent.mouseDown(idHandle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: -500 });
    fireEvent.mouseUp(window);
    const idTh = view.container.querySelector('th[data-col-name="id"]') as HTMLElement;
    expect(idTh.style.width).toBe("60px");
  });

  it("列菜单调整列序/冻结/重置列宽，字段统计展示当前页数据并持久化布局", () => {
    const { view, headerNames } = renderGrid({
      rows: [
        [1, "alice", "x"],
        [2, null, "y"],
        [3, "alice", "z"],
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "列设置 name" }));
    const menu = screen.getByRole("menu", { name: "列菜单 name" });
    expect(within(menu).getByText("字段统计（当前页）")).toBeInTheDocument();
    expect(within(menu).getByText("非空 2 / 3")).toBeInTheDocument();
    expect(within(menu).getByText("空值 1（空值率 33.3%）")).toBeInTheDocument();
    expect(within(menu).getByText("唯一数 1")).toBeInTheDocument();
    expect(within(menu).getByText("最小 alice")).toBeInTheDocument();
    expect(within(menu).getByText("最大 alice")).toBeInTheDocument();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "右移" }));
    expect(headerNames()).toEqual(["id", "note", "name"]);
    const firstRow = view.container.querySelector(
      'tbody tr[data-row-index="0"]',
    ) as HTMLTableRowElement;
    // 重排后列顺序为 id / note / name：cells[0] 为行号，cells[2] 为 note，cells[3] 为 name
    expect(firstRow.cells[2].textContent).toBe("x");
    expect(firstRow.cells[3].textContent).toContain("alice");

    fireEvent.click(screen.getByRole("button", { name: "列设置 id" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /冻结此列/ }));
    const idTh = view.container.querySelector('th[data-col-name="id"]') as HTMLElement;
    expect(idTh).toHaveAttribute("data-frozen", "true");
    expect(idTh.className).toContain("sticky");
    expect(idTh.style.left).toBe("44px");
    const frozenCell = view.container.querySelector(
      'tbody tr[data-row-index="0"] td[data-frozen="true"]',
    ) as HTMLElement;
    expect(frozenCell.style.left).toBe("44px");

    fireEvent.click(screen.getByRole("button", { name: "列设置 id" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /取消冻结列/ }));
    expect(
      (view.container.querySelector('th[data-col-name="id"]') as HTMLElement).getAttribute(
        "data-frozen",
      ),
    ).toBeNull();

    const saved = JSON.parse(
      localStorage.getItem("oxihelm.gridColumnLayout.v1::conn-1::main::orders") ?? "null",
    );
    expect(saved.order).toEqual(["id", "note", "name"]);
  });

  it("拖拽表头到目标列实现插入式重排", () => {
    const { headerNames } = renderGrid();
    const dragHandle = screen.getByLabelText("拖拽调整列顺序 note");
    const targetTh = screen.getByText("id", { selector: "th span.truncate" }).closest("th") as HTMLElement;
    fireEvent.dragStart(dragHandle);
    fireEvent.dragOver(targetTh);
    fireEvent.drop(targetTh);
    expect(headerNames()).toEqual(["note", "id", "name"]);
  });
});

describe("P1-3 TSV 批量粘贴新增", () => {
  it("多行/多列粘贴按活动列起始触发 onBulkPasteRows 并阻止默认行为", () => {
    const onBulkPasteRows = vi.fn();
    const { scrollEl } = renderGrid({ onBulkPasteRows });
    const evt = createEvent.paste(scrollEl, {
      clipboardData: { getData: () => "a\tb\n1\t2\r\n" },
    });
    fireEvent(scrollEl, evt);
    expect(onBulkPasteRows).toHaveBeenCalledWith(
      [
        ["a", "b"],
        ["1", "2"],
      ],
      0,
    );
    expect(evt.defaultPrevented).toBe(true);
  });

  it("以活动单元格所在原始列作为粘贴起始列", () => {
    const onBulkPasteRows = vi.fn();
    const { scrollEl } = renderGrid({
      onBulkPasteRows,
      activeCellInTab: {
        kind: "existing",
        tabId: "tab-1",
        rowIndex: 0,
        colIndex: 1,
        colName: "name",
        value: "alice",
        isNull: false,
        originalDraft: { value: "alice", isNull: false },
      },
    });
    const evt = createEvent.paste(scrollEl, {
      clipboardData: { getData: () => "x\ty" },
    });
    fireEvent(scrollEl, evt);
    expect(onBulkPasteRows).toHaveBeenCalledWith([["x", "y"]], 1);
    expect(evt.defaultPrevented).toBe(true);
  });

  it("单个单元格粘贴 / 缺少回调 / 只读连接均不拦截默认粘贴", () => {
    const onBulkPasteRows = vi.fn();
    const { scrollEl, view } = renderGrid({ onBulkPasteRows });
    const single = createEvent.paste(scrollEl, {
      clipboardData: { getData: () => "plain text" },
    });
    fireEvent(scrollEl, single);
    expect(onBulkPasteRows).not.toHaveBeenCalled();
    expect(single.defaultPrevented).toBe(false);
    view.unmount();

    const withoutCallback = renderGrid();
    const noCallback = createEvent.paste(withoutCallback.scrollEl, {
      clipboardData: { getData: () => "a\tb\n1\t2" },
    });
    fireEvent(withoutCallback.scrollEl, noCallback);
    expect(noCallback.defaultPrevented).toBe(false);
    withoutCallback.view.unmount();

    const readOnlyView = renderGrid({
      onBulkPasteRows,
      connOverride: { ...conn, readOnly: true },
    });
    const readOnlyEvt = createEvent.paste(readOnlyView.scrollEl, {
      clipboardData: { getData: () => "a\tb\n1\t2" },
    });
    fireEvent(readOnlyView.scrollEl, readOnlyEvt);
    expect(onBulkPasteRows).not.toHaveBeenCalled();
    expect(readOnlyEvt.defaultPrevented).toBe(false);
  });
});

describe("P1-3 行密度与自适应视口", () => {
  it("切换行密度改变渲染行高与虚拟滚动步长", () => {
    setGridDensity("compact");
    const compact = renderGrid();
    const compactRow = compact.view.container.querySelector(
      'tbody tr[data-row-index="0"]',
    ) as HTMLTableRowElement;
    expect(compactRow.style.height).toBe("26px");
    compact.view.unmount();

    setGridDensity("comfortable");
    const comfortable = renderGrid();
    const comfortableRow = comfortable.view.container.querySelector(
      'tbody tr[data-row-index="0"]',
    ) as HTMLTableRowElement;
    expect(comfortableRow.style.height).toBe("44px");
    comfortable.view.unmount();

    setGridDensity("standard");
    const standard = renderGrid();
    const standardRow = standard.view.container.querySelector(
      'tbody tr[data-row-index="0"]',
    ) as HTMLTableRowElement;
    expect(standardRow.style.height).toBe("34px");
    // 容器不再写死 460px 高度，改为自适应父容器的 flex 布局
    expect(standard.scrollEl.style.height).toBe("");
    expect(standard.scrollEl.className).toContain("flex-1");
  });

  it("分页栏行密度选择器联动全局偏好", async () => {
    renderPaginationHarness(makeTab({ result: makeResult(["id"], [[1], [2]]) }));
    const select = screen.getByLabelText("行密度") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: "comfortable" } });
    });
    expect(getGridDensity()).toBe("comfortable");
    expect(select.value).toBe("comfortable");
  });
});

function PaginationHarness({
  initialTab,
  resolveRows,
  onQuery,
  allowWhereChange = false,
}: {
  initialTab: TableViewerTab;
  resolveRows: (snapshot: TableViewerTab) => Promise<unknown[][]>;
  onQuery?: (snapshot: TableViewerTab) => void;
  allowWhereChange?: boolean;
}) {
  const [tab, setTab] = useState(initialTab);
  const [jump, setJump] = useState<Record<string, string>>({});
  const updateTableTab = (
    _c: ConnectionSummary,
    tabId: string,
    updater: (t: TableViewerTab) => TableViewerTab,
  ) => {
    setTab((prev) => (prev.id === tabId ? updater(prev) : prev));
  };
  const runTableQuery = async (_c: ConnectionSummary, snapshot: TableViewerTab) => {
    onQuery?.(snapshot);
    setTab((prev) => (prev.id === snapshot.id ? { ...prev, loading: true } : prev));
    const rows = await resolveRows(snapshot);
    setTab((prev) =>
      prev.id === snapshot.id
        ? {
            ...prev,
            loading: false,
            result: makeResult(["id"], rows),
          }
        : prev,
    );
  };
  const rowStart =
    tab.result && tab.result.rows.length > 0 ? (tab.page - 1) * tab.pageSize + 1 : 0;
  const rowEnd = tab.result ? (tab.page - 1) * tab.pageSize + tab.result.rows.length : 0;
  const hasMore = Boolean(tab.result && tab.result.rows.length >= tab.pageSize);
  return (
    <>
      {allowWhereChange && (
        <button
          type="button"
          onClick={() =>
            updateTableTab(conn, tab.id, (t) => ({ ...t, whereClause: "id > 9" }))
          }
        >
          模拟修改 WHERE
        </button>
      )}
      <TablePaginationBar
        setJumpPageInput={setJump}
        updateTableTab={updateTableTab}
        runTableQuery={runTableQuery}
        handleCopyText={vi.fn().mockResolvedValue(undefined)}
        conn={conn}
        tab={tab}
        rowStart={rowStart}
        rowEnd={rowEnd}
        hasMore={hasMore}
        jumpVal={jump[tab.id] ?? String(tab.page)}
      />
    </>
  );
}

function renderPaginationHarness(
  tab: TableViewerTab,
  resolveRows: (snapshot: TableViewerTab) => Promise<unknown[][]> = async () => [],
  onQuery?: (snapshot: TableViewerTab) => void,
  allowWhereChange = false,
) {
  return render(
    <PaginationHarness
      initialTab={tab}
      resolveRows={resolveRows}
      onQuery={onQuery}
      allowWhereChange={allowWhereChange}
    />,
  );
}

describe("P1-3 分页栏文案 / COUNT(*) / 空白末页回退 / 每页条数", () => {
  it("文案显示当前页行数与区间，不再误写「共 N 行」；每页条数选项含 2000", () => {
    renderPaginationHarness(makeTab({ pageSize: 2, result: makeResult(["id"], [[1], [2]]) }));
    expect(screen.getByText(/当前页 2 行 · 第 1-2 行/)).toBeInTheDocument();
    expect(screen.queryByText(/共 2 行/)).toBeNull();
    const pageSize = screen.getByLabelText("每页条数") as HTMLSelectElement;
    const options = Array.from(pageSize.options).map((o) => o.textContent);
    expect(options).toContain("2000 / 页");
    expect(options).toContain("1000 / 页");
    expect(options).not.toContain("300 / 页");
  });

  it("按需 COUNT(*) 统计总数并展示，显式再次点击可刷新结果", async () => {
    const spy = vi.spyOn(oxiBridge, "dbExecuteQuery").mockResolvedValue({
      columns: ["row_count"],
      rows: [[42]],
      affectedRows: 0,
      elapsedMs: 2,
      truncated: false,
      message: "ok",
    });
    const tab = makeTab({
      whereClause: "id > 1",
      pageSize: 2,
      result: makeResult(["id"], [[1], [2]]),
    });
    renderPaginationHarness(tab);
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    expect(await screen.findByText("共 42 行")).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        database: "main",
        confirmed: false,
        sql: 'SELECT COUNT(*) AS row_count FROM "orders" WHERE id > 1;',
      }),
    );
    // 再次显式点击会重新请求并刷新总数（不是自动轮询）
    await waitFor(() => expect(screen.getByRole("button", { name: /统计总数/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    await waitFor(() => expect(screen.getByText("共 42 行")).toBeInTheDocument());
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("WHERE 变更后清除旧的 COUNT(*) 总数缓存", async () => {
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockResolvedValue({
      columns: ["row_count"],
      rows: [[42]],
      affectedRows: 0,
      elapsedMs: 2,
      truncated: false,
      message: "ok",
    });
    renderPaginationHarness(makeTab(), undefined, undefined, true);
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    expect(await screen.findByText("共 42 行")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "模拟修改 WHERE" }));
    await waitFor(() => expect(screen.queryByText("共 42 行")).toBeNull());
  });

  it("COUNT(*) 失败与非法 WHERE 条件均以可见 alert 展示，不静默吞错", async () => {
    const spy = vi
      .spyOn(oxiBridge, "dbExecuteQuery")
      .mockRejectedValue(new Error("连接已断开"));
    const first = renderPaginationHarness(makeTab());
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("统计总数失败：连接已断开");
    first.unmount();

    spy.mockClear();
    renderPaginationHarness(makeTab({ whereClause: "id > 1; DROP TABLE orders" }));
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    const sqlAlert = await screen.findByRole("alert");
    expect(sqlAlert.textContent).toContain("统计总数失败：WHERE 条件不允许包含分号");
    expect(spy).not.toHaveBeenCalled();
  });

  it("末页恰好整除时点击下一页返回 0 行则自动回退上一页并提示，不死循环", async () => {
    const queries: number[] = [];
    const resolveRows = vi.fn(async (snapshot: TableViewerTab) => {
      queries.push(snapshot.page);
      return snapshot.page === 1 ? [[1], [2]] : [];
    });
    renderPaginationHarness(
      makeTab({ pageSize: 2, result: makeResult(["id"], [[1], [2]]) }),
      resolveRows,
    );
    const nextBtn = screen.getByLabelText("下一页");
    expect(nextBtn).toBeEnabled();
    fireEvent.click(nextBtn);

    expect(
      await screen.findByText("第 2 页无数据，已自动返回第 1 页"),
    ).toBeInTheDocument();
    expect(queries).toEqual([2, 1]);
    expect(screen.getByText(/当前页 2 行 · 第 1-2 行/)).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
  });

  it("下一页有数据时正常前进并清除提示", async () => {
    const resolveRows = vi.fn(async (snapshot: TableViewerTab) =>
      snapshot.page === 1 ? [[1], [2]] : [[3], [4]],
    );
    const onQuery = vi.fn();
    renderPaginationHarness(
      makeTab({ pageSize: 2, result: makeResult(["id"], [[1], [2]]) }),
      resolveRows,
      onQuery,
    );
    fireEvent.click(screen.getByLabelText("下一页"));
    await waitFor(() =>
      expect(screen.getByText(/当前页 2 行 · 第 3-4 行/)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(onQuery).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
  });
});

describe("P1-3 克隆为新行（可选回调）", () => {
  it("右键菜单「克隆为新行」把命中/选中行整行传给 onCloneRows，缺省时隐藏", () => {
    const tab = makeTab({
      result: makeResult(["id", "name"], [
        [1, "alice"],
        [2, "bob"],
      ]),
    });
    const menuState: TableContextMenuState = {
      x: 10,
      y: 10,
      conn,
      tab,
      target: {
        kind: "existing",
        rowIndex: 1,
        colIndex: 0,
        colName: "id",
        cellText: "2",
        cellRaw: 2,
        row: [2, "bob"],
        hasPending: false,
      },
    };
    const onCloneRows = vi.fn();
    const baseProps = {
      selectedRowKeysByTab: { "tab-1": ["row:1"] },
      tableContextMenu: menuState,
      setTableContextMenu: vi.fn(),
      handleOpenEditRow: vi.fn().mockResolvedValue(undefined),
      handleDeleteRowSelection: vi.fn().mockResolvedValue(undefined),
      handleStartInlineEdit: vi.fn(),
      handleRemovePendingInsertRow: vi.fn(),
      handleDiscardPendingEdits: vi.fn(),
      handleCopyText: vi.fn().mockResolvedValue(undefined),
      handleOpenCellInspector: vi.fn(),
    };
    const view = render(<TableContextMenu {...baseProps} onCloneRows={onCloneRows} />);
    fireEvent.click(screen.getByRole("menuitem", { name: /克隆为新行/ }));
    expect(onCloneRows).toHaveBeenCalledWith([[2, "bob"]], 0);
    view.unmount();

    render(<TableContextMenu {...baseProps} />);
    expect(screen.queryByRole("menuitem", { name: /克隆为新行/ })).toBeNull();
  });

  it("工具栏「克隆为新行」按选中行下标升序回调，只读连接禁用，缺省隐藏", () => {
    const tab = makeTab({
      result: makeResult(["id", "name"], [
        [1, "alice"],
        [2, "bob"],
        [3, "carol"],
      ]),
    });
    const onCloneRows = vi.fn();
    const imeGateRef = {
      current: {
        onCompositionStart: () => {},
        onCompositionEnd: () => {},
        isComposingOrRecent: () => false,
      } as ImeGate,
    };
    const baseProps = {
      conn,
      tab,
      readOnly: false,
      selectedCount: 2,
      selectedKeys: ["row:2", "new:tmp", "row:0"],
      imeGateRef,
      visualFilterOpen: false,
      activeVisualRuleCount: 0,
      updateTableTab: vi.fn(),
      runTableQuery: vi.fn().mockResolvedValue(undefined),
      handleOpenInsertRow: vi.fn().mockResolvedValue(undefined),
      handleDeleteRowSelection: vi.fn().mockResolvedValue(undefined),
      handleNewQueryTab: vi.fn(),
      onToggleVisualFilter: vi.fn(),
      onResetFilter: vi.fn(),
      setSqlIoModal: vi.fn(),
    };
    const view = render(<GridToolbar {...baseProps} onCloneRows={onCloneRows} />);
    fireEvent.click(screen.getByRole("button", { name: /克隆为新行/ }));
    expect(onCloneRows).toHaveBeenCalledWith(
      [
        [1, "alice"],
        [3, "carol"],
      ],
      0,
    );
    view.unmount();

    const readOnlyView = render(
      <GridToolbar {...baseProps} readOnly onCloneRows={onCloneRows} />,
    );
    expect(screen.getByRole("button", { name: /克隆为新行/ })).toBeDisabled();
    readOnlyView.unmount();

    render(<GridToolbar {...baseProps} />);
    expect(screen.queryByRole("button", { name: /克隆为新行/ })).toBeNull();
  });

  it("工具栏导出 Excel 遇到非法 WHERE 条件时可见报错且不发起文件选择", () => {
    const pickSpy = vi.spyOn(oxiBridge, "pickSaveFile");
    const tab = makeTab({ whereClause: "id > 1; DROP TABLE orders" });
    const imeGateRef = {
      current: {
        onCompositionStart: () => {},
        onCompositionEnd: () => {},
        isComposingOrRecent: () => false,
      } as ImeGate,
    };
    render(
      <GridToolbar
        conn={conn}
        tab={tab}
        readOnly={false}
        selectedCount={0}
        selectedKeys={[]}
        imeGateRef={imeGateRef}
        visualFilterOpen={false}
        activeVisualRuleCount={0}
        updateTableTab={vi.fn()}
        runTableQuery={vi.fn().mockResolvedValue(undefined)}
        handleOpenInsertRow={vi.fn().mockResolvedValue(undefined)}
        handleDeleteRowSelection={vi.fn().mockResolvedValue(undefined)}
        handleNewQueryTab={vi.fn()}
        onToggleVisualFilter={vi.fn()}
        onResetFilter={vi.fn()}
        setSqlIoModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Excel" }));
    expect(screen.getByRole("alert").textContent).toContain("不允许包含分号");
    expect(pickSpy).not.toHaveBeenCalled();
  });

  it("工具栏 CSV/TSV/Markdown 下载带公式防护，Excel 走独立通道导出全量 SQL 并显示结果", async () => {
    const createObjectURL = vi.fn((_blob: Blob): string => "blob:test");
    const revokeObjectURL = vi.fn((_url: string) => {});
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const pickSpy = vi
      .spyOn(oxiBridge, "pickSaveFile")
      .mockResolvedValue("C:/tmp/orders.xlsx");
    const excelSpy = vi.spyOn(oxiBridge, "dbExportExcel").mockResolvedValue({
      filePath: "C:/tmp/orders.xlsx",
      rowCount: 3,
      truncated: false,
      elapsedMs: 5,
      message: "已导出 3 行到 Excel",
    });
    const imeGateRef = {
      current: {
        onCompositionStart: () => {},
        onCompositionEnd: () => {},
        isComposingOrRecent: () => false,
      } as ImeGate,
    };
    try {
      render(
        <GridToolbar
          conn={conn}
          tab={makeTab()}
          readOnly={false}
          selectedCount={0}
          selectedKeys={[]}
          imeGateRef={imeGateRef}
          visualFilterOpen={false}
          activeVisualRuleCount={0}
          updateTableTab={vi.fn()}
          runTableQuery={vi.fn().mockResolvedValue(undefined)}
          handleOpenInsertRow={vi.fn().mockResolvedValue(undefined)}
          handleDeleteRowSelection={vi.fn().mockResolvedValue(undefined)}
          handleNewQueryTab={vi.fn()}
          onToggleVisualFilter={vi.fn()}
          onResetFilter={vi.fn()}
          setSqlIoModal={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "CSV" }));
      fireEvent.click(screen.getByRole("button", { name: "TSV" }));
      fireEvent.click(screen.getByRole("button", { name: "Markdown" }));
      expect(createObjectURL).toHaveBeenCalledTimes(3);
      expect(revokeObjectURL).toHaveBeenCalledTimes(3);
      const auditBlobText = (blob: Blob) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsText(blob);
        });
      const blobs = createObjectURL.mock.calls.map((call) => call[0]);
      expect(await auditBlobText(blobs[0])).toContain("'=SUM(A1)");
      expect(await auditBlobText(blobs[1])).toContain("'=SUM(A1)");
      expect(await auditBlobText(blobs[2])).toContain("| id | name | note |");
      expect(await auditBlobText(blobs[2])).toContain("alice");

      fireEvent.click(screen.getByRole("button", { name: "Excel" }));
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toContain("已导出 3 行"),
      );
      expect(pickSpy).toHaveBeenCalledTimes(1);
      expect(excelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "conn-1",
          database: "main",
          sql: 'SELECT * FROM "orders";',
          filePath: "C:/tmp/orders.xlsx",
          maxRows: null,
        }),
      );
    } finally {
      // 还原 jsdom 原本缺失的 URL 静态方法，避免影响同文件其它用例
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });
});

describe("冻结列不透明底色与浅色主题兼容", () => {
  it("冻结列与行号列在选中态和待提交修改态均保留 bg-panel 不透明基底且不含 bg-amber-950/40", () => {
    const columns = ["id", "name", "note"];
    const rows = [
      [1, "alice", "hello"],
      [2, "bob", "world"],
    ];
    const tab = makeTab({ result: makeResult(columns, rows) });
    const view = render(
      <TableDataGrid
        dbPrefs={DEFAULT_DB_PREFS}
        setActiveInlineCell={vi.fn()}
        setActiveColFilter={vi.fn()}
        setTableContextMenu={vi.fn()}
        handleOpenInsertRow={vi.fn().mockResolvedValue(undefined)}
        handleSelectTableRow={vi.fn()}
        commitActiveInlineCell={vi.fn()}
        handleStartInlineEdit={vi.fn()}
        handleStartInsertCellEdit={vi.fn()}
        handleSortByColumn={vi.fn()}
        conn={conn}
        tab={tab}
        colMetaMap={new Map()}
        hasFilter={false}
        gridColumns={columns}
        activeCellInTab={null}
        effectiveInserts={[]}
        effectivePending={{ 1: { name: { value: "bob2", isNull: false } } }}
        selectedKeySet={new Set(["row:0"])}
        tabColFilters={{}}
        activeColFilterEntries={[]}
        indexedRows={rows.map((row, rIdx) => ({ row, rIdx }))}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "列设置 id" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /冻结此列/ }));

    const row0 = view.container.querySelector('tbody tr[data-row-index="0"]') as HTMLTableRowElement;
    const row1 = view.container.querySelector('tbody tr[data-row-index="1"]') as HTMLTableRowElement;
    const frozen0 = row0.querySelector('td[data-frozen="true"]') as HTMLElement;
    const frozen1 = row1.querySelector('td[data-frozen="true"]') as HTMLElement;

    expect(row0.cells[0].className).toContain("bg-panel");
    expect(frozen0.className).toContain("bg-panel");
    expect(frozen0.className).toContain("--oxi-accent-soft");
    expect(frozen1.className).toContain("bg-panel");
    expect(frozen1.className).toContain("--oxi-warning-soft");
    expect(frozen1.className).not.toContain("bg-amber-950/40");
  });
});
