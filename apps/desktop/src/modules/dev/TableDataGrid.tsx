import { Plus, RefreshCw } from "lucide-react";
import { isBinaryPlaceholder, isBinarySqlType, isBooleanSqlType } from "../devSqlMutation";
import { formatCellValue } from "./helpers";
import type { PendingInsertRowSpec, PendingRowEditsMap } from "../devSqlMutation";
import type { TableViewerTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import type { ActiveInlineCell, ColumnFilterState, TableContextMenuState } from "./types";
import { useEffect, useRef, useState } from "react";
import type {
  ClipboardEvent as ReactClipboardEvent,
  Dispatch,
  FocusEvent as ReactFocusEvent,
  MouseEvent as ReactMouseEvent,
  SetStateAction,
} from "react";
import { GridHeaderRow } from "./gridHeader";
import { GridInsertRows } from "./gridInsertRows";
import { isEditablePasteTarget, parseTsvMatrix, shouldBulkPasteMatrix } from "./gridClipboard";
import {
  cellPaddingClassForDensity,
  columnCellStyle,
  computeVirtualWindow,
  maxVirtualScrollTop,
  resolveFilteredRowPosition,
  rowHeightForDensity,
  useGridColumnLayout,
  useGridDensity,
} from "./gridLayout";

/** 可视区上下缓冲行数。 */
const VIRTUAL_OVERSCAN = 12;
/** 粘性表头近似高度（px），用于保守估算可视起始行。 */
const VIRTUAL_HEADER_HEIGHT = 48;
/** 无法测量容器高度时的兜底视口高度（px，jsdom / 首帧）。 */
const VIRTUAL_VIEWPORT_FALLBACK_HEIGHT = 460;
/** 单元格文本长度超过该阈值或包含换行时，悬停/聚焦显示全文预览浮层。 */
const CELL_PREVIEW_MIN_LENGTH = 24;

interface CellPreviewState {
  text: string;
  x: number;
  y: number;
}

function shouldPreviewCellText(text: string): boolean {
  return text.length > CELL_PREVIEW_MIN_LENGTH || text.includes("\n");
}

/**
 * 表查看器数据网格：表头排序/列筛选/列宽拖拽/列序调整/列冻结/字段统计，行选中、行内新增与双击编辑，
 * 当前页采用轻量虚拟滚动（行高跟随行密度偏好，视口高度自适应父容器），支持长文本悬停预览与 TSV 批量粘贴。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TableDataGridProps {
  dbPrefs: DbPreferences;
  setActiveInlineCell: Dispatch<SetStateAction<ActiveInlineCell | null>>;
  setActiveColFilter: Dispatch<SetStateAction<ColumnFilterState | null>>;
  setTableContextMenu: Dispatch<SetStateAction<TableContextMenuState | null>>;
  handleOpenInsertRow: (conn: ConnectionSummary, tab: TableViewerTab) => Promise<void>;
  handleSelectTableRow: (
    tabId: string,
    rowKey: string,
    existingRowIndex: number | null,
    e?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => void;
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
  handleSortByColumn: (tab: TableViewerTab, colName: string) => void;
  conn: ConnectionSummary;
  tab: TableViewerTab;
  colMetaMap: Map<string, DbColumnMeta>;
  hasFilter: boolean;
  gridColumns: string[];
  activeCellInTab: ActiveInlineCell | null;
  effectiveInserts: PendingInsertRowSpec[];
  effectivePending: Record<number, PendingRowEditsMap>;
  selectedKeySet: Set<string>;
  tabColFilters: Record<string, string[]>;
  activeColFilterEntries: [string, string[]][];
  indexedRows: { row: unknown[]; rIdx: number }[];
  /**
   * TSV 批量粘贴新增回调：仅多行/多列粘贴且非只读、非视图时触发。
   * `startColIndex` 为原始列顺序下标（从活动单元格列或 0 开始），`rows` 每行从该列起横向对齐。
   */
  onBulkPasteRows?: (rows: string[][], startColIndex: number) => void;
}

export function TableDataGrid({
  dbPrefs,
  setActiveInlineCell,
  setActiveColFilter,
  setTableContextMenu,
  handleOpenInsertRow,
  handleSelectTableRow,
  commitActiveInlineCell,
  handleStartInlineEdit,
  handleStartInsertCellEdit,
  handleSortByColumn,
  conn,
  tab,
  colMetaMap,
  hasFilter,
  gridColumns,
  activeCellInTab,
  effectiveInserts,
  effectivePending,
  selectedKeySet,
  tabColFilters,
  activeColFilterEntries,
  indexedRows,
  onBulkPasteRows,
}: TableDataGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(VIRTUAL_VIEWPORT_FALLBACK_HEIGHT);
  const [cellPreview, setCellPreview] = useState<CellPreviewState | null>(null);
  const readOnly = isReadOnlyConnection(conn);

  const density = useGridDensity();
  const rowHeight = rowHeightForDensity(density);
  const cellPadClass = cellPaddingClassForDensity(density);
  const {
    displayColumns,
    resizeColumn,
    moveColumnBy,
    moveColumnTo,
    toggleFreeze,
    resetColumnWidth,
  } = useGridColumnLayout(conn.id, tab.database, tab.tableName, gridColumns);

  const totalRows = indexedRows.length;
  const { startIndex, endIndex, topSpacerHeight, bottomSpacerHeight } = computeVirtualWindow(
    totalRows,
    scrollTop,
    viewportHeight,
    rowHeight,
    VIRTUAL_HEADER_HEIGHT,
    VIRTUAL_OVERSCAN,
  );
  const visibleIndexedRows = indexedRows.slice(startIndex, endIndex);

  // 视口高度跟随父容器自适应（替代写死 460px）：无法测量时保留兜底高度
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const height = el.clientHeight;
      if (height > 0) setViewportHeight(height);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 切换表或分页时归零滚动位置，虚拟窗口始终对应当前已加载结果页。
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setScrollTop(0);
    setCellPreview(null);
  }, [tab.id, tab.page, tab.pageSize]);

  // 结果行数收缩（筛选/重载/切换行密度）时把滚动位置夹紧到合法范围。
  useEffect(() => {
    const maxScroll = maxVirtualScrollTop(
      totalRows,
      viewportHeight,
      rowHeight,
      VIRTUAL_HEADER_HEIGHT,
    );
    if (scrollTop > maxScroll) {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = maxScroll;
      }
      setScrollTop(maxScroll);
    }
  }, [totalRows, scrollTop, viewportHeight, rowHeight]);

  // 键盘导航/选中行落在可视区外时自动滚动到该行，避免虚拟滚动隐藏选中行。
  const selectedRowSignature = Array.from(selectedKeySet)
    .filter((key) => key.startsWith("row:"))
    .join(",");
  const activeRowIndex =
    activeCellInTab && activeCellInTab.kind === "existing" && activeCellInTab.tabId === tab.id
      ? activeCellInTab.rowIndex
      : null;
  // 选中键与 activeCell 使用原始结果行下标 rIdx；列筛选开启后必须换算为过滤结果中的布局位置。
  // 以基础数值（布局位置）而非 indexedRows 数组引用作为副作用依赖，避免父组件无关重渲染时把用户滚走的视图拉回。
  const firstSelectedKey = selectedRowSignature.split(",")[0];
  const focusRowIndex =
    activeRowIndex ??
    (firstSelectedKey?.startsWith("row:") ? Number(firstSelectedKey.slice(4)) : null);
  const focusLayoutPosition =
    focusRowIndex !== null && Number.isFinite(focusRowIndex)
      ? resolveFilteredRowPosition(indexedRows, focusRowIndex)
      : -1;
  useEffect(() => {
    if (focusLayoutPosition < 0) {
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const rowTop = VIRTUAL_HEADER_HEIGHT + focusLayoutPosition * rowHeight;
    const viewTop = el.scrollTop + VIRTUAL_HEADER_HEIGHT;
    const viewBottom = el.scrollTop + viewportHeight;
    if (rowTop < viewTop || rowTop + rowHeight > viewBottom) {
      const nextScroll = Math.max(0, rowTop - VIRTUAL_HEADER_HEIGHT - rowHeight * 2);
      el.scrollTop = nextScroll;
      setScrollTop(nextScroll);
    }
  }, [focusLayoutPosition, tab.id, tab.page, rowHeight, viewportHeight]);

  const showCellPreview = (
    e: ReactMouseEvent<HTMLElement> | ReactFocusEvent<HTMLElement>,
    text: string,
  ) => {
    if (!shouldPreviewCellText(text)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const viewportWidth = typeof window === "undefined" ? 1024 : window.innerWidth;
    const viewHeight = typeof window === "undefined" ? 768 : window.innerHeight;
    const maxX = Math.max(8, viewportWidth - 360);
    const maxY = Math.max(8, viewHeight - 200);
    setCellPreview({
      text,
      x: Math.min(Math.max(8, rect.left), maxX),
      y: Math.min(rect.bottom + 6, maxY),
    });
  };

  const handleGridPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    if (readOnly || tab.isView || !onBulkPasteRows) return;
    if (isEditablePasteTarget(e.target)) return;
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!text.trim()) return;
    const matrix = parseTsvMatrix(text);
    if (!shouldBulkPasteMatrix(matrix)) return;
    const startColIndex =
      activeCellInTab && gridColumns.length > 0
        ? Math.min(Math.max(0, activeCellInTab.colIndex), gridColumns.length - 1)
        : 0;
    e.preventDefault();
    onBulkPasteRows(matrix, startColIndex);
  };

  return (
    <>
      <div
        ref={scrollRef}
        data-virtual-scroll="table-grid"
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          setCellPreview(null);
        }}
        onPaste={handleGridPaste}
        className="min-h-0 flex-1 overflow-auto"
        style={{ minHeight: 160 }}
      >
        {tab.loading && !tab.result && gridColumns.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-accent" />
            <span>正在读取 {tab.tableName} 数据...</span>
          </div>
        ) : gridColumns.length > 0 ? (
          <table className="w-full border-separate border-spacing-0 text-left font-mono text-xs">
            <GridHeaderRow
              tab={tab}
              displayColumns={displayColumns}
              colMetaMap={colMetaMap}
              dbPrefs={dbPrefs}
              tabColFilters={tabColFilters}
              rows={tab.result?.rows ?? []}
              handleSortByColumn={handleSortByColumn}
              setActiveColFilter={setActiveColFilter}
              onResizeColumn={resizeColumn}
              onMoveColumnBy={moveColumnBy}
              onMoveColumnTo={moveColumnTo}
              onToggleFreeze={toggleFreeze}
              onResetColumnWidth={resetColumnWidth}
            />
            <tbody>
              {/* 行内待提交新增行（展示在表顶部，支持点击/Tab 连续录入，选中或右键可移除） */}
              <GridInsertRows
                conn={conn}
                tab={tab}
                gridColumns={gridColumns}
                displayColumns={displayColumns}
                colMetaMap={colMetaMap}
                effectiveInserts={effectiveInserts}
                activeCellInTab={activeCellInTab}
                selectedKeySet={selectedKeySet}
                rowHeight={rowHeight}
                cellPadClass={cellPadClass}
                setActiveInlineCell={setActiveInlineCell}
                setTableContextMenu={setTableContextMenu}
                handleSelectTableRow={handleSelectTableRow}
                commitActiveInlineCell={commitActiveInlineCell}
                handleStartInsertCellEdit={handleStartInsertCellEdit}
              />

              {topSpacerHeight > 0 && (
                <tr data-virtual-spacer="top">
                  <td
                    colSpan={gridColumns.length + 1}
                    style={{ height: topSpacerHeight }}
                    className="border-0 p-0"
                  />
                </tr>
              )}

              {totalRows === 0 && effectiveInserts.length === 0 ? (
                <tr>
                  <td
                    colSpan={gridColumns.length + 1}
                    className="px-4 py-12 text-center font-sans text-xs text-slate-500"
                  >
                    <div className="flex flex-col items-center justify-center gap-2.5">
                      <span>
                        {hasFilter || activeColFilterEntries.length > 0
                          ? "当前筛选条件下暂无记录"
                          : "当前数据表暂无记录"}
                      </span>
                      {!tab.isView && !hasFilter && activeColFilterEntries.length === 0 && (
                        <button
                          type="button"
                          disabled={readOnly}
                          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                          onClick={() => void handleOpenInsertRow(conn, tab)}
                          className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>新增第一条记录</span>
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                visibleIndexedRows.map(({ row, rIdx }) => {
                  const rowNo = (tab.page - 1) * tab.pageSize + rIdx + 1;
                  const rowKey = `row:${rIdx}`;
                  const isRowSelected = selectedKeySet.has(rowKey);
                  const rowPending = effectivePending[rIdx];
                  const hasRowPending = Boolean(
                    rowPending && Object.keys(rowPending).length > 0,
                  );
                  return (
                    <tr
                      key={rIdx}
                      data-row-index={rIdx}
                      style={{ height: rowHeight }}
                      className={`group transition ${
                        isRowSelected
                          ? "bg-accent-soft/55"
                          : hasRowPending
                            ? "bg-amber-500/[0.06] hover:bg-amber-500/[0.12]"
                            : "hover:bg-accent-soft/35"
                      }`}
                    >
                      <td
                        onClick={(e) => handleSelectTableRow(tab.id, rowKey, rIdx, e)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          if (!isRowSelected) {
                            handleSelectTableRow(tab.id, rowKey, rIdx);
                          }
                          const firstCol = tab.result?.columns[0] ?? "";
                          const firstCell = row[0];
                          const firstText =
                            firstCell === null || firstCell === undefined
                              ? "NULL"
                              : formatCellValue(firstCell);
                          setTableContextMenu({
                            x: Math.min(e.clientX, window.innerWidth - 196),
                            y: Math.min(e.clientY, window.innerHeight - 210),
                            conn,
                            tab,
                            target: {
                              kind: "existing",
                              rowIndex: rIdx,
                              colIndex: 0,
                              colName: firstCol,
                              cellText: firstText,
                              cellRaw: firstCell,
                              meta: colMetaMap.get(firstCol),
                              row,
                              hasPending: hasRowPending,
                            },
                          });
                        }}
                        title="单击选中此行（Ctrl/Shift 可多选，右键打开行菜单）"
                        className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-slate-800/70 px-2 ${cellPadClass} text-center text-2xs tabular-nums ${isRowSelected ? "bg-panel font-semibold text-accent shadow-[inset_0_0_0_9999px_var(--oxi-accent-soft)]" : "bg-panel text-slate-500 group-hover:bg-elevated"}`}
                      >
                        <span className="inline-flex items-center justify-center gap-1">
                          {hasRowPending && (
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                              title="该行包含未提交修改"
                            />
                          )}
                          <span>{rowNo}</span>
                        </span>
                      </td>
                      {displayColumns.map((dcol) => {
                        const cIdx = dcol.sourceIndex;
                        const colName = dcol.name;
                        const meta = colMetaMap.get(colName);
                        const cell = row[cIdx];
                        const isOrigNull = cell === null || cell === undefined;
                        const origTextVal = isOrigNull ? "NULL" : formatCellValue(cell);
                        const pendingDraft = colName ? rowPending?.[colName] : undefined;
                        const isModified = Boolean(pendingDraft);
                        const displayNull = pendingDraft ? pendingDraft.isNull : isOrigNull;
                        const displayText = pendingDraft
                          ? pendingDraft.isNull
                            ? "NULL"
                            : pendingDraft.value
                          : origTextVal;
                        const isEditingThis = Boolean(
                          activeCellInTab &&
                            activeCellInTab.kind === "existing" &&
                            activeCellInTab.rowIndex === rIdx &&
                            activeCellInTab.colIndex === cIdx,
                        );
                        const isBinaryCell =
                          isBinaryPlaceholder(cell) || isBinarySqlType(meta?.dataType);
                        const colStyle = columnCellStyle(dcol);
                        const frozenClass = dcol.frozen ? "sticky z-10" : "";

                        if (isEditingThis && activeCellInTab && activeCellInTab.kind === "existing") {
                          const isBool = isBooleanSqlType(meta?.dataType);
                          const isMultiline = !isBool && activeCellInTab.value.includes("\n");
                          const canNull = meta?.nullable !== false;

                          const moveTabColumn = (delta: number) => {
                            const cols = tab.result?.columns ?? [];
                            commitActiveInlineCell(activeCellInTab);
                            let nextIdx = cIdx + delta;
                            while (nextIdx >= 0 && nextIdx < cols.length) {
                              const nextCol = cols[nextIdx];
                              const nextMeta = colMetaMap.get(nextCol);
                              const nextRaw = row[nextIdx];
                              if (
                                !isBinaryPlaceholder(nextRaw) &&
                                !isBinarySqlType(nextMeta?.dataType)
                              ) {
                                handleStartInlineEdit(tab, rIdx, nextIdx, nextCol, nextRaw, nextMeta);
                                return;
                              }
                              nextIdx += delta;
                            }
                          };

                          return (
                            <td
                              key={colName}
                              style={colStyle}
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className={`min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent ${frozenClass}`}
                            >
                              <div className="flex items-center gap-1">
                                {isBool ? (
                                  <select
                                    autoFocus
                                    aria-label={`行内编辑 ${colName}`}
                                    value={
                                      activeCellInTab.isNull
                                        ? "__NULL__"
                                        : activeCellInTab.value.trim().toLowerCase() === "true"
                                          ? "true"
                                          : "false"
                                    }
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      if (v === "__NULL__") {
                                        setActiveInlineCell((cur) =>
                                          cur ? { ...cur, isNull: true, value: "" } : cur,
                                        );
                                      } else {
                                        setActiveInlineCell((cur) =>
                                          cur ? { ...cur, isNull: false, value: v } : cur,
                                        );
                                      }
                                    }}
                                    onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        commitActiveInlineCell(activeCellInTab);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setActiveInlineCell(null);
                                      } else if (e.key === "Tab") {
                                        e.preventDefault();
                                        moveTabColumn(e.shiftKey ? -1 : 1);
                                      }
                                    }}
                                    className="min-w-[88px] flex-1 rounded border border-accent/60 bg-panel px-1.5 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                  >
                                    <option value="true">TRUE</option>
                                    <option value="false">FALSE</option>
                                    {canNull && <option value="__NULL__">NULL</option>}
                                  </select>
                                ) : isMultiline ? (
                                  <textarea
                                    autoFocus
                                    rows={2}
                                    aria-label={`行内编辑 ${colName}`}
                                    value={activeCellInTab.isNull ? "" : activeCellInTab.value}
                                    placeholder={
                                      activeCellInTab.isNull
                                        ? "NULL（输入即赋值）"
                                        : "Ctrl+Enter 暂存，Esc 取消"
                                    }
                                    onFocus={(e) => e.currentTarget.select()}
                                    onChange={(e) =>
                                      setActiveInlineCell((cur) =>
                                        cur ? { ...cur, value: e.target.value, isNull: false } : cur,
                                      )
                                    }
                                    onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                    onKeyDown={(e) => {
                                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                        e.preventDefault();
                                        commitActiveInlineCell(activeCellInTab);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setActiveInlineCell(null);
                                      }
                                    }}
                                    className="min-w-[160px] flex-1 resize-y rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                  />
                                ) : (
                                  <input
                                    autoFocus
                                    type="text"
                                    aria-label={`行内编辑 ${colName}`}
                                    value={activeCellInTab.isNull ? "" : activeCellInTab.value}
                                    placeholder={
                                      activeCellInTab.isNull ? "NULL（输入即赋值）" : ""
                                    }
                                    onFocus={(e) => e.currentTarget.select()}
                                    onChange={(e) =>
                                      setActiveInlineCell((cur) =>
                                        cur ? { ...cur, value: e.target.value, isNull: false } : cur,
                                      )
                                    }
                                    onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        commitActiveInlineCell(activeCellInTab);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setActiveInlineCell(null);
                                      } else if (e.key === "Tab") {
                                        e.preventDefault();
                                        moveTabColumn(e.shiftKey ? -1 : 1);
                                      }
                                    }}
                                    className="min-w-[96px] flex-1 rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                  />
                                )}
                                {!isBool && canNull && (
                                  <button
                                    type="button"
                                    title="切换为 NULL"
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() =>
                                      setActiveInlineCell((cur) =>
                                        cur ? { ...cur, isNull: !cur.isNull } : cur,
                                      )
                                    }
                                    className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${activeCellInTab.isNull ? "border-amber-500/50 bg-amber-500/20 text-amber-400" : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"}`}
                                  >
                                    NULL
                                  </button>
                                )}
                              </div>
                            </td>
                          );
                        }

                        return (
                          <td
                            key={colName}
                            style={colStyle}
                            data-frozen={dcol.frozen ? "true" : undefined}
                            tabIndex={shouldPreviewCellText(displayText) ? 0 : undefined}
                            onMouseEnter={(e) => showCellPreview(e, displayText)}
                            onMouseLeave={() => setCellPreview(null)}
                            onFocus={(e) => showCellPreview(e, displayText)}
                            onBlur={() => setCellPreview(null)}
                            onClick={(e) => {
                              handleSelectTableRow(tab.id, rowKey, rIdx, e);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              if (!isRowSelected) {
                                handleSelectTableRow(tab.id, rowKey, rIdx);
                              }
                              setTableContextMenu({
                                x: Math.min(e.clientX, window.innerWidth - 196),
                                y: Math.min(e.clientY, window.innerHeight - 210),
                                conn,
                                tab,
                                target: {
                                  kind: "existing",
                                  rowIndex: rIdx,
                                  colIndex: cIdx,
                                  colName,
                                  cellText: displayText,
                                  cellRaw: cell,
                                  meta,
                                  row,
                                  hasPending: hasRowPending,
                                },
                              });
                            }}
                            onDoubleClick={() => {
                              if (!tab.isView && colName) {
                                handleStartInlineEdit(tab, rIdx, cIdx, colName, cell, meta);
                              }
                            }}
                            title={
                              tab.isView
                                ? `${displayText}（右键复制）`
                                : isBinaryCell
                                  ? `${displayText}（二进制列，右键打开行菜单）`
                                  : isModified
                                    ? `已修改未提交：原值 "${origTextVal}" → "${displayText}"（双击继续修改，右键可撤销或删除）`
                                    : readOnly
                                      ? `${displayText}（只读连接：单击选中行 · 右键查看详情，写操作已禁用）`
                                      : `${displayText}（单击选中行 · 双击直接修改 · 右键更多操作）`
                            }
                            className={`relative cursor-pointer truncate whitespace-nowrap border-b border-r border-slate-800/70 px-3 ${cellPadClass} ${
                              dcol.frozen
                                ? `sticky z-10 bg-panel ${isRowSelected ? "shadow-[inset_0_0_0_9999px_var(--oxi-accent-soft)]" : hasRowPending ? "shadow-[inset_0_0_0_9999px_var(--oxi-warning-soft)]" : "group-hover:bg-elevated"}`
                                : "max-w-xs"
                            } ${isModified ? "bg-amber-500/15 ring-1 ring-inset ring-amber-500/45" : ""}`}
                          >
                            {isModified && (
                              <span className="pointer-events-none absolute left-0 top-0 h-0 w-0 border-r-[6px] border-t-[6px] border-r-transparent border-t-amber-400" />
                            )}
                            {displayNull ? (
                              <span className="rounded bg-elevated px-1.5 py-0.5 text-2xs italic text-slate-500">
                                NULL
                              </span>
                            ) : (
                              <span
                                className={
                                  isModified ? "font-medium text-amber-200" : "text-slate-100"
                                }
                              >
                                {displayText}
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })
              )}

              {bottomSpacerHeight > 0 && (
                <tr data-virtual-spacer="bottom">
                  <td
                    colSpan={gridColumns.length + 1}
                    style={{ height: bottomSpacerHeight }}
                    className="border-0 p-0"
                  />
                </tr>
              )}
            </tbody>
          </table>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-slate-500">
            暂无可展示的数据
          </div>
        )}
      </div>
      {cellPreview && (
        <div
          role="tooltip"
          data-cell-preview="true"
          style={{ left: cellPreview.x, top: cellPreview.y }}
          className="pointer-events-none fixed z-50 max-h-[70vh] max-w-lg overflow-hidden whitespace-pre-wrap break-all rounded-lg border border-slate-700 bg-surface px-2.5 py-2 font-mono text-2xs text-slate-100 shadow-xl"
        >
          {cellPreview.text}
        </div>
      )}
    </>
  );
}
