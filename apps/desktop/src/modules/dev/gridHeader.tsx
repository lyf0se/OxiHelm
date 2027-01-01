import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Filter, Hash, Settings2 } from "lucide-react";
import { inferColumnType } from "./helpers";
import {
  DEFAULT_COLUMN_WIDTH,
  clampColumnWidth,
  columnCellStyle,
  computeFloatingMenuPosition,
} from "./gridLayout";
import { computeColumnStats, formatNullRate } from "./gridStats";
import type { FloatingMenuAnchor, FloatingMenuPosition, GridDisplayColumn } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { ColumnFilterState } from "./types";
import type { DbPreferences } from "../../lib/theme";
import type { DbColumnMeta } from "../../types/oxihelm";
import type {
  Dispatch,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  SetStateAction,
} from "react";

/** 列菜单固定宽度（px，与样式 width 对齐）。 */
const COLUMN_MENU_WIDTH = 240;
/** 首帧无法测量真实高度时的保守估算（px），用于决定向上/向下翻转。 */
const COLUMN_MENU_ESTIMATED_HEIGHT = 300;

interface OpenColumnMenu {
  col: string;
  anchor: FloatingMenuAnchor;
  position: FloatingMenuPosition;
}

function currentViewport(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1024, height: 768 };
  return { width: window.innerWidth, height: window.innerHeight };
}

function computeMenuPosition(anchor: FloatingMenuAnchor, measuredHeight: number): FloatingMenuPosition {
  const height = measuredHeight > 0 ? measuredHeight : COLUMN_MENU_ESTIMATED_HEIGHT;
  return computeFloatingMenuPosition(anchor, currentViewport(), {
    width: COLUMN_MENU_WIDTH,
    height,
  });
}

/**
 * 表数据网格表头：排序、列筛选入口、列宽拖拽（鼠标 / Pointer Events）、列序拖拽（HTML5 DnD 与 Pointer）、
 * 列菜单（fixed 视口定位防裁切）、列冻结与字段统计（当前页）。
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
  const [openMenu, setOpenMenu] = useState<OpenColumnMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // HTML5 拖放重排（桌面鼠标原生 DnD 兼容路径）
  const [dragCol, setDragCol] = useState<string | null>(null);
  // Pointer Events 重排（鼠标 / 触摸统一路径）
  const [pointerDragCol, setPointerDragCol] = useState<string | null>(null);
  const pointerDragRef = useRef<string | null>(null);
  const [dropTargetCol, setDropTargetCol] = useState<string | null>(null);
  // 最近一次 pointerdown 已接管手势时，忽略浏览器随后派发的兼容 mousedown，避免重复起拖
  const pointerGestureRef = useRef(false);
  // 重排落点后浏览器可能派发一次 click，需吞掉以免误触排序
  const suppressClickRef = useRef(false);
  // 统一注册 window 级移动/抬起监听，组件卸载时清理未完成手势
  const gestureCleanupRef = useRef<(() => void) | null>(null);
  const openMenuCol = openMenu?.col ?? null;

  useEffect(
    () => () => {
      gestureCleanupRef.current?.();
      gestureCleanupRef.current = null;
    },
    [],
  );

  // 菜单打开时：外部点击 / Esc / 任意滚动（含滚动容器捕获阶段）/ 窗口尺寸变化均关闭
  useEffect(() => {
    if (!openMenuCol) return;
    const close = () => setOpenMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onScrollOrResize = () => close();
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [openMenuCol]);

  // 菜单挂载后按真实高度二次校正翻转方向（jsdom 测不到高度时保留估算值）
  useLayoutEffect(() => {
    if (!openMenu) return;
    const el = menuRef.current;
    if (!el) return;
    const measured = el.getBoundingClientRect().height || el.offsetHeight || 0;
    if (measured <= 0) return;
    const next = computeMenuPosition(openMenu.anchor, measured);
    if (
      next.left !== openMenu.position.left ||
      next.top !== openMenu.position.top ||
      next.placement !== openMenu.position.placement
    ) {
      setOpenMenu({ ...openMenu, position: next });
    }
  }, [openMenu]);

  const toggleColumnMenu = (e: ReactMouseEvent<HTMLButtonElement>, col: string) => {
    e.stopPropagation();
    if (openMenu?.col === col) {
      setOpenMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const anchor: FloatingMenuAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom };
    setOpenMenu({ col, anchor, position: computeMenuPosition(anchor, 0) });
  };

  const beginResize = (
    col: string,
    startWidth: number,
    startX: number,
    usePointerEvents: boolean,
  ) => {
    gestureCleanupRef.current?.();
    const applyWidth = (clientX: number) => {
      onResizeColumn(col, clampColumnWidth(startWidth + (clientX - startX)));
    };
    if (usePointerEvents) {
      const onPointerMove = (ev: PointerEvent) => applyWidth(ev.clientX);
      const onEnd = () => {
        pointerGestureRef.current = false;
        gestureCleanupRef.current = null;
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
      };
      gestureCleanupRef.current = onEnd;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      return;
    }
    const onMouseMove = (ev: MouseEvent) => applyWidth(ev.clientX);
    const onUp = () => {
      gestureCleanupRef.current = null;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onUp);
    };
    gestureCleanupRef.current = onUp;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onUp);
  };

  const startResizeMouse = (
    e: ReactMouseEvent<HTMLElement>,
    col: string,
    startWidth: number,
  ) => {
    if (pointerGestureRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    beginResize(col, startWidth, e.clientX, false);
  };

  const startResizePointer = (
    e: ReactPointerEvent<HTMLElement>,
    col: string,
    startWidth: number,
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    pointerGestureRef.current = true;
    beginResize(col, startWidth, e.clientX, true);
  };

  const finishPointerReorder = (commit: boolean, targetCol: string | null) => {
    const from = pointerDragRef.current;
    pointerDragRef.current = null;
    pointerGestureRef.current = false;
    gestureCleanupRef.current?.();
    gestureCleanupRef.current = null;
    setPointerDragCol(null);
    setDropTargetCol(null);
    if (commit && from && targetCol && from !== targetCol) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      onMoveColumnTo(from, targetCol);
    }
  };

  const beginPointerReorder = (e: ReactPointerEvent<HTMLElement>, col: string) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.pointerType === "touch") {
      // 触摸指针默认隐式捕获到起始元素，释放后 pointermove/up 才能命中其它表头列
      try {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      } catch {
        // 运行环境不支持指针捕获时忽略，仍依赖 window 级 pointerup 取消
      }
    }
    e.preventDefault();
    e.stopPropagation();
    gestureCleanupRef.current?.();
    pointerGestureRef.current = true;
    pointerDragRef.current = col;
    setPointerDragCol(col);
    setDropTargetCol(null);
    setOpenMenu(null);
    const cancel = () => {
      if (pointerDragRef.current === null) return;
      finishPointerReorder(false, null);
    };
    gestureCleanupRef.current = cancel;
    window.addEventListener("pointerup", cancel);
    window.addEventListener("pointercancel", cancel);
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
          const pointerDragging = pointerDragCol !== null;
          const isDropTarget = dropTargetCol === col && (pointerDragging || dragCol !== null);
          return (
            <th
              key={col}
              data-col-name={col}
              data-frozen={dcol.frozen ? "true" : undefined}
              data-pointer-dragging={pointerDragCol === col ? "true" : undefined}
              style={columnCellStyle(dcol)}
              onClick={() => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                handleSortByColumn(tab, col);
              }}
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
              onPointerEnter={() => {
                if (pointerDragRef.current && pointerDragRef.current !== col) {
                  setDropTargetCol(col);
                }
              }}
              onPointerMove={(e) => {
                if (!pointerDragRef.current || pointerDragRef.current === col) return;
                e.stopPropagation();
                if (dropTargetCol !== col) setDropTargetCol(col);
              }}
              onPointerUp={(e) => {
                if (!pointerDragRef.current) return;
                e.preventDefault();
                e.stopPropagation();
                finishPointerReorder(true, pointerDragRef.current === col ? null : col);
              }}
              title={`${col} (${typeLabel})，点击切换升/降序`}
              className={`relative cursor-pointer select-none whitespace-nowrap border-b border-r border-slate-800 bg-elevated px-3 py-2 font-semibold hover:bg-panel/80 ${
                dcol.frozen ? "sticky z-30" : ""
              } ${isDropTarget ? "ring-1 ring-inset ring-accent" : ""}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col leading-tight">
                  <span className="inline-flex items-center gap-1">
                    <span
                      draggable
                      aria-label={`拖拽调整列顺序 ${col}`}
                      title="拖拽调整列顺序（支持鼠标与触摸）"
                      onPointerDown={(e) => beginPointerReorder(e, col)}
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
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    title="列设置：冻结 / 移动 / 列宽 / 字段统计"
                    onClick={(e) => toggleColumnMenu(e, col)}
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
                onPointerDown={(e) =>
                  startResizePointer(e, col, dcol.width ?? DEFAULT_COLUMN_WIDTH)
                }
                onMouseDown={(e) =>
                  startResizeMouse(e, col, dcol.width ?? DEFAULT_COLUMN_WIDTH)
                }
                onClick={(e) => e.stopPropagation()}
                className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize select-none hover:bg-accent/50"
              />
              {menuOpen && stats && openMenu && (
                <div
                  ref={menuRef}
                  role="menu"
                  aria-label={`列菜单 ${col}`}
                  data-placement={openMenu.position.placement}
                  style={{
                    left: openMenu.position.left,
                    top: openMenu.position.top,
                    width: COLUMN_MENU_WIDTH,
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  className="fixed z-50 rounded-xl border border-slate-700 bg-surface p-1.5 text-left text-2xs font-normal text-slate-200 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onToggleFreeze(col);
                      setOpenMenu(null);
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
                        setOpenMenu(null);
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
                        setOpenMenu(null);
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
                      setOpenMenu(null);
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
