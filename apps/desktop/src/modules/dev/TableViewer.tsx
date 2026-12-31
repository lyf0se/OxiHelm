import { useState } from "react";
import { Code2, Download, Filter, Plus, RefreshCw, RotateCcw, Table2, Trash2, Upload } from "lucide-react";
import { buildBatchRowInsertStatements, buildBatchRowUpdateStatements } from "../devSqlMutation";
import { buildTableSelectSql, exportResultCsv, exportResultJson, formatCellValue } from "./helpers";
import { CellInspectorDrawer } from "./CellInspectorDrawer";
import { TableVisualFilterBar } from "./TableVisualFilterBar";
import { TablePendingBar } from "./TablePendingBar";
import { TableColumnFilter } from "./TableColumnFilter";
import { TableDataGrid } from "./TableDataGrid";
import { TablePaginationBar } from "./TablePaginationBar";
import { TableStructureView } from "./TableStructureView";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import type { VisualFilterCombinator, VisualFilterRule } from "./gridFormatters";
import type { PendingInsertRowSpec, PendingRowEditsMap } from "../devSqlMutation";
import type { TableViewerTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary, DbColumnMeta, DbObjectNode, DbTableStructure } from "../../types/oxihelm";
import type { ImeGate } from "../../lib/ime";
import type {
  ActiveInlineCell,
  ColumnFilterState,
  InspectedCellState,
  SqlIoModalState,
  TableContextMenuState,
} from "./types";
import type { Dispatch, SetStateAction, RefObject } from "react";

/**
 * 独立表查看器标签页：面包屑、视图切换、筛选与导出工具栏，并编排变更条/筛选/网格/分页/结构视图。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TableViewerProps {
  conn: ConnectionSummary;
  tab: TableViewerTab;
  jumpPageInput: Record<string, string>;
  setJumpPageInput: Dispatch<SetStateAction<Record<string, string>>>;
  dbPrefs: DbPreferences;
  pendingInsertsByTab: Record<string, PendingInsertRowSpec[]>;
  pendingEditsByTab: Record<string, Record<number, PendingRowEditsMap>>;
  activeInlineCell: ActiveInlineCell | null;
  setActiveInlineCell: Dispatch<SetStateAction<ActiveInlineCell | null>>;
  showPendingSqlPreview: Record<string, boolean>;
  setShowPendingSqlPreview: Dispatch<SetStateAction<Record<string, boolean>>>;
  committingTabId: string | null;
  imeGateRef: RefObject<ImeGate>;
  colFiltersByTab: Record<string, Record<string, string[]>>;
  setColFiltersByTab: Dispatch<SetStateAction<Record<string, Record<string, string[]>>>>;
  activeColFilter: ColumnFilterState | null;
  setActiveColFilter: Dispatch<SetStateAction<ColumnFilterState | null>>;
  selectedRowKeysByTab: Record<string, string[]>;
  setTableContextMenu: Dispatch<SetStateAction<TableContextMenuState | null>>;
  setSqlIoModal: Dispatch<SetStateAction<SqlIoModalState | null>>;
  updateTableTab: (
    conn: ConnectionSummary,
    tabId: string,
    updater: (tab: TableViewerTab) => TableViewerTab,
  ) => void;
  runTableQuery: (conn: ConnectionSummary, snapshot: TableViewerTab) => Promise<void>;
  loadTableStructure: (
    conn: ConnectionSummary,
    tabId: string,
    database: string,
    tableName: string,
  ) => Promise<DbTableStructure | null>;
  handleOpenInsertRow: (conn: ConnectionSummary, tab: TableViewerTab) => Promise<void>;
  handleDeleteRowSelection: (
    conn: ConnectionSummary,
    tab: TableViewerTab,
    keys: string[],
  ) => Promise<void>;
  handleSelectTableRow: (
    tabId: string,
    rowKey: string,
    existingRowIndex: number | null,
    e?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => void;
  mergeActiveInlineIntoPending: (
    tabId: string,
    base: Record<number, PendingRowEditsMap>,
    active: ActiveInlineCell | null,
  ) => Record<number, PendingRowEditsMap>;
  mergeActiveInlineIntoInserts: (
    tabId: string,
    base: PendingInsertRowSpec[],
    active: ActiveInlineCell | null,
  ) => PendingInsertRowSpec[];
  commitActiveInlineCell: (cell: ActiveInlineCell | null) => void;
  handleStartInlineEdit: (
    tab: TableViewerTab,
    rowIndex: number,
    colIndex: number,
    colName: string,
    originalCell: unknown,
    meta?: DbColumnMeta,
  ) => void;
  handleStartInsertCellEdit: (
    tab: TableViewerTab,
    insertRow: PendingInsertRowSpec,
    colIndex: number,
    colName: string,
    meta?: DbColumnMeta,
  ) => void;
  handleDiscardPendingEdits: (tabId: string, rowIndex?: number) => void;
  handleCommitPendingEdits: (conn: ConnectionSummary, tab: TableViewerTab) => Promise<void>;
  handleNewQueryTab: (prefillSql?: string) => void;
  handleCopyText: (text: string, label: string) => Promise<void>;
  handleSortByColumn: (tab: TableViewerTab, colName: string) => void;
  inspectedCell: InspectedCellState | null;
  setInspectedCell: Dispatch<SetStateAction<InspectedCellState | null>>;
  handleStageInspectorEdit: (
    tabId: string,
    rowIndex: number,
    colName: string,
    originalRaw: unknown,
    nextValue: string,
    nextIsNull: boolean,
  ) => void;
  onEditTableStructure?: (conn: ConnectionSummary, database: string, tableName: string) => void;
  onOpenDataImport?: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    structure?: DbTableStructure | null,
  ) => void;
  /** 当前表关联的触发器（来自对象树元数据） */
  tableTriggers?: DbObjectNode[];
}

export function TableViewer({
  conn,
  tab,
  jumpPageInput,
  setJumpPageInput,
  dbPrefs,
  pendingInsertsByTab,
  pendingEditsByTab,
  activeInlineCell,
  setActiveInlineCell,
  showPendingSqlPreview,
  setShowPendingSqlPreview,
  committingTabId,
  imeGateRef,
  colFiltersByTab,
  setColFiltersByTab,
  activeColFilter,
  setActiveColFilter,
  selectedRowKeysByTab,
  setTableContextMenu,
  setSqlIoModal,
  updateTableTab,
  runTableQuery,
  loadTableStructure,
  handleOpenInsertRow,
  handleDeleteRowSelection,
  handleSelectTableRow,
  mergeActiveInlineIntoPending,
  mergeActiveInlineIntoInserts,
  commitActiveInlineCell,
  handleStartInlineEdit,
  handleStartInsertCellEdit,
  handleDiscardPendingEdits,
  handleCommitPendingEdits,
  handleNewQueryTab,
  handleCopyText,
  handleSortByColumn,
  inspectedCell,
  setInspectedCell,
  handleStageInspectorEdit,
  onEditTableStructure,
  onOpenDataImport,
  tableTriggers = [],
}: TableViewerProps) {
  const [visualFilterOpenByTab, setVisualFilterOpenByTab] = useState<Record<string, boolean>>({});
  const [visualFilterRulesByTab, setVisualFilterRulesByTab] = useState<Record<string, VisualFilterRule[]>>({});
  const [visualFilterCombByTab, setVisualFilterCombByTab] = useState<Record<string, VisualFilterCombinator>>({});
  const readOnly = isReadOnlyConnection(conn);

  const visualFilterOpen = Boolean(visualFilterOpenByTab[tab.id]);
  const visualFilterRules = visualFilterRulesByTab[tab.id] ?? [];
  const visualFilterCombinator = visualFilterCombByTab[tab.id] ?? "AND";
  const activeVisualRuleCount = visualFilterRules.filter((r) => r.enabled).length;

  const colMetaMap = new Map<string, DbColumnMeta>();
  for (const col of tab.structure?.columns ?? []) {
    colMetaMap.set(col.name, col);
  }
  const colCount = tab.structure?.columns.length || tab.result?.columns.length || 0;
  const rowStart =
    tab.result && tab.result.rows.length > 0 ? (tab.page - 1) * tab.pageSize + 1 : 0;
  const rowEnd = tab.result ? (tab.page - 1) * tab.pageSize + tab.result.rows.length : 0;
  const hasFilter = Boolean(tab.whereClause.trim() || tab.orderByClause.trim());
  const hasMore = Boolean(tab.result && tab.result.rows.length >= tab.pageSize);
  const jumpVal = jumpPageInput[tab.id] ?? String(tab.page);
  const gridColumns =
    tab.result && tab.result.columns.length > 0
      ? tab.result.columns
      : (tab.structure?.columns.map((c) => c.name) ?? []);
  const tabInsertsBase = pendingInsertsByTab[tab.id] ?? [];
  const tabPendingBase = pendingEditsByTab[tab.id] ?? {};
  const activeCellInTab =
    activeInlineCell && activeInlineCell.tabId === tab.id ? activeInlineCell : null;
  const effectiveInserts = mergeActiveInlineIntoInserts(tab.id, tabInsertsBase, activeCellInTab);
  const effectivePending = mergeActiveInlineIntoPending(tab.id, tabPendingBase, activeCellInTab);
  const pendingInsertCount = effectiveInserts.length;
  const pendingRowCount = Object.keys(effectivePending).length;
  const pendingCellCount = Object.values(effectivePending).reduce(
    (sum, rowMap) => sum + Object.keys(rowMap).length,
    0,
  );
  const totalPendingOps = pendingInsertCount + pendingCellCount;
  const isCommittingTab = committingTabId === tab.id;
  const previewInsertItems =
    pendingInsertCount > 0 && gridColumns.length > 0
      ? buildBatchRowInsertStatements(
          conn.kind,
          tab.database,
          tab.tableName,
          gridColumns,
          effectiveInserts,
          tab.structure,
        )
      : [];
  const previewPlan =
    pendingCellCount > 0 && tab.result && tab.result.columns.length > 0
      ? buildBatchRowUpdateStatements(
          conn.kind,
          tab.database,
          tab.tableName,
          tab.result.columns,
          tab.result.rows,
          effectivePending,
          tab.structure,
        )
      : null;
  const previewSqlStatements = [
    ...previewInsertItems.map((it) => it.sql),
    ...(previewPlan ? previewPlan.items.map((it) => it.sql) : []),
  ];
  const previewSqlText = previewSqlStatements.join("\n");
  const sqlPreviewOpen = Boolean(showPendingSqlPreview[tab.id]);
  const selectedKeys = selectedRowKeysByTab[tab.id] ?? [];
  const selectedKeySet = new Set(selectedKeys);
  const selectedCount = selectedKeys.length;
  const tabColFilters = colFiltersByTab[tab.id] ?? {};
  const activeColFilterEntries = Object.entries(tabColFilters).filter(
    ([, vals]) => vals.length > 0,
  );
  const cellToFilterToken = (val: unknown): string =>
    val === null || val === undefined ? "__NULL__" : formatCellValue(val);
  const indexedRows = (tab.result?.rows ?? [])
    .map((row, rIdx) => ({ row, rIdx }))
    .filter(({ row }) => {
      if (activeColFilterEntries.length === 0) return true;
      return activeColFilterEntries.every(([colName, allowed]) => {
        const idx = gridColumns.indexOf(colName);
        if (idx < 0) return true;
        return allowed.includes(cellToFilterToken(row[idx]));
      });
    });

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && totalPendingOps > 0 && !readOnly) {
          e.preventDefault();
          void handleCommitPendingEdits(conn, tab);
          return;
        }
        if (e.key === "Delete" && !tab.isView && !readOnly && selectedCount > 0) {
          const tag = (e.target as HTMLElement | null)?.tagName;
          if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
            e.preventDefault();
            void handleDeleteRowSelection(conn, tab, selectedKeys);
          }
        }
      }}
    >
      {/* 面包屑与视图切换栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <Table2 className="h-4 w-4 shrink-0 text-accent" />
          <span className="truncate text-slate-400">{conn.name}</span>
          <span className="text-slate-500">&gt;</span>
          <span className="truncate font-mono text-slate-400">{tab.database || "main"}</span>
          <span className="text-slate-500">&gt;</span>
          <span className="truncate font-mono font-bold text-slate-100">{tab.tableName}</span>
          {colCount > 0 && (
            <span className="ml-1 shrink-0 rounded-full bg-elevated px-2 py-0.5 text-2xs font-medium text-slate-400">
              {colCount} 字段
            </span>
          )}
          {tab.isView && (
            <span className="shrink-0 rounded-full bg-purple-500/15 px-2 py-0.5 text-2xs font-medium text-purple-300">
              只读视图
            </span>
          )}
          {readOnly && (
            <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-2xs font-medium text-amber-300">
              只读连接
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {(
            [
              { id: "data", label: "数据" },
              { id: "structure", label: "表结构" },
              { id: "ddl", label: "DDL" },
            ] as const
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              onClick={() => {
                updateTableTab(conn, tab.id, (t) => ({ ...t, viewMode: mode.id }));
                if (mode.id !== "data" && !tab.structure && !tab.loadingStructure) {
                  void loadTableStructure(conn, tab.id, tab.database, tab.tableName);
                }
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                tab.viewMode === mode.id
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              {mode.id === "ddl" && <Code2 className="h-3.5 w-3.5" />}
              <span>{mode.label}</span>
            </button>
          ))}
        </div>
      </div>

      {tab.viewMode === "data" && (
        <>
          {/* 筛选与导出工具栏 */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-elevated/25 px-4 py-2 text-xs">
            <button
              type="button"
              disabled={readOnly || tab.isView || (tab.loading && !tab.structure && !tab.result)}
              title={readOnly ? READ_ONLY_TOOLTIP : tab.isView ? "视图不支持直接新增数据" : "在表顶部直接插入行内新记录"}
              onClick={() => void handleOpenInsertRow(conn, tab)}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增行</span>
            </button>

            {!tab.isView && (
              <button
                type="button"
                disabled={readOnly || selectedCount === 0}
                title={readOnly ? READ_ONLY_TOOLTIP : selectedCount > 0 ? `删除已选中的 ${selectedCount} 行（也可右键任意行删除）` : "单击选中行（支持 Ctrl / Shift 多选），或右键任意行删除"}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleDeleteRowSelection(conn, tab, selectedKeys)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  selectedCount > 0
                    ? "border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20"
                    : "border-slate-700 bg-panel text-slate-500 opacity-50"
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{selectedCount > 1 ? `删除 (${selectedCount})` : "删除"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                handleNewQueryTab(
                  buildTableSelectSql(
                    conn.kind,
                    tab.database,
                    tab.tableName,
                    tab.whereClause,
                    tab.orderByClause,
                    1,
                    tab.pageSize,
                  ),
                )
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
            >
              <Code2 className="h-3.5 w-3.5 text-slate-400" />
              <span>新建查询</span>
            </button>

            <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
              <span className="shrink-0 font-mono text-2xs font-semibold text-slate-500">
                WHERE
              </span>
              <input
                type="text"
                value={tab.whereClause}
                onChange={(e) =>
                  updateTableTab(conn, tab.id, (t) => ({ ...t, whereClause: e.target.value }))
                }
                onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                    const next = { ...tab, page: 1 };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }
                }}
                placeholder="条件，例如 id > 0"
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <span className="shrink-0 font-mono text-2xs font-semibold text-slate-500">
                ORDER BY
              </span>
              <input
                type="text"
                value={tab.orderByClause}
                onChange={(e) =>
                  updateTableTab(conn, tab.id, (t) => ({ ...t, orderByClause: e.target.value }))
                }
                onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                    const next = { ...tab, page: 1 };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }
                }}
                placeholder="id DESC"
                className="w-32 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>

            <button
              type="button"
              onClick={() => {
                const nextOpen = !visualFilterOpen;
                setVisualFilterOpenByTab((prev) => ({ ...prev, [tab.id]: nextOpen }));
                if (nextOpen && visualFilterRules.length === 0 && gridColumns.length > 0) {
                  setVisualFilterRulesByTab((prev) => ({
                    ...prev,
                    [tab.id]: [
                      {
                        id: `vf-${Date.now()}`,
                        column: gridColumns[0],
                        operator: "eq",
                        value: "",
                        enabled: true,
                      },
                    ],
                  }));
                }
              }}
              className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                visualFilterOpen || activeVisualRuleCount > 0
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              <Filter className="h-3 w-3" />
              <span>条件构建器</span>
              {activeVisualRuleCount > 0 && (
                <span className="rounded-full bg-accent px-1.5 text-2xs font-semibold text-accent-fg">
                  {activeVisualRuleCount}
                </span>
              )}
            </button>

            <button
              type="button"
              disabled={tab.loading}
              onClick={() => {
                const next = { ...tab, page: 1 };
                updateTableTab(conn, tab.id, () => next);
                void runTableQuery(conn, next);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              筛选
            </button>

            {hasFilter && (
              <button
                type="button"
                onClick={() => {
                  const next: TableViewerTab = {
                    ...tab,
                    whereClause: "",
                    orderByClause: "",
                    page: 1,
                  };
                  updateTableTab(conn, tab.id, () => next);
                  void runTableQuery(conn, next);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <RotateCcw className="h-3 w-3" />
                <span>重置</span>
              </button>
            )}

            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                title="刷新表数据"
                disabled={tab.loading}
                onClick={() => void runTableQuery(conn, tab)}
                className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${tab.loading ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                disabled={!tab.result || tab.result.columns.length === 0}
                onClick={() => tab.result && exportResultCsv(tab.result, tab.tableName)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
              >
                <Download className="h-3 w-3" />
                CSV
              </button>
              <button
                type="button"
                disabled={!tab.result || tab.result.columns.length === 0}
                onClick={() => tab.result && exportResultJson(tab.result, tab.tableName)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
              >
                <Download className="h-3 w-3" />
                JSON
              </button>
              {!tab.isView && onOpenDataImport && (
                <button
                  type="button"
                  disabled={readOnly}
                  title={readOnly ? READ_ONLY_TOOLTIP : "向导式导入 CSV / JSON / NDJSON 数据到此表"}
                  onClick={() =>
                    onOpenDataImport(conn, tab.database, tab.tableName, tab.structure)
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent-soft/50 px-2 py-1 text-2xs font-medium text-accent hover:bg-accent-soft"
                >
                  <Upload className="h-3 w-3" />
                  导入
                </button>
              )}
              {!tab.isView && (
                <button
                  type="button"
                  title="将此表结构与数据流式导出为 .sql 转储文件"
                  onClick={() =>
                    setSqlIoModal({
                      mode: "dump",
                      conn,
                      database: tab.database,
                      initialTables: [tab.tableName],
                    })
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  SQL
                </button>
              )}
            </div>
          </div>

          {/* 可视化条件筛选构建器（按需展开，自动编译为服务端 WHERE） */}
          {visualFilterOpen && (
            <TableVisualFilterBar
              kind={conn.kind}
              columns={gridColumns}
              colMetaMap={colMetaMap}
              rules={visualFilterRules}
              combinator={visualFilterCombinator}
              loading={tab.loading}
              onChangeRules={(nextRules) =>
                setVisualFilterRulesByTab((prev) => ({ ...prev, [tab.id]: nextRules }))
              }
              onChangeCombinator={(nextComb) =>
                setVisualFilterCombByTab((prev) => ({ ...prev, [tab.id]: nextComb }))
              }
              onApplyWhere={(whereClause) => {
                const next: TableViewerTab = { ...tab, whereClause, page: 1 };
                updateTableTab(conn, tab.id, () => next);
                void runTableQuery(conn, next);
              }}
              onClose={() =>
                setVisualFilterOpenByTab((prev) => ({ ...prev, [tab.id]: false }))
              }
            />
          )}

          {/* 待提交行内新增/修改操作条（有未提交变更时自动展示） */}
          {totalPendingOps > 0 && !tab.isView && (
            <TablePendingBar
              readOnly={readOnly}
              setShowPendingSqlPreview={setShowPendingSqlPreview}
              handleDiscardPendingEdits={handleDiscardPendingEdits}
              handleCommitPendingEdits={handleCommitPendingEdits}
              handleCopyText={handleCopyText}
              conn={conn}
              tab={tab}
              pendingInsertCount={pendingInsertCount}
              pendingRowCount={pendingRowCount}
              pendingCellCount={pendingCellCount}
              totalPendingOps={totalPendingOps}
              isCommittingTab={isCommittingTab}
              previewPlan={previewPlan}
              previewSqlStatements={previewSqlStatements}
              previewSqlText={previewSqlText}
              sqlPreviewOpen={sqlPreviewOpen}
            />
          )}

          {/* 当前页列值筛选状态条与弹出筛选器 */}
          {(activeColFilterEntries.length > 0 ||
            (activeColFilter && activeColFilter.tabId === tab.id)) && (
            <TableColumnFilter
              setColFiltersByTab={setColFiltersByTab}
              activeColFilter={activeColFilter}
              setActiveColFilter={setActiveColFilter}
              tab={tab}
              tabColFilters={tabColFilters}
              activeColFilterEntries={activeColFilterEntries}
              cellToFilterToken={cellToFilterToken}
              indexedRows={indexedRows}
            />
          )}

          {/* 数据网格与右侧单元格详情抽屉 */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <TableDataGrid
              dbPrefs={dbPrefs}
              setActiveInlineCell={setActiveInlineCell}
              setActiveColFilter={setActiveColFilter}
              setTableContextMenu={setTableContextMenu}
              handleOpenInsertRow={handleOpenInsertRow}
              handleSelectTableRow={handleSelectTableRow}
              commitActiveInlineCell={commitActiveInlineCell}
              handleStartInlineEdit={handleStartInlineEdit}
              handleStartInsertCellEdit={handleStartInsertCellEdit}
              handleSortByColumn={handleSortByColumn}
              conn={conn}
              tab={tab}
              colMetaMap={colMetaMap}
              hasFilter={hasFilter}
              gridColumns={gridColumns}
              activeCellInTab={activeCellInTab}
              effectiveInserts={effectiveInserts}
              effectivePending={effectivePending}
              selectedKeySet={selectedKeySet}
              tabColFilters={tabColFilters}
              activeColFilterEntries={activeColFilterEntries}
              indexedRows={indexedRows}
            />
            {inspectedCell && inspectedCell.tabId === tab.id && (
              <CellInspectorDrawer
                cell={inspectedCell}
                isView={Boolean(tab.isView)}
                readOnlyConnection={readOnly}
                onClose={() => setInspectedCell(null)}
                onCopyText={handleCopyText}
                onStageEdit={handleStageInspectorEdit}
              />
            )}
          </div>

          {/* 底部状态与分页栏 */}
          <TablePaginationBar
            setJumpPageInput={setJumpPageInput}
            updateTableTab={updateTableTab}
            runTableQuery={runTableQuery}
            handleCopyText={handleCopyText}
            conn={conn}
            tab={tab}
            rowStart={rowStart}
            rowEnd={rowEnd}
            hasMore={hasMore}
            jumpVal={jumpVal}
          />
        </>
      )}

      <TableStructureView
        handleCopyText={handleCopyText}
        tab={tab}
        triggers={tableTriggers}
        onEditStructure={
          onEditTableStructure
            ? () => onEditTableStructure(conn, tab.database, tab.tableName)
            : undefined
        }
      />
    </div>
  );
}
