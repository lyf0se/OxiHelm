import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import type { ConnectionSummary, DbQueryResult } from "../../types/oxihelm";
import { SqlResultPanel } from "./SqlResultPanel";
import type { SqlResultEntry } from "./SqlResultPanel";
import { TableDataGrid } from "./TableDataGrid";
import type { TableViewerTab } from "./helpers";

const ROW_HEIGHT = 34;
const ROW_COUNT = 2000;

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

function makeRows(count: number): unknown[][] {
  return Array.from({ length: count }, (_, i) => [i, `note-${i}`]);
}

function makeResult(count: number): DbQueryResult {
  return {
    columns: ["id", "note"],
    rows: makeRows(count),
    affectedRows: 0,
    elapsedMs: 3,
    truncated: false,
    message: `返回 ${count} 行`,
  };
}

function makeTab(result: DbQueryResult): TableViewerTab {
  return {
    id: "tab-1",
    kind: "table",
    title: "orders",
    database: "main",
    tableName: "orders",
    whereClause: "",
    orderByClause: "",
    page: 1,
    pageSize: ROW_COUNT,
    viewMode: "data",
    result,
    structure: null,
    loading: false,
    loadingStructure: false,
    lastSql: "",
  };
}

function renderTableGrid(overrides: {
  page?: number;
  selectedKeySet?: Set<string>;
  effectivePending?: Record<number, Record<string, { value: string; isNull: boolean }>>;
  handleSelectTableRow?: ReturnType<typeof vi.fn>;
  handleStartInlineEdit?: ReturnType<typeof vi.fn>;
} = {}) {
  const result = makeResult(ROW_COUNT);
  const tab = makeTab(result);
  if (overrides.page) {
    tab.page = overrides.page;
  }
  const handleSelectTableRow = overrides.handleSelectTableRow ?? vi.fn();
  const handleStartInlineEdit = overrides.handleStartInlineEdit ?? vi.fn();
  const view = render(
    <TableDataGrid
      dbPrefs={DEFAULT_DB_PREFS}
      setActiveInlineCell={vi.fn()}
      setActiveColFilter={vi.fn()}
      setTableContextMenu={vi.fn()}
      handleOpenInsertRow={vi.fn().mockResolvedValue(undefined)}
      handleSelectTableRow={handleSelectTableRow}
      commitActiveInlineCell={vi.fn()}
      handleStartInlineEdit={handleStartInlineEdit}
      handleStartInsertCellEdit={vi.fn()}
      handleSortByColumn={vi.fn()}
      conn={conn}
      tab={tab}
      colMetaMap={new Map()}
      hasFilter={false}
      gridColumns={["id", "note"]}
      activeCellInTab={null}
      effectiveInserts={[]}
      effectivePending={overrides.effectivePending ?? {}}
      selectedKeySet={overrides.selectedKeySet ?? new Set()}
      tabColFilters={{}}
      activeColFilterEntries={[]}
      indexedRows={result.rows.map((row, rIdx) => ({ row, rIdx }))}
    />,
  );
  const scrollEl = view.container.querySelector(
    '[data-virtual-scroll="table-grid"]',
  ) as HTMLElement;
  const dataRows = () => view.container.querySelectorAll("tbody tr[data-row-index]");
  return { tab, view, scrollEl, dataRows, handleSelectTableRow, handleStartInlineEdit };
}

describe("P1 数据网格虚拟滚动", () => {
  it("TableDataGrid 渲染 2000 行结果时仅挂载可视区与缓冲行，滚动到中段展示对应行", () => {
    const { view, scrollEl, dataRows } = renderTableGrid({ page: 3 });

    expect(dataRows().length).toBeGreaterThan(0);
    expect(dataRows().length).toBeLessThan(100);
    expect(screen.getByText("note-0")).toBeInTheDocument();
    expect(view.container.querySelector('[data-virtual-spacer="bottom"]')).toBeInTheDocument();

    // 分页行号基于真实行索引计算，虚拟滚动不改变分页语义
    const firstRow = dataRows()[0] as HTMLTableRowElement;
    expect(firstRow.cells[0].textContent).toContain("4001");

    fireEvent.scroll(scrollEl, { target: { scrollTop: 1000 * ROW_HEIGHT } });

    expect(dataRows().length).toBeLessThan(100);
    expect(screen.getByText("note-1000")).toBeInTheDocument();
    expect(screen.queryByText("note-0")).not.toBeInTheDocument();
    const middleRow = view.container.querySelector(
      'tbody tr[data-row-index="1000"]',
    ) as HTMLTableRowElement;
    expect(middleRow.cells[0].textContent).toContain("5001");
    expect(view.container.querySelector('[data-virtual-spacer="top"]')).toBeInTheDocument();
    expect(view.container.querySelector('[data-virtual-spacer="bottom"]')).toBeInTheDocument();
  });

  it("TableDataGrid 虚拟滚动下选中、待提交修改与双击编辑回调仍使用真实行索引", () => {
    const selectedKeySet = new Set(["row:1000"]);
    const { view, scrollEl, handleSelectTableRow, handleStartInlineEdit } = renderTableGrid({
      selectedKeySet,
      effectivePending: {
        1000: { note: { value: "edited-note", isNull: false } },
      },
    });

    fireEvent.scroll(scrollEl, { target: { scrollTop: 1000 * ROW_HEIGHT } });
    const middleRow = view.container.querySelector(
      'tbody tr[data-row-index="1000"]',
    ) as HTMLTableRowElement;
    expect(middleRow).toBeInTheDocument();
    expect(middleRow.className).toContain("bg-accent-soft/55");
    expect(middleRow.cells[2].textContent).toContain("edited-note");

    fireEvent.click(middleRow.cells[0]);
    expect(handleSelectTableRow).toHaveBeenCalledWith(
      "tab-1",
      "row:1000",
      1000,
      expect.anything(),
    );

    fireEvent.doubleClick(middleRow.cells[2]);
    expect(handleStartInlineEdit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tab-1" }),
      1000,
      1,
      "note",
      "note-1000",
      undefined,
    );
  });

  it("SqlResultPanel 渲染 2000 行结果时仅挂载可视区与缓冲行，滚动到中段展示对应行", () => {
    const entry: SqlResultEntry = {
      id: "r-1",
      sql: "SELECT * FROM orders",
      result: makeResult(ROW_COUNT),
    };
    const view = render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={[entry]}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
      />,
    );
    const scrollEl = view.container.querySelector(
      '[data-virtual-scroll="sql-result"]',
    ) as HTMLElement;
    const dataRows = () => view.container.querySelectorAll("tbody tr[data-row-index]");

    expect(dataRows().length).toBeGreaterThan(0);
    expect(dataRows().length).toBeLessThan(100);
    expect(screen.getByText("note-0")).toBeInTheDocument();

    fireEvent.scroll(scrollEl, { target: { scrollTop: 1000 * ROW_HEIGHT } });

    expect(dataRows().length).toBeLessThan(100);
    expect(screen.getByText("note-1000")).toBeInTheDocument();
    expect(screen.queryByText("note-0")).not.toBeInTheDocument();
    const middleRow = view.container.querySelector(
      'tbody tr[data-row-index="1000"]',
    ) as HTMLTableRowElement;
    expect(middleRow.cells[0].textContent).toBe("1001");
    expect(view.container.querySelector('[data-virtual-spacer="top"]')).toBeInTheDocument();
    expect(view.container.querySelector('[data-virtual-spacer="bottom"]')).toBeInTheDocument();
  });

  it("SqlResultPanel 滚动容器自适应 flex-1，多结果集时对比入口内联在结果切换栏", () => {
    const entries: SqlResultEntry[] = [
      { id: "r-1", sql: "SELECT * FROM orders", result: makeResult(2) },
      { id: "r-2", sql: "SELECT * FROM orders LIMIT 1", result: makeResult(1) },
    ];
    const view = render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={entries}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
      />,
    );
    const scrollEl = view.container.querySelector(
      '[data-virtual-scroll="sql-result"]',
    ) as HTMLElement;
    expect(scrollEl.className).toContain("flex-1");
    expect(scrollEl.style.height).toBe("");

    const tablist = screen.getByRole("tablist", { name: "多结果集切换" });
    const compareBtn = screen.getByRole("button", { name: "对比结果集" });
    expect(tablist).toContainElement(compareBtn);
  });
});
