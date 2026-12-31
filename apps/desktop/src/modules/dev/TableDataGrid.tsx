import { Filter, Hash, Plus, RefreshCw } from "lucide-react";
import {
  columnHasAutoDefault,
  isBinaryPlaceholder,
  isBinarySqlType,
  isBooleanSqlType,
} from "../devSqlMutation";
import { formatCellValue, inferColumnType } from "./helpers";
import type { PendingInsertRowSpec, PendingRowEditsMap } from "../devSqlMutation";
import type { TableViewerTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import type { ActiveInlineCell, ColumnFilterState, TableContextMenuState } from "./types";
import { useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

/** 虚拟滚动固定行高（px），与单元格样式配合保证行高一致。 */
const VIRTUAL_ROW_HEIGHT = 34;
/** 可视区上下缓冲行数。 */
const VIRTUAL_OVERSCAN = 12;
/** 固定高度滚动视口（px）。 */
const VIRTUAL_VIEWPORT_HEIGHT = 460;
/** 粘性表头近似高度（px），用于保守估算可视起始行。 */
const VIRTUAL_HEADER_HEIGHT = 48;

/**
 * 表查看器数据网格：表头排序/筛选、行选中、行内新增与双击编辑单元格，当前页采用轻量虚拟滚动。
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
}: TableDataGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const totalRows = indexedRows.length;
  const startIndex = Math.max(
    0,
    Math.min(
      totalRows,
      Math.floor(Math.max(0, scrollTop - VIRTUAL_HEADER_HEIGHT) / VIRTUAL_ROW_HEIGHT) -
        VIRTUAL_OVERSCAN,
    ),
  );
  const endIndex = Math.max(
    startIndex,
    Math.min(
      totalRows,
      Math.ceil((scrollTop + VIRTUAL_VIEWPORT_HEIGHT) / VIRTUAL_ROW_HEIGHT) +
        VIRTUAL_OVERSCAN,
    ),
  );
  const visibleIndexedRows = indexedRows.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * VIRTUAL_ROW_HEIGHT;
  const bottomSpacerHeight = (totalRows - endIndex) * VIRTUAL_ROW_HEIGHT;

  // 切换表或分页时归零滚动位置，虚拟窗口始终对应当前已加载结果页。
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setScrollTop(0);
  }, [tab.id, tab.page, tab.pageSize]);

  // 结果行数收缩（筛选/重载）时把滚动位置夹紧到合法范围。
  useEffect(() => {
    const maxScroll = Math.max(
      0,
      VIRTUAL_HEADER_HEIGHT + totalRows * VIRTUAL_ROW_HEIGHT - VIRTUAL_VIEWPORT_HEIGHT,
    );
    if (scrollTop > maxScroll) {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = maxScroll;
      }
      setScrollTop(maxScroll);
    }
  }, [totalRows, scrollTop]);

  // 键盘导航/选中行落在可视区外时自动滚动到该行，避免虚拟滚动隐藏选中行。
  const selectedRowSignature = Array.from(selectedKeySet)
    .filter((key) => key.startsWith("row:"))
    .join(",");
  const activeRowIndex =
    activeCellInTab && activeCellInTab.kind === "existing" && activeCellInTab.tabId === tab.id
      ? activeCellInTab.rowIndex
      : null;
  useEffect(() => {
    const firstSelected = selectedRowSignature.split(",")[0];
    const focusIndex =
      activeRowIndex ??
      (firstSelected?.startsWith("row:") ? Number(firstSelected.slice(4)) : null);
    if (focusIndex === null || !Number.isFinite(focusIndex)) {
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const rowTop = VIRTUAL_HEADER_HEIGHT + focusIndex * VIRTUAL_ROW_HEIGHT;
    const viewTop = el.scrollTop + VIRTUAL_HEADER_HEIGHT;
    const viewBottom = el.scrollTop + VIRTUAL_VIEWPORT_HEIGHT;
    if (rowTop < viewTop || rowTop + VIRTUAL_ROW_HEIGHT > viewBottom) {
      const nextScroll = Math.max(0, rowTop - VIRTUAL_HEADER_HEIGHT - VIRTUAL_ROW_HEIGHT * 2);
      el.scrollTop = nextScroll;
      setScrollTop(nextScroll);
    }
  }, [selectedRowSignature, activeRowIndex, tab.id, tab.page]);

  return (
    <div
      ref={scrollRef}
      data-virtual-scroll="table-grid"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      className="min-h-0 overflow-auto"
      style={{ height: VIRTUAL_VIEWPORT_HEIGHT }}
    >
      {tab.loading && !tab.result && gridColumns.length === 0 ? (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
          <RefreshCw className="h-4 w-4 animate-spin text-accent" />
          <span>正在读取 {tab.tableName} 数据...</span>
        </div>
      ) : gridColumns.length > 0 ? (
        <table className="w-full border-separate border-spacing-0 text-left font-mono text-xs">
          <thead className="sticky top-0 z-20 bg-elevated text-2xs text-slate-200">
            <tr>
              <th className="sticky left-0 z-30 w-[44px] min-w-[44px] max-w-[44px] border-b border-r border-slate-800 bg-elevated px-2 py-2 text-center text-slate-500">
                #
              </th>
              {gridColumns.map((col, colIdx) => {
                const meta = colMetaMap.get(col);
                const typeLabel =
                  meta?.dataType || inferColumnType(tab.result?.rows ?? [], colIdx);
                const hasColFilter = (tabColFilters[col]?.length ?? 0) > 0;
                return (
                  <th
                    key={col}
                    onClick={() => handleSortByColumn(tab, col)}
                    title={`${col} (${typeLabel})，点击切换升/降序`}
                    className="cursor-pointer select-none whitespace-nowrap border-b border-r border-slate-800 bg-elevated px-3 py-2 font-semibold hover:bg-panel/80"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-col leading-tight">
                        <span className="inline-flex items-center gap-1">
                          {meta?.isPrimaryKey && (
                            <Hash className="h-3 w-3 shrink-0 text-amber-400" />
                          )}
                          <span>{col}</span>
                        </span>
                        {dbPrefs.showColumnTypes && (
                          <span className="mt-0.5 text-2xs font-normal text-slate-500">
                            {typeLabel}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label={`筛选列 ${col}`}
                        title={`按当前页 ${col} 列值快速筛选`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveColFilter((prev) =>
                            prev && prev.tabId === tab.id && prev.colName === col
                              ? null
                              : { tabId: tab.id, colName: col, colIndex: colIdx, search: "" },
                          );
                        }}
                        className={`mt-0.5 shrink-0 rounded p-0.5 transition ${
                          hasColFilter
                            ? "bg-accent-soft text-accent"
                            : "text-slate-500 hover:bg-panel hover:text-slate-200"
                        }`}
                      >
                        <Filter className="h-3 w-3" />
                      </button>
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {/* 行内待提交新增行（展示在表顶部，支持点击/Tab 连续录入，选中或右键可移除） */}
            {effectiveInserts.map((insRow) => {
              const insertKey = `new:${insRow.tempId}`;
              const isInsertSelected = selectedKeySet.has(insertKey);
              return (
              <tr
                key={insRow.tempId}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!isInsertSelected) {
                    handleSelectTableRow(tab.id, insertKey, null);
                  }
                  setTableContextMenu({
                    x: Math.min(e.clientX, window.innerWidth - 196),
                    y: Math.min(e.clientY, window.innerHeight - 120),
                    conn,
                    tab,
                    target: { kind: "insert", tempId: insRow.tempId },
                  });
                }}
                className={`group transition ${
                  isInsertSelected
                    ? "bg-emerald-500/20"
                    : "bg-emerald-500/[0.08] hover:bg-emerald-500/[0.13]"
                }`}
              >
                <td
                  onClick={(e) => handleSelectTableRow(tab.id, insertKey, null, e)}
                  title="单击选中此新增行（按删除按钮或右键可移除）"
                  className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-emerald-500/30 px-1.5 py-1.5 text-center text-[9px] font-bold ${
                    isInsertSelected
                      ? "bg-emerald-500/25 text-emerald-300"
                      : "bg-panel text-emerald-400"
                  }`}
                >
                  NEW
                </td>
                {gridColumns.map((colName, cIdx) => {
                  const meta = colMetaMap.get(colName);
                  const hasDefault = columnHasAutoDefault(conn.kind, meta);
                  const canNull = meta?.nullable !== false;
                  const isBinaryCol = isBinarySqlType(meta?.dataType);
                  const field = insRow.fields[colName] ?? {
                    value: "",
                    isNull: canNull && !hasDefault,
                    useDefault: hasDefault,
                  };
                  const isEditingThis = Boolean(
                    activeCellInTab &&
                      activeCellInTab.kind === "insert" &&
                      activeCellInTab.tempId === insRow.tempId &&
                      activeCellInTab.colIndex === cIdx,
                  );

                  if (isEditingThis && activeCellInTab && activeCellInTab.kind === "insert") {
                    const isBool = isBooleanSqlType(meta?.dataType);
                    const isMultiline =
                      !isBool && activeCellInTab.value.includes("\n");

                    const moveInsertTabColumn = (delta: number) => {
                      const updatedRow: PendingInsertRowSpec = {
                        ...insRow,
                        fields: {
                          ...insRow.fields,
                          [colName]: {
                            value: activeCellInTab.value,
                            isNull: activeCellInTab.isNull,
                            useDefault: activeCellInTab.useDefault,
                          },
                        },
                      };
                      commitActiveInlineCell(activeCellInTab);
                      let nextIdx = cIdx + delta;
                      while (nextIdx >= 0 && nextIdx < gridColumns.length) {
                        const nextCol = gridColumns[nextIdx];
                        const nextMeta = colMetaMap.get(nextCol);
                        if (!isBinarySqlType(nextMeta?.dataType)) {
                          handleStartInsertCellEdit(
                            tab,
                            updatedRow,
                            nextIdx,
                            nextCol,
                            nextMeta,
                          );
                          return;
                        }
                        nextIdx += delta;
                      }
                    };

                    return (
                      <td
                        key={cIdx}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        className="min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent"
                      >
                        <div className="flex items-center gap-1">
                          {isBool ? (
                            <select
                              autoFocus
                              aria-label={`新增录入 ${colName}`}
                              value={
                                activeCellInTab.useDefault
                                  ? "__DEFAULT__"
                                  : activeCellInTab.isNull
                                    ? "__NULL__"
                                    : activeCellInTab.value.trim().toLowerCase() === "true"
                                      ? "true"
                                      : "false"
                              }
                              onChange={(e) => {
                                const v = e.target.value;
                                if (v === "__DEFAULT__") {
                                  setActiveInlineCell((cur) =>
                                    cur && cur.kind === "insert"
                                      ? { ...cur, useDefault: true, isNull: false, value: "" }
                                      : cur,
                                  );
                                } else if (v === "__NULL__") {
                                  setActiveInlineCell((cur) =>
                                    cur && cur.kind === "insert"
                                      ? { ...cur, useDefault: false, isNull: true, value: "" }
                                      : cur,
                                  );
                                } else {
                                  setActiveInlineCell((cur) =>
                                    cur && cur.kind === "insert"
                                      ? { ...cur, useDefault: false, isNull: false, value: v }
                                      : cur,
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
                                  moveInsertTabColumn(e.shiftKey ? -1 : 1);
                                }
                              }}
                              className="min-w-[88px] flex-1 rounded border border-accent/60 bg-panel px-1.5 py-0.5 font-mono text-xs text-slate-100 outline-none"
                            >
                              {hasDefault && <option value="__DEFAULT__">DEFAULT</option>}
                              <option value="true">TRUE</option>
                              <option value="false">FALSE</option>
                              {canNull && <option value="__NULL__">NULL</option>}
                            </select>
                          ) : isMultiline ? (
                            <textarea
                              autoFocus
                              rows={2}
                              aria-label={`新增录入 ${colName}`}
                              value={
                                activeCellInTab.isNull || activeCellInTab.useDefault
                                  ? ""
                                  : activeCellInTab.value
                              }
                              placeholder={
                                activeCellInTab.useDefault
                                  ? "DEFAULT（输入覆盖）"
                                  : activeCellInTab.isNull
                                    ? "NULL（输入赋值）"
                                    : "Ctrl+Enter 暂存"
                              }
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) =>
                                setActiveInlineCell((cur) =>
                                  cur && cur.kind === "insert"
                                    ? {
                                        ...cur,
                                        value: e.target.value,
                                        isNull: false,
                                        useDefault: false,
                                      }
                                    : cur,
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
                              aria-label={`新增录入 ${colName}`}
                              value={
                                activeCellInTab.isNull || activeCellInTab.useDefault
                                  ? ""
                                  : activeCellInTab.value
                              }
                              placeholder={
                                activeCellInTab.useDefault
                                  ? "DEFAULT（输入覆盖）"
                                  : activeCellInTab.isNull
                                    ? "NULL（输入赋值）"
                                    : `输入 ${colName}`
                              }
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) =>
                                setActiveInlineCell((cur) =>
                                  cur && cur.kind === "insert"
                                    ? {
                                        ...cur,
                                        value: e.target.value,
                                        isNull: false,
                                        useDefault: false,
                                      }
                                    : cur,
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
                                  moveInsertTabColumn(e.shiftKey ? -1 : 1);
                                }
                              }}
                              className="min-w-[96px] flex-1 rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                            />
                          )}
                          {!isBool && hasDefault && (
                            <button
                              type="button"
                              title="使用数据库默认值"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() =>
                                setActiveInlineCell((cur) =>
                                  cur && cur.kind === "insert"
                                    ? {
                                        ...cur,
                                        useDefault: !cur.useDefault,
                                        isNull: false,
                                      }
                                    : cur,
                                )
                              }
                              className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${
                                activeCellInTab.useDefault
                                  ? "border-accent/50 bg-accent-soft text-accent"
                                  : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                              }`}
                            >
                              DEF
                            </button>
                          )}
                          {!isBool && canNull && (
                            <button
                              type="button"
                              title="切换为 NULL"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() =>
                                setActiveInlineCell((cur) =>
                                  cur && cur.kind === "insert"
                                    ? { ...cur, isNull: !cur.isNull, useDefault: false }
                                    : cur,
                                )
                              }
                              className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${
                                activeCellInTab.isNull && !activeCellInTab.useDefault
                                  ? "border-amber-500/50 bg-amber-500/20 text-amber-400"
                                  : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                              }`}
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
                      key={cIdx}
                      onClick={(e) => {
                        handleSelectTableRow(tab.id, insertKey, null, e);
                        handleStartInsertCellEdit(tab, insRow, cIdx, colName, meta);
                      }}
                      title={
                        isBinaryCol
                          ? "二进制列暂不支持行内录入"
                          : "点击直接录入该字段值（Tab 切换下一列，右键可移除此行）"
                      }
                      className="max-w-xs cursor-text truncate whitespace-nowrap border-b border-r border-emerald-500/25 px-3 py-1.5"
                    >
                      {field.useDefault ? (
                        <span className="rounded bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent">
                          DEFAULT
                        </span>
                      ) : field.isNull ? (
                        <span className="rounded bg-elevated px-1.5 py-0.5 text-2xs italic text-slate-500">
                          NULL
                        </span>
                      ) : field.value === "" ? (
                        meta?.nullable === false ? (
                          <span className="text-2xs italic text-red-400/80">
                            必填，点击输入
                          </span>
                        ) : (
                          <span className="text-2xs italic text-slate-500">
                            &quot;&quot;
                          </span>
                        )
                      ) : (
                        <span className="font-medium text-emerald-300">{field.value}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
              );
            })}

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
                        onClick={() => void handleOpenInsertRow(conn, tab)}
                        className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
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
                    style={{ height: VIRTUAL_ROW_HEIGHT }}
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
                      className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-slate-800/70 px-2 py-1.5 text-center text-2xs ${
                        isRowSelected
                          ? "bg-accent-soft font-semibold text-accent"
                          : "bg-panel text-slate-500 group-hover:bg-elevated/90"
                      }`}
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
                    {row.map((cell, cIdx) => {
                      const colName = tab.result?.columns[cIdx] ?? "";
                      const meta = colMetaMap.get(colName);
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

                      if (isEditingThis && activeCellInTab && activeCellInTab.kind === "existing") {
                        const isBool = isBooleanSqlType(meta?.dataType);
                        const isMultiline =
                          !isBool && activeCellInTab.value.includes("\n");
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
                              handleStartInlineEdit(
                                tab,
                                rIdx,
                                nextIdx,
                                nextCol,
                                nextRaw,
                                nextMeta,
                              );
                              return;
                            }
                            nextIdx += delta;
                          }
                        };

                        return (
                          <td
                            key={cIdx}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                            className="min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent"
                          >
                            <div className="flex items-center gap-1">
                              {isBool ? (
                                <select
                                  autoFocus
                                  aria-label={`行内编辑 ${colName}`}
                                  value={
                                    activeCellInTab.isNull
                                      ? "__NULL__"
                                      : activeCellInTab.value.trim().toLowerCase() ===
                                          "true"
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
                                      cur
                                        ? { ...cur, value: e.target.value, isNull: false }
                                        : cur,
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
                                      cur
                                        ? { ...cur, value: e.target.value, isNull: false }
                                        : cur,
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
                                  className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${
                                    activeCellInTab.isNull
                                      ? "border-amber-500/50 bg-amber-500/20 text-amber-400"
                                      : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                                  }`}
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
                          key={cIdx}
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
                                  : `${displayText}（单击选中行 · 双击直接修改 · 右键更多操作）`
                          }
                          className={`relative max-w-xs cursor-pointer truncate whitespace-nowrap border-b border-r border-slate-800/70 px-3 py-1.5 ${
                            isModified
                              ? "bg-amber-500/15 ring-1 ring-inset ring-amber-500/45"
                              : ""
                          }`}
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
                                isModified
                                  ? "font-medium text-amber-200"
                                  : "text-slate-100"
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
  );
}
