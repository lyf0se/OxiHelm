import { useEffect, useState } from "react";
import { Filter, Hash, Settings2 } from "lucide-react";
import { inferColumnType } from "./helpers";
import {
  DEFAULT_COLUMN_WIDTH,
  clampColumnWidth,
  columnCellStyle,
} from "./gridLayout";
import { computeColumnStats, formatNullRate } from "./gridStats";
import type { GridDisplayColumn } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { ColumnFilterState } from "./types";
import type { DbPreferences } from "../../lib/theme";
import type { DbColumnMeta } from "../../types/oxihelm";
import type { Dispatch, MouseEvent as ReactMouseEvent, SetStateAction } from "react";

/**
 * 表数据网格表头：排序、列筛选入口、列宽拖拽、列序拖拽/菜单调整、列冻结与字段统计（当前页）。
 */
export interface GridHeaderRowProps {
  tab: TableViewerTab;
  displayColumns: GridDisplayColumn[];
  colMetaMap: Map<string, DbColumnMeta>;
  dbPrefs: DbPreferences;
  tabColFilters: Record<string, string[]>;
  rows: unknown[][];
  handleSortByColumn: (tab: TableViewerTab, colName: string) => void;
  setActiveColFilter: Dispatch<SetStateAction<ColumnFilterState | null>>;
  onResizeColumn: (col: string, width: number) => void;
  onMoveColumnBy: (col: string, delta: number) => void;
  onMoveColumnTo: (from: string, to: string) => void;
  onToggleFreeze: (col: string) => void;
  onResetColumnWidth: (col: string) => void;
}

export function GridHeaderRow({
  tab,
  displayColumns,
  colMetaMap,
  dbPrefs,
  tabColFilters,
  rows,
  handleSortByColumn,
  setActiveColFilter,
  onResizeColumn,
  onMoveColumnBy,
  onMoveColumnTo,
  onToggleFreeze,
  onResetColumnWidth,
}: GridHeaderRowProps) {
  const [openMenuCol, setOpenMenuCol] = useState<string | null>(null);
  const [dragCol, setDragCol] = useState<string | null>(null);
  const [dropTargetCol, setDropTargetCol] = useState<string | null>(null);

  // 菜单打开时点击任意外部区域或按 Esc 关闭
  useEffect(() => {
    if (!openMenuCol) return;
    const onMouseDown = () => setOpenMenuCol(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuCol(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuCol]);

  const startResize = (
    e: ReactMouseEvent<HTMLElement>,
    col: string,
    startWidth: number,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const onMove = (ev: MouseEvent) => {
      onResizeColumn(col, clampColumnWidth(startWidth + (ev.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <thead className="sticky top-0 z-20 bg-elevated text-2xs text-slate-200">
      <tr>
        <th className="sticky left-0 z-30 w-[44px] min-w-[44px] max-w-[44px] border-b border-r border-slate-800 bg-elevated px-2 py-2 text-center text-slate-500">
          #
        </th>
        {displayColumns.map((dcol, pos) => {
          const col = dcol.name;
          const meta = colMetaMap.get(col);
          const typeLabel = meta?.dataType || inferColumnType(rows, dcol.sourceIndex);
          const hasColFilter = (tabColFilters[col]?.length ?? 0) > 0;
          const menuOpen = openMenuCol === col;
          const stats = menuOpen ? computeColumnStats(rows, dcol.sourceIndex) : null;
          return (
            <th
              key={col}
              data-col-name={col}
              data-frozen={dcol.frozen ? "true" : undefined}
              style={columnCellStyle(dcol)}
              onClick={() => handleSortByColumn(tab, col)}
              onDragOver={(e) => {
                if (!dragCol || dragCol === col) return;
                e.preventDefault();
                e.stopPropagation();
                setDropTargetCol(col);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (dragCol && dragCol !== col) {
                  onMoveColumnTo(dragCol, col);
                }
                setDragCol(null);
                setDropTargetCol(null);
              }}
              title={`${col} (${typeLabel})，点击切换升/降序`}
              className={`relative cursor-pointer select-none whitespace-nowrap border-b border-r border-slate-800 bg-elevated px-3 py-2 font-semibold hover:bg-panel/80 ${
                dcol.frozen ? "sticky z-30" : ""
              } ${dropTargetCol === col ? "ring-1 ring-inset ring-accent" : ""}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col leading-tight">
                  <span className="inline-flex items-center gap-1">
                    <span
                      draggable
                      aria-label={`拖拽调整列顺序 ${col}`}
                      title="拖拽调整列顺序"
                      onDragStart={(e) => {
                        e.stopPropagation();
                        setDragCol(col);
                        e.dataTransfer?.setData?.("text/plain", col);
                      }}
                      onDragEnd={() => {
                        setDragCol(null);
                        setDropTargetCol(null);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="cursor-grab select-none px-0.5 font-mono text-slate-500 hover:text-slate-200"
                    >
                      ⋮⋮
                    </span>
                    {meta?.isPrimaryKey && (
                      <Hash className="h-3 w-3 shrink-0 text-amber-400" />
                    )}
                    <span className="truncate">{col}</span>
                  </span>
                  {dbPrefs.showColumnTypes && (
                    <span className="mt-0.5 text-2xs font-normal text-slate-500">
                      {typeLabel}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`筛选列 ${col}`}
                    title={`按当前页 ${col} 列值快速筛选`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveColFilter((prev) =>
                        prev && prev.tabId === tab.id && prev.colName === col
                          ? null
                          : {
                              tabId: tab.id,
                              colName: col,
                              colIndex: dcol.sourceIndex,
                              search: "",
                            },
                      );
                    }}
                    className={`mt-0.5 shrink-0 rounded p-0.5 transition-colors ${hasColFilter ? "bg-accent-soft text-accent" : "text-slate-500 hover:bg-panel hover:text-slate-200"}`}
                  >
                    <Filter className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`列设置 ${col}`}
                    aria-expanded={menuOpen}
                    title="列设置：冻结 / 移动 / 列宽 / 字段统计"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenuCol((cur) => (cur === col ? null : col));
                    }}
                    className={`mt-0.5 shrink-0 rounded p-0.5 transition-colors ${menuOpen ? "bg-accent-soft text-accent" : "text-slate-500 hover:bg-panel hover:text-slate-200"}`}
                  >
                    <Settings2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
              <span
                role="separator"
                aria-orientation="vertical"
                aria-label={`调整列宽 ${col}`}
                title="拖拽调整列宽"
                onMouseDown={(e) =>
                  startResize(e, col, dcol.width ?? DEFAULT_COLUMN_WIDTH)
                }
                onClick={(e) => e.stopPropagation()}
                className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize select-none hover:bg-accent/50"
              />
              {menuOpen && stats && (
                <div
                  role="menu"
                  aria-label={`列菜单 ${col}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  className="absolute left-0 top-full z-40 mt-1 w-60 rounded-xl border border-slate-700 bg-surface p-1.5 text-left text-2xs font-normal text-slate-200 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onToggleFreeze(col);
                      setOpenMenuCol(null);
                    }}
                    className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left hover:bg-elevated"
                  >
                    <span>{dcol.frozen ? "取消冻结列" : "冻结此列"}</span>
                    <span className="text-slate-500">{dcol.frozen ? "已冻结" : "固定在左侧"}</span>
                  </button>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      role="menuitem"
                      disabled={pos === 0}
                      onClick={() => {
                        onMoveColumnBy(col, -1);
                        setOpenMenuCol(null);
                      }}
                      className="flex-1 rounded-md px-2 py-1 text-left hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      左移
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={pos === displayColumns.length - 1}
                      onClick={() => {
                        onMoveColumnBy(col, 1);
                        setOpenMenuCol(null);
                      }}
                      className="flex-1 rounded-md px-2 py-1 text-left hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      右移
                    </button>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onResetColumnWidth(col);
                      setOpenMenuCol(null);
                    }}
                    className="flex w-full items-center rounded-md px-2 py-1 text-left hover:bg-elevated"
                  >
                    重置列宽
                  </button>
                  <div
                    data-column-stats={col}
                    className="mt-1 space-y-0.5 border-t border-slate-800 px-2 pt-1.5 text-slate-300"
                  >
                    <div className="font-semibold text-slate-200">字段统计（当前页）</div>
                    <div>
                      非空 {stats.nonNull} / {stats.total}
                    </div>
                    <div>
                      空值 {stats.nullCount}（空值率 {formatNullRate(stats.nullRate)}）
                    </div>
                    <div>唯一数 {stats.uniqueCount}</div>
                    <div className="truncate" title={stats.min ?? ""}>
                      最小 {stats.min ?? "—"}
                    </div>
                    <div className="truncate" title={stats.max ?? ""}>
                      最大 {stats.max ?? "—"}
                    </div>
                  </div>
                </div>
              )}
            </th>
          );
        })}
      </tr>
    </thead>
  );
}
