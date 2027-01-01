import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbQueryResult } from "../../types/oxihelm";
import { TableDataGrid } from "./TableDataGrid";
import { TablePaginationBar } from "./TablePaginationBar";
import { setGridDensity } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { ActiveInlineCell, ColumnFilterState } from "./types";

class PointerEventPolyfill extends MouseEvent {
  pointerId: number;
  pointerType: string;

  constructor(type: string, params: PointerEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 0;
    this.pointerType = params.pointerType ?? "mouse";
  }
}

beforeAll(() => {
  if (typeof window.PointerEvent === "undefined") {
    Object.defineProperty(window, "PointerEvent", {
      configurable: true,
      writable: true,
      value: PointerEventPolyfill,
    });
  }
});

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

function countResult(value: number): DbQueryResult {
  return makeResult(["row_count"], [[value]]);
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
    pageSize: 2,
    viewMode: "data",
    result: makeResult(columns, [
      [1, "alice", "hello"],
      [2, "bob", "world"],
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
    selectedKeySet?: Set<string>;
    activeCellInTab?: ActiveInlineCell | null;
    pageSize?: number;
  } = {},
) {
  const columns = opts.columns ?? ["id", "name", "note"];
  const rows = opts.rows ?? [
    [1, "alice", "hello"],
    [2, "bob", "world"],
    [3, null, "zebra"],
  ];
  const tab = makeTab({
    result: makeResult(columns, rows),
    pageSize: opts.pageSize ?? 50,
  });
  const spies = {
    setActiveInlineCell: vi.fn(),
    setActiveColFilter: vi.fn(),
    setTableContextMenu: vi.fn(),
    handleOpenInsertRow: vi.fn().mockResolvedValue(undefined),
    handleSelectTableRow: vi.fn(),
    commitActiveInlineCell: vi.fn(),
    handleStartInlineEdit: vi.fn(),
    handleStartInsertCellEdit: vi.fn(),
    handleSortByColumn: vi.fn(),
  };
  const view = render(
    <TableDataGrid
      dbPrefs={DEFAULT_DB_PREFS}
      setActiveInlineCell={spies.setActiveInlineCell}
      setActiveColFilter={spies.setActiveColFilter}
      setTableContextMenu={spies.setTableContextMenu}
      handleOpenInsertRow={spies.handleOpenInsertRow}
      handleSelectTableRow={spies.handleSelectTableRow}
      commitActiveInlineCell={spies.commitActiveInlineCell}
      handleStartInlineEdit={spies.handleStartInlineEdit}
      handleStartInsertCellEdit={spies.handleStartInsertCellEdit}
      handleSortByColumn={spies.handleSortByColumn}
      conn={conn}
      tab={tab}
      colMetaMap={new Map()}
      hasFilter={false}
      gridColumns={columns}
      activeCellInTab={opts.activeCellInTab ?? null}
      effectiveInserts={[]}
      effectivePending={{}}
      selectedKeySet={opts.selectedKeySet ?? new Set()}
      tabColFilters={{}}
      activeColFilterEntries={[]}
      indexedRows={rows.map((row, rIdx) => ({ row, rIdx }))}
    />,
  );
  const scrollEl = view.container.querySelector(
    '[data-virtual-scroll="table-grid"]',
  ) as HTMLElement;
  const th = (name: string) =>
    view.container.querySelector(`thead th[data-col-name="${name}"]`) as HTMLElement;
  const headerNames = () =>
    Array.from(view.container.querySelectorAll("thead th[data-col-name]")).map((el) =>
      el.getAttribute("data-col-name"),
    );
  const dataRow = (rIdx: number) =>
    view.container.querySelector(`tbody tr[data-row-index="${rIdx}"]`) as HTMLTableRowElement;
  return { view, tab, scrollEl, spies, th, headerNames, dataRow };
}

beforeEach(() => {
  localStorage.clear();
  setGridDensity("standard");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setGridDensity("standard");
  localStorage.clear();
});

describe("P1-3 列菜单 fixed 视口定位与关闭", () => {
  it("菜单使用 fixed 定位并在右下角锚点向上翻转、左右夹紧，不被滚动容器裁切", () => {
    renderGrid();
    const button = screen.getByRole("button", { name: "列设置 name" });
    button.getBoundingClientRect = () =>
      ({
        left: 900,
        top: 700,
        bottom: 720,
        right: 920,
        width: 20,
        height: 20,
        x: 900,
        y: 700,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent.click(button);
    const menu = screen.getByRole("menu", { name: "列菜单 name" });
    // position: fixed 由 Tailwind `fixed` 原子类提供，脱离表头/滚动容器的绝对定位流
    expect(menu.className.split(/\s+/)).toContain("fixed");
    expect(menu.className.split(/\s+/)).not.toContain("absolute");
    // 1024 宽视口：900 + 240 溢出 → 夹紧到 1024 - 8 - 240 = 776
    expect(menu.style.left).toBe("776px");
    // 768 高视口：下方 724 + 300 溢出 → 翻转到上方 700 - 4 - 300 = 396
    expect(menu.style.top).toBe("396px");
    expect(menu.getAttribute("data-placement")).toBe("above");
    expect(menu.style.width).toBe("240px");
    expect(within(menu).getByText("字段统计（当前页）")).toBeInTheDocument();
  });

  it("常规锚点贴在按钮下方安全边距内；Esc / 外部点击 / 滚动 / 窗口尺寸变化均关闭", () => {
    const { scrollEl } = renderGrid();
    const open = () => fireEvent.click(screen.getByRole("button", { name: "列设置 name" }));

    open();
    let menu = screen.getByRole("menu", { name: "列菜单 name" });
    expect(menu.style.left).toBe("8px");
    expect(menu.style.top).toBe("8px");
    expect(menu.getAttribute("data-placement")).toBe("below");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    open();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    open();
    fireEvent.scroll(scrollEl);
    expect(screen.queryByRole("menu")).toBeNull();

    open();
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("menu")).toBeNull();

    // 菜单内部点击不应触发外部点击关闭（由菜单项自身决定是否关闭）
    open();
    menu = screen.getByRole("menu", { name: "列菜单 name" });
    fireEvent.mouseDown(menu);
    expect(screen.getByRole("menu", { name: "列菜单 name" })).toBeInTheDocument();
  });
});

describe("P1-3 Pointer Events 列宽拖拽与列序重排", () => {
  it("Pointer 拖拽列宽支持鼠标/触摸，并忽略浏览器随后派发的兼容 mousedown；鼠标回退路径仍可用", () => {
    const { th } = renderGrid();
    const handle = screen.getByRole("separator", { name: "调整列宽 name" });

    fireEvent.pointerDown(handle, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 100,
    });
    // 兼容 mousedown 紧跟 pointerdown：必须被忽略，不能二次起拖
    fireEvent.mouseDown(handle, { clientX: 500 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 160 });
    fireEvent.mouseMove(window, { clientX: 900 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 160 });
    // 140 + (160 - 100) = 200，而不是被鼠标路径改成 140 + 800
    expect(th("name").style.width).toBe("200px");

    // pointer 手势结束后传统 mouse 事件回退路径仍可拖拽
    fireEvent.mouseDown(handle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 120 });
    fireEvent.mouseUp(window);
    expect(th("name").style.width).toBe("220px");

    // 触摸指针路径（无兼容鼠标事件）+ clamp 下限
    fireEvent.pointerDown(handle, {
      pointerId: 7,
      pointerType: "touch",
      button: 0,
      clientX: 300,
    });
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 20 });
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 20 });
    expect(th("name").style.width).toBe("60px");
  });

  it("Pointer 拖拽表头重排可落位到目标列，落点后吞掉一次 click；落在表头外则取消", async () => {
    const { headerNames, th, spies } = renderGrid();
    const handle = screen.getByLabelText("拖拽调整列顺序 note");
    const target = th("id");

    fireEvent.pointerDown(handle, {
      pointerId: 3,
      pointerType: "touch",
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    expect(th("note").getAttribute("data-pointer-dragging")).toBe("true");
    fireEvent.pointerMove(target, { pointerId: 3, clientX: 5, clientY: 10 });
    expect(th("id").className).toContain("ring-accent");
    fireEvent.pointerUp(target, { pointerId: 3, clientX: 5, clientY: 10 });

    expect(headerNames()).toEqual(["note", "id", "name"]);
    expect(th("note").getAttribute("data-pointer-dragging")).toBeNull();
    expect(th("id").className).not.toContain("ring-accent");

    // 重排落点后浏览器可能补发一次 click：应被吞掉，不误触排序
    fireEvent.click(th("note"));
    expect(spies.handleSortByColumn).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    fireEvent.click(th("note"));
    expect(spies.handleSortByColumn).toHaveBeenCalledTimes(1);

    // 在表头之外抬起指针（window pointerup）应取消本次重排
    const nameHandle = screen.getByLabelText("拖拽调整列顺序 name");
    fireEvent.pointerDown(nameHandle, {
      pointerId: 4,
      pointerType: "mouse",
      button: 0,
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerMove(th("id"), { pointerId: 4, clientX: 5, clientY: 20 });
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 1, clientY: 1 });
    expect(headerNames()).toEqual(["note", "id", "name"]);
    expect(th("name").getAttribute("data-pointer-dragging")).toBeNull();
  });
});

describe("P1-3 冻结列前序与 sourceIndex 映射（筛选 + 冻结 + 重排 + 编辑 + 右键）", () => {
  it("冻结列移到最左且 sticky left 连续；重排/冻结后编辑、右键与列筛选仍映射原始 sourceIndex", () => {
    const { tab, th, headerNames, dataRow, spies } = renderGrid({
      selectedKeySet: new Set(["row:0"]),
    });
    fireEvent.click(screen.getByRole("button", { name: "列设置 note" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "左移" }));
    expect(headerNames()).toEqual(["id", "note", "name"]);

    fireEvent.click(screen.getByRole("button", { name: "列设置 note" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /冻结此列/ }));
    expect(headerNames()).toEqual(["note", "id", "name"]);

    fireEvent.click(screen.getByRole("button", { name: "列设置 id" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /冻结此列/ }));
    expect(headerNames()).toEqual(["note", "id", "name"]);
    // note 默认宽 140：left 44；id 紧随其后 left = 44 + 140 = 184
    expect(th("note").style.left).toBe("44px");
    expect(th("id").style.left).toBe("184px");
    expect(th("note").className).toContain("sticky");
    // 冻结表头 z-30 高于吸顶表头容器 z-20，冻结单元格 z-10 高于普通相对定位单元格
    expect(th("note").className).toContain("z-30");
    expect(th("name").className).not.toContain("sticky");
    expect(th("name").style.left).toBe("");
    const thead = th("note").closest("thead") as HTMLElement;
    expect(thead.className).toContain("sticky");
    expect(thead.className).toContain("z-20");

    const row0 = dataRow(0);
    // cells[0]=行号, cells[1]=note, cells[2]=id, cells[3]=name
    expect(row0.cells[1].textContent).toBe("hello");
    expect(row0.cells[2].textContent).toBe("1");
    expect(row0.cells[3].textContent).toBe("alice");
    expect(row0.cells[1].style.left).toBe("44px");
    expect(row0.cells[2].style.left).toBe("184px");
    expect(row0.cells[3].style.left).toBe("");
    expect(row0.cells[1].className).toContain("sticky");
    expect(row0.cells[1].className).toContain("z-10");
    expect(row0.cells[3].className).not.toContain("sticky");
    // 行号列固定 left-0，冻结列从 44px 起连续排布
    expect(row0.cells[0].className).toContain("sticky");
    expect(row0.cells[0].className).toContain("left-0");

    fireEvent.doubleClick(row0.cells[3]);
    expect(spies.handleStartInlineEdit).toHaveBeenCalledWith(
      tab,
      0,
      1,
      "name",
      "alice",
      undefined,
    );

    fireEvent.contextMenu(row0.cells[3]);
    expect(spies.setTableContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          kind: "existing",
          rowIndex: 0,
          colIndex: 1,
          colName: "name",
          cellText: "alice",
          cellRaw: "alice",
          row: [1, "alice", "hello"],
        }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "筛选列 note" }));
    const filterUpdater = spies.setActiveColFilter.mock.calls[0][0] as (
      prev: ColumnFilterState | null,
    ) => ColumnFilterState | null;
    expect(filterUpdater(null)).toMatchObject({
      tabId: "tab-1",
      colName: "note",
      colIndex: 2,
    });

    // 列菜单字段统计仍读取 note（原始第 3 列）当前页值
    fireEvent.click(screen.getByRole("button", { name: "列设置 note" }));
    const menu = screen.getByRole("menu", { name: "列菜单 note" });
    expect(within(menu).getByText("最小 hello")).toBeInTheDocument();
    expect(within(menu).getByText("最大 zebra")).toBeInTheDocument();
  });

  it("重排并冻结后活动编辑单元格仍按 sourceIndex 定位到正确列", () => {
    localStorage.setItem(
      "oxihelm.gridColumnLayout.v1::conn-1::main::orders",
      JSON.stringify({ order: ["note", "id", "name"], widths: {}, frozen: ["note"] }),
    );
    const activeCell: ActiveInlineCell = {
      kind: "existing",
      tabId: "tab-1",
      rowIndex: 0,
      colIndex: 1,
      colName: "name",
      value: "alice-edit",
      isNull: false,
      originalDraft: { value: "alice", isNull: false },
    };
    const { dataRow, headerNames } = renderGrid({ activeCellInTab: activeCell });
    expect(headerNames()).toEqual(["note", "id", "name"]);
    const row0 = dataRow(0);
    expect(row0.cells[1].textContent).toBe("hello");
    expect(row0.cells[2].textContent).toBe("1");
    const input = row0.cells[3].querySelector(
      'input[aria-label="行内编辑 name"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.value).toBe("alice-edit");
  });
});

function RaceHarness({
  initialTab,
  resolveRows,
  allowWhereChange = false,
  allowTableSwitch = false,
  onQuery,
}: {
  initialTab: TableViewerTab;
  resolveRows: (snapshot: TableViewerTab) => Promise<unknown[][]>;
  allowWhereChange?: boolean;
  allowTableSwitch?: boolean;
  onQuery?: (snapshot: TableViewerTab) => void;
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
        ? { ...prev, loading: false, result: makeResult(["id"], rows) }
        : prev,
    );
  };
  const rowStart = tab.result && tab.result.rows.length > 0 ? (tab.page - 1) * tab.pageSize + 1 : 0;
  const rowEnd = tab.result ? (tab.page - 1) * tab.pageSize + tab.result.rows.length : 0;
  const hasMore = Boolean(tab.result && tab.result.rows.length >= tab.pageSize);
  return (
    <>
      {allowWhereChange && (
        <button
          type="button"
          onClick={() => updateTableTab(conn, tab.id, (t) => ({ ...t, whereClause: "id > 9" }))}
        >
          模拟修改 WHERE
        </button>
      )}
      {allowTableSwitch && (
        <button
          type="button"
          onClick={() =>
            updateTableTab(conn, tab.id, (t) => ({ ...t, tableName: "orders_archive" }))
          }
        >
          模拟切换表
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

describe("P1-3 COUNT(*) 乱序响应 / 切表 / 卸载隔离", () => {
  it("WHERE 变更后旧 COUNT 请求晚到不得覆盖新总数，空表返回 0 正常展示", async () => {
    let resolveFirst!: (value: DbQueryResult) => void;
    let resolveSecond!: (value: DbQueryResult) => void;
    const spy = vi
      .spyOn(oxiBridge, "dbExecuteQuery")
      .mockImplementationOnce(
        () =>
          new Promise<DbQueryResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DbQueryResult>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    render(
      <RaceHarness
        initialTab={makeTab({ whereClause: "id > 1" })}
        resolveRows={async () => []}
        allowWhereChange
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    fireEvent.click(screen.getByRole("button", { name: "模拟修改 WHERE" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /统计总数/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        sql: 'SELECT COUNT(*) AS row_count FROM "orders" WHERE id > 9;',
      }),
    );

    await act(async () => {
      resolveSecond(countResult(42));
    });
    expect(await screen.findByText("共 42 行")).toBeInTheDocument();
    await act(async () => {
      resolveFirst(countResult(100));
    });
    expect(screen.getByText("共 42 行")).toBeInTheDocument();
    expect(screen.queryByText("共 100 行")).toBeNull();

    // 空表统计：0 行正常显示为「共 0 行」
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockResolvedValueOnce(countResult(0));
    await waitFor(() => expect(screen.getByRole("button", { name: /统计总数/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    expect(await screen.findByText("共 0 行")).toBeInTheDocument();
  });

  it("切换表后旧表 COUNT 响应不回写，新表重新按新表名统计", async () => {
    let resolveOld!: (value: DbQueryResult) => void;
    const spy = vi
      .spyOn(oxiBridge, "dbExecuteQuery")
      .mockImplementationOnce(
        () =>
          new Promise<DbQueryResult>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(countResult(7));
    render(
      <RaceHarness initialTab={makeTab()} resolveRows={async () => []} allowTableSwitch />,
    );
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    fireEvent.click(screen.getByRole("button", { name: "模拟切换表" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /统计总数/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    expect(await screen.findByText("共 7 行")).toBeInTheDocument();
    expect(spy.mock.calls[1][0]).toEqual(
      expect.objectContaining({ sql: 'SELECT COUNT(*) AS row_count FROM "orders_archive";' }),
    );

    await act(async () => {
      resolveOld(countResult(999));
    });
    expect(screen.getByText("共 7 行")).toBeInTheDocument();
    expect(screen.queryByText("共 999 行")).toBeNull();
  });

  it("组件卸载后晚到的 COUNT 响应不再触发状态更新或告警", async () => {
    let resolvePending!: (value: DbQueryResult) => void;
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation(
      () =>
        new Promise<DbQueryResult>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const view = render(<RaceHarness initialTab={makeTab()} resolveRows={async () => []} />);
    fireEvent.click(screen.getByRole("button", { name: /统计总数/ }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    view.unmount();
    await act(async () => {
      resolvePending(countResult(5));
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("P1-3 翻页竞态与误回退防护", () => {
  it("下一页快速连点只发起一次请求；在途跳页回车被忽略；空页仅回退一次且不死循环", async () => {
    const queries: number[] = [];
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const onQuery = vi.fn();
    render(
      <RaceHarness
        initialTab={makeTab({ pageSize: 2, result: makeResult(["id"], [[1], [2]]) })}
        onQuery={onQuery}
        resolveRows={async (snapshot) => {
          queries.push(snapshot.page);
          if (snapshot.page === 2) {
            await gate;
            return [];
          }
          return [[1], [2]];
        }}
      />,
    );
    const next = screen.getByLabelText("下一页") as HTMLButtonElement;
    fireEvent.click(next);
    fireEvent.click(next);
    expect(onQuery).toHaveBeenCalledTimes(1);
    expect(onQuery).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    expect(next.disabled).toBe(true);

    const jump = screen.getByLabelText("跳转页码") as HTMLInputElement;
    expect(jump.disabled).toBe(true);
    fireEvent.change(jump, { target: { value: "5" } });
    fireEvent.keyDown(jump, { key: "Enter" });
    expect(onQuery).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseGate();
      await gate;
    });
    expect(
      await screen.findByText("第 2 页无数据，已自动返回第 1 页"),
    ).toBeInTheDocument();
    await waitFor(() => expect(queries).toEqual([2, 1]));
    expect(screen.getByText(/当前页 2 行 · 第 1-2 行/)).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // 回退后不再继续发请求（无死循环）
    expect(queries).toEqual([2, 1]);
    expect(onQuery).toHaveBeenCalledTimes(2);
  });

  it("翻页在途切换每页条数会作废旧翻页观察，旧空页响应不触发回退提示", async () => {
    const resolvers = new Map<string, (rows: unknown[][]) => void>();
    const onQuery = vi.fn();
    render(
      <RaceHarness
        initialTab={makeTab({ pageSize: 2, result: makeResult(["id"], [[1], [2]]) })}
        onQuery={onQuery}
        resolveRows={(snapshot) =>
          new Promise((resolve) => {
            resolvers.set(`${snapshot.page}:${snapshot.pageSize}`, resolve);
          })
        }
      />,
    );
    fireEvent.click(screen.getByLabelText("下一页"));
    await waitFor(() => expect(resolvers.has("2:2")).toBe(true));
    fireEvent.change(screen.getByLabelText("每页条数"), { target: { value: "100" } });
    await waitFor(() => expect(resolvers.has("1:100")).toBe(true));

    await act(async () => {
      resolvers.get("2:2")?.([]);
    });
    expect(screen.queryByText(/第 2 页无数据/)).toBeNull();

    await act(async () => {
      resolvers.get("1:100")?.([[1], [2]]);
    });
    await waitFor(() =>
      expect(screen.getByText(/当前页 2 行 · 第 1-2 行/)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/第 2 页无数据/)).toBeNull();
    expect(onQuery.mock.calls.map((call) => call[0].pageSize)).toEqual([2, 100]);
  });
});

describe("P1-3 行密度切换后滚动定位与行高一致", () => {
  it("选中行在切换密度后仍保持可见，scrollTop 按新行高重算", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [i, `note-${i}`]);
    const { scrollEl, view } = renderGrid({
      columns: ["id", "note"],
      rows,
      selectedKeySet: new Set(["row:100"]),
      pageSize: 2000,
    });
    // 标准密度 34px：48 + 100*34 - 48 - 68 = 3332
    expect(scrollEl.scrollTop).toBe(3332);
    const row100 = () =>
      view.container.querySelector('tbody tr[data-row-index="100"]') as HTMLTableRowElement | null;
    expect(row100()?.style.height).toBe("34px");
    expect(row100()).not.toBeNull();

    act(() => {
      setGridDensity("comfortable");
    });
    // 舒适密度 44px：48 + 100*44 - 48 - 88 = 4312
    expect(scrollEl.scrollTop).toBe(4312);
    expect(row100()?.style.height).toBe("44px");
    expect(row100()?.textContent).toContain("note-100");

    act(() => {
      setGridDensity("compact");
    });
    // 紧凑密度 26px：48 + 100*26 - 48 - 52 = 2548
    expect(scrollEl.scrollTop).toBe(2548);
    expect(row100()?.style.height).toBe("26px");
    expect(row100()?.textContent).toContain("note-100");
  });

  it("活动编辑单元格所在行在密度切换后保持挂载且滚动位置一致", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [i, `note-${i}`]);
    const activeCell: ActiveInlineCell = {
      kind: "existing",
      tabId: "tab-1",
      rowIndex: 100,
      colIndex: 1,
      colName: "note",
      value: "note-100",
      isNull: false,
      originalDraft: { value: "note-100", isNull: false },
    };
    const { scrollEl, view } = renderGrid({
      columns: ["id", "note"],
      rows,
      activeCellInTab: activeCell,
      pageSize: 2000,
    });
    expect(scrollEl.scrollTop).toBe(3332);
    expect(
      view.container.querySelector('input[aria-label="行内编辑 note"]'),
    ).not.toBeNull();

    act(() => {
      setGridDensity("comfortable");
    });
    expect(scrollEl.scrollTop).toBe(4312);
    const input = view.container.querySelector(
      'input[aria-label="行内编辑 note"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.value).toBe("note-100");
  });
});
