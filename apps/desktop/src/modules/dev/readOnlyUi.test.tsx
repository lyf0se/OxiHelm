import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { createImeGate } from "../../lib/ime";
import { CellInspectorDrawer } from "./CellInspectorDrawer";
import { RedisPanel } from "./RedisPanel";
import { TableContextMenu } from "./TableContextMenu";
import { TableDataGrid } from "./TableDataGrid";
import { TablePendingBar } from "./TablePendingBar";
import { blockReadOnlyWrite, isReadOnlyConnection, READ_ONLY_TOOLTIP, writeActionTitle } from "./readOnly";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";
import type { TableViewerTab } from "./helpers";

const baseConn: ConnectionSummary = {
  id: "c-1",
  name: "只读库",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "app",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};
const readOnlyConn: ConnectionSummary = { ...baseConn, id: "c-ro", name: "只读库", readOnly: true };

const STRUCTURE: DbTableStructure = {
  database: "app",
  table: "users",
  columns: [
    { name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true },
    { name: "name", dataType: "VARCHAR(64)", nullable: true, isPrimaryKey: false },
  ],
  indexes: [],
  foreignKeys: [],
  ddl: null,
};

const TAB: TableViewerTab = {
  id: "tab-1",
  kind: "table",
  title: "users",
  database: "app",
  tableName: "users",
  whereClause: "",
  orderByClause: "",
  page: 1,
  pageSize: 50,
  viewMode: "data",
  result: { columns: ["id", "name"], rows: [[1, "alice"]], affectedRows: 0, elapsedMs: 1, truncated: false, message: "ok" },
  structure: STRUCTURE,
  loading: false,
  loadingStructure: false,
  lastSql: "SELECT * FROM users",
};

describe("P0-12 只读连接写操作拦截与 Tooltip 说明", () => {
  it("readOnly 工具函数：识别只读连接、拦截写动作并通知、生成 Tooltip", () => {
    expect(isReadOnlyConnection(baseConn)).toBe(false);
    expect(isReadOnlyConnection(readOnlyConn)).toBe(true);
    expect(isReadOnlyConnection(null)).toBe(false);
    const onNotify = vi.fn();
    expect(blockReadOnlyWrite(baseConn, "新增记录", onNotify)).toBe(false);
    expect(onNotify).not.toHaveBeenCalled();
    expect(blockReadOnlyWrite(readOnlyConn, "新增记录", onNotify)).toBe(true);
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("只读模式"));
    expect(writeActionTitle(readOnlyConn, "原提示")).toBe(READ_ONLY_TOOLTIP);
    expect(writeActionTitle(baseConn, "原提示")).toBe("原提示");
  });

  it("TablePendingBar 只读时禁用「提交变更」并展示 Tooltip", () => {
    const props = {
      setShowPendingSqlPreview: vi.fn(),
      handleDiscardPendingEdits: vi.fn(),
      handleCommitPendingEdits: vi.fn(async () => {}),
      handleCopyText: vi.fn(async () => {}),
      conn: readOnlyConn,
      tab: TAB,
      pendingInsertCount: 1,
      pendingRowCount: 0,
      pendingCellCount: 1,
      totalPendingOps: 1,
      isCommittingTab: false,
      previewPlan: null,
      previewSqlStatements: ["UPDATE users SET name='bob' WHERE id=1"],
      previewSqlText: "UPDATE users SET name='bob' WHERE id=1",
      sqlPreviewOpen: false,
    };
    const { rerender } = render(<TablePendingBar {...props} readOnly />);
    const commitBtn = screen.getByRole("button", { name: /提交变更/ });
    expect(commitBtn).toBeDisabled();
    expect(commitBtn).toHaveAttribute("title", READ_ONLY_TOOLTIP);
    rerender(<TablePendingBar {...props} readOnly={false} />);
    expect(screen.getByRole("button", { name: /提交变更/ })).not.toBeDisabled();
  });

  it("CellInspectorDrawer 只读连接下文本区只读且隐藏「暂存修改」", () => {
    const onStageEdit = vi.fn();
    render(
      <CellInspectorDrawer
        cell={{
          tabId: TAB.id,
          rowIndex: 0,
          colIndex: 1,
          colName: "name",
          originalRaw: "alice",
          currentValue: "alice",
          currentIsNull: false,
        }}
        isView={false}
        readOnlyConnection
        onClose={vi.fn()}
        onCopyText={vi.fn(async () => {})}
        onStageEdit={onStageEdit}
      />,
    );
    const textarea = screen.getByLabelText("单元格详情内容");
    expect(textarea).toHaveAttribute("readonly");
    expect(textarea).toHaveAttribute("title", READ_ONLY_TOOLTIP);
    expect(screen.queryByRole("button", { name: /暂存修改/ })).not.toBeInTheDocument();
  });

  it("TableContextMenu 只读连接下禁用编辑/删行，但保留查看详情与复制", () => {
    const handleOpenEditRow = vi.fn(async () => {});
    const handleDeleteRowSelection = vi.fn(async () => {});
    const handleStartInlineEdit = vi.fn();
    render(
      <TableContextMenu
        selectedRowKeysByTab={{}}
        tableContextMenu={{
          x: 10,
          y: 10,
          conn: readOnlyConn,
          tab: TAB,
          target: {
            kind: "existing",
            rowIndex: 0,
            colIndex: 1,
            colName: "name",
            cellText: "alice",
            cellRaw: "alice",
            row: [1, "alice"],
            hasPending: false,
          },
        }}
        setTableContextMenu={vi.fn()}
        handleOpenEditRow={handleOpenEditRow}
        handleDeleteRowSelection={handleDeleteRowSelection}
        handleStartInlineEdit={handleStartInlineEdit}
        handleRemovePendingInsertRow={vi.fn()}
        handleDiscardPendingEdits={vi.fn()}
        handleCopyText={vi.fn(async () => {})}
        handleOpenCellInspector={vi.fn()}
      />,
    );
    const viewItem = screen.getByRole("menuitem", { name: "查看详情" });
    expect(viewItem).not.toBeDisabled();
    for (const name of ["编辑此单元格", "表单编辑整行", "删除此行"]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute("title", READ_ONLY_TOOLTIP);
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "删除此行" }));
    expect(handleDeleteRowSelection).not.toHaveBeenCalled();
    expect(handleStartInlineEdit).not.toHaveBeenCalled();
    expect(handleOpenEditRow).not.toHaveBeenCalled();
  });

  it("RedisPanel 只读连接下禁用新增键 / 编辑 / 删除写按钮并附 Tooltip", () => {
    const imeGateRef = { current: createImeGate() };
    const baseProps = {
      openConns: {},
      redisPattern: "*",
      setRedisPattern: vi.fn(),
      scanningRedis: false,
      redisViewMode: "text" as const,
      setRedisViewMode: vi.fn(),
      redisCmd: "",
      setRedisCmd: vi.fn(),
      runningRedisCmd: false,
      redisDisplayMode: "flat" as const,
      setRedisDisplayMode: vi.fn(),
      expandedRedisFolders: {},
      setExpandedRedisFolders: vi.fn(),
      setRedisEditor: vi.fn(),
      setRedisEditorError: vi.fn(),
      imeGateRef,
      testInfo: null,
      testing: false,
      activeRedisDb: 0,
      redisKeys: [{ key: "user:1", keyType: "string", ttlSecs: -1 }],
      redisScanned: true,
      redisKeyspace: { 0: 1 },
      selectedRedisKey: { key: "user:1", keyType: "string", ttlSecs: -1, value: "alice" },
      redisCmdResult: null,
      handleScanRedisForConn: vi.fn(async () => []),
      handleSwitchRedisDb: vi.fn(async () => {}),
      openConnection: vi.fn(async () => {}),
      handleCopyText: vi.fn(async () => {}),
      handleRunRedisCmd: vi.fn(async () => {}),
      handleSelectRedisKey: vi.fn(async () => {}),
      handleDeleteRedisKey: vi.fn(async () => {}),
    };
    const { rerender } = render(<RedisPanel {...baseProps} connection={readOnlyConn} />);
    for (const name of ["新增键", "编辑", "删除"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", READ_ONLY_TOOLTIP);
    }
    // 只读命令执行入口保持可用（SQL/Redis 只读查询不受影响）
    expect(screen.getByRole("button", { name: "执行" })).not.toBeDisabled();

    rerender(<RedisPanel {...baseProps} connection={baseConn} />);
    for (const name of ["新增键", "编辑", "删除"]) {
      expect(screen.getByRole("button", { name })).not.toBeDisabled();
    }
  });

  it("P2 TableDataGrid 只读连接：空表「新增第一条记录」禁用并附 Tooltip，单元格提示标注只读", () => {
    const emptyResult = {
      columns: ["id", "name"],
      rows: [] as unknown[][],
      affectedRows: 0,
      elapsedMs: 1,
      truncated: false,
      message: "ok",
    };
    const baseProps = {
      dbPrefs: DEFAULT_DB_PREFS,
      setActiveInlineCell: vi.fn(),
      setActiveColFilter: vi.fn(),
      setTableContextMenu: vi.fn(),
      handleOpenInsertRow: vi.fn(async () => {}),
      handleSelectTableRow: vi.fn(),
      commitActiveInlineCell: vi.fn(),
      handleStartInlineEdit: vi.fn(),
      handleStartInsertCellEdit: vi.fn(),
      handleSortByColumn: vi.fn(),
      conn: readOnlyConn,
      colMetaMap: new Map(),
      hasFilter: false,
      gridColumns: ["id", "name"],
      activeCellInTab: null,
      effectiveInserts: [],
      effectivePending: {},
      selectedKeySet: new Set<string>(),
      tabColFilters: {},
      activeColFilterEntries: [],
      indexedRows: [],
    };
    const { rerender } = render(
      <TableDataGrid {...baseProps} tab={{ ...TAB, result: emptyResult }} />,
    );
    const emptyBtn = screen.getByRole("button", { name: /新增第一条记录/ });
    expect(emptyBtn).toBeDisabled();
    expect(emptyBtn).toHaveAttribute("title", READ_ONLY_TOOLTIP);

    // 非空表：只读连接的单元格提示不再宣称「双击直接修改」
    const filledResult = { ...emptyResult, rows: [[1, "alice"]] as unknown[][] };
    rerender(
      <TableDataGrid
        {...baseProps}
        tab={{ ...TAB, result: filledResult }}
        indexedRows={[{ row: [1, "alice"], rIdx: 0 }]}
      />,
    );
    const cell = screen.getByText("alice").closest("td");
    expect(cell).not.toBeNull();
    expect(cell).toHaveAttribute("title", expect.stringContaining("只读连接"));
    expect(cell?.getAttribute("title")).not.toContain("双击直接修改");
  });

  it("ModalBackdrop 双向拖选均不误关，真实点击遮罩才关闭", () => {
    const onClose = vi.fn();
    render(
      <ModalBackdrop onClose={onClose} className="backdrop">
        <div data-testid="inner">可拖选文本</div>
      </ModalBackdrop>,
    );
    const inner = screen.getByTestId("inner");
    const backdrop = inner.parentElement as HTMLElement;

    // 正向拖选：弹窗内按下 → 拖出到遮罩释放（click 目标是遮罩）——不应关闭
    fireEvent.mouseDown(inner);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    // 反向拖选：遮罩按下 → 拖入弹窗内释放，浏览器 click 目标是共同祖先（遮罩）——不应关闭
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(inner);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    // 在遮罩按下且 click 目标为弹窗内部——不关闭
    fireEvent.mouseDown(backdrop);
    fireEvent.click(inner);
    expect(onClose).not.toHaveBeenCalled();

    // 真实点击遮罩（down + up + click 均在遮罩本身）才关闭
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
