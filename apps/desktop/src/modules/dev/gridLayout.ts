import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";

/**
 * 数据网格布局纯函数与轻量状态：
 * - 行密度（紧凑/标准/舒适）全局偏好存储；
 * - 列宽拖拽（clamp）、列序调整、列冻结与左侧偏移计算；
 * - 虚拟滚动窗口计算（跟随行密度与自适应视口高度）；
 * - 按连接/库/表持久化列布局到 localStorage。
 */

export type GridRowDensity = "compact" | "standard" | "comfortable";

export interface GridRowDensityOption {
  id: GridRowDensity;
  label: string;
  height: number;
}

export const GRID_ROW_DENSITIES: readonly GridRowDensityOption[] = [
  { id: "compact", label: "紧凑", height: 26 },
  { id: "standard", label: "标准", height: 34 },
  { id: "comfortable", label: "舒适", height: 44 },
];

export const DEFAULT_GRID_DENSITY: GridRowDensity = "standard";

const DENSITY_STORAGE_KEY = "oxihelm.gridRowDensity.v1";

let densityCache: GridRowDensity | null = null;
const densityListeners = new Set<() => void>();

function readStoredDensity(): GridRowDensity {
  if (typeof localStorage === "undefined") return DEFAULT_GRID_DENSITY;
  try {
    const raw = localStorage.getItem(DENSITY_STORAGE_KEY);
    return GRID_ROW_DENSITIES.some((d) => d.id === raw)
      ? (raw as GridRowDensity)
      : DEFAULT_GRID_DENSITY;
  } catch {
    return DEFAULT_GRID_DENSITY;
  }
}

/** 读取当前行密度（带内存缓存，避免每次渲染访问 localStorage）。 */
export function getGridDensity(): GridRowDensity {
  if (densityCache === null) densityCache = readStoredDensity();
  return densityCache;
}

/** 更新行密度并通知所有订阅组件（同时写入 localStorage 尽力持久化）。 */
export function setGridDensity(next: GridRowDensity): void {
  densityCache = next;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DENSITY_STORAGE_KEY, next);
    } catch {
      // 存储不可用（隐私模式/配额）时仅保留内存态，不影响网格渲染
    }
  }
  for (const listener of densityListeners) listener();
}

function subscribeDensity(listener: () => void): () => void {
  densityListeners.add(listener);
  return () => {
    densityListeners.delete(listener);
  };
}

/** 订阅全局行密度偏好的 Hook（数据网格与分页栏共享同一份状态）。 */
export function useGridDensity(): GridRowDensity {
  return useSyncExternalStore(subscribeDensity, getGridDensity, getGridDensity);
}

/** 将行密度映射为行高像素值。 */
export function rowHeightForDensity(density: GridRowDensity): number {
  return GRID_ROW_DENSITIES.find((d) => d.id === density)?.height ?? 34;
}

/** 将行密度映射为数据单元格的纵向内边距类，避免固定行高下文本被裁切。 */
export function cellPaddingClassForDensity(density: GridRowDensity): string {
  if (density === "compact") return "py-0.5";
  if (density === "comfortable") return "py-2.5";
  return "py-1.5";
}

export const ROW_NUMBER_COLUMN_WIDTH = 44;
export const DEFAULT_COLUMN_WIDTH = 140;
export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 800;

export interface GridColumnLayout {
  /** 展示顺序的列名（规范化后必然覆盖全部当前列）。 */
  order: string[];
  /** 显式设置的列宽（px）。 */
  widths: Record<string, number>;
  /** 冻结列（按展示顺序排列）。 */
  frozen: string[];
}

export interface GridDisplayColumn {
  name: string;
  /** 该列在原始 `gridColumns` / 行数组中的下标。 */
  sourceIndex: number;
  /** 生效宽度；未设置且未冻结时为 null（由浏览器自适应）。 */
  width: number | null;
  frozen: boolean;
  /** 冻结列的 sticky left 偏移（px）；非冻结列为 null。 */
  left: number | null;
}

export const EMPTY_GRID_LAYOUT: GridColumnLayout = { order: [], widths: {}, frozen: [] };

export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_COLUMN_WIDTH;
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width)));
}

/**
 * 冻结列始终排在展示顺序最前（“固定在左侧”）：保持冻结列彼此顺序与非冻结列彼此顺序不变。
 * 这样冻结列的 sticky left 偏移才能从行号列之后连续累加，不会与未冻结列交叠错位。
 */
export function partitionFrozenFirst(order: string[], frozen: string[]): string[] {
  const frozenSet = new Set(frozen);
  return [
    ...order.filter((col) => frozenSet.has(col)),
    ...order.filter((col) => !frozenSet.has(col)),
  ];
}

/** 将任意历史布局规范化到当前列集合：丢弃已消失列、补齐新列、限幅列宽并保持冻结顺序。 */
export function normalizeColumnLayout(
  layout: GridColumnLayout,
  columns: string[],
): GridColumnLayout {
  const known = new Set(columns);
  const seen = new Set<string>();
  const order: string[] = [];
  for (const col of [...layout.order, ...columns]) {
    if (known.has(col) && !seen.has(col)) {
      seen.add(col);
      order.push(col);
    }
  }
  const frozenSet = new Set(layout.frozen);
  const frozen = order.filter((col) => frozenSet.has(col));
  const displayOrder = partitionFrozenFirst(order, frozen);
  const widths: Record<string, number> = {};
  for (const col of displayOrder) {
    const width = layout.widths[col];
    if (typeof width === "number" && Number.isFinite(width)) {
      widths[col] = clampColumnWidth(width);
    }
  }
  return { order: displayOrder, widths, frozen };
}

/** 依据布局计算展示列（含源列下标、生效宽度与冻结列 sticky 偏移）。 */
export function buildDisplayColumns(
  columns: string[],
  layout: GridColumnLayout,
): GridDisplayColumn[] {
  const norm = normalizeColumnLayout(layout, columns);
  const frozenSet = new Set(norm.frozen);
  let frozenLeft = ROW_NUMBER_COLUMN_WIDTH;
  return norm.order.map((name) => {
    const frozen = frozenSet.has(name);
    const explicit = norm.widths[name];
    const width = explicit ?? (frozen ? DEFAULT_COLUMN_WIDTH : null);
    let left: number | null = null;
    if (frozen) {
      left = frozenLeft;
      frozenLeft += width ?? DEFAULT_COLUMN_WIDTH;
    }
    return { name, sourceIndex: columns.indexOf(name), width, frozen, left };
  });
}

/** 生成数据列单元格/表头的内联布局样式（显式列宽 + 冻结列 sticky left 偏移）。 */
export function columnCellStyle(column: GridDisplayColumn): CSSProperties {
  const style: CSSProperties = {};
  if (column.width !== null) {
    style.width = column.width;
    style.minWidth = column.width;
    style.maxWidth = column.width;
  }
  if (column.left !== null) {
    style.left = column.left;
  }
  return style;
}

/** 将 `from` 列拖拽到 `to` 列的位置（插入式重排）。 */
export function reorderColumnTo(
  columns: string[],
  layout: GridColumnLayout,
  from: string,
  to: string,
): GridColumnLayout {
  const norm = normalizeColumnLayout(layout, columns);
  const fromIdx = norm.order.indexOf(from);
  const toIdx = norm.order.indexOf(to);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return norm;
  const order = [...norm.order];
  const [moved] = order.splice(fromIdx, 1);
  order.splice(toIdx, 0, moved);
  return { ...norm, order: partitionFrozenFirst(order, norm.frozen) };
}

/** 按位移调整列顺序（左移 -1 / 右移 +1），供列菜单键盘友好操作使用。 */
export function moveColumnBy(
  columns: string[],
  layout: GridColumnLayout,
  col: string,
  delta: number,
): GridColumnLayout {
  const norm = normalizeColumnLayout(layout, columns);
  const idx = norm.order.indexOf(col);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= norm.order.length) return norm;
  const order = [...norm.order];
  const [moved] = order.splice(idx, 1);
  order.splice(targetIdx, 0, moved);
  return { ...norm, order: partitionFrozenFirst(order, norm.frozen) };
}

/** 切换某列的冻结状态；新冻结列移到冻结区末尾（仍位于所有未冻结列之前）。 */
export function toggleFrozenColumn(layout: GridColumnLayout, col: string): GridColumnLayout {
  const frozen = layout.frozen.includes(col)
    ? layout.frozen.filter((c) => c !== col)
    : [...layout.frozen, col];
  return { ...layout, order: partitionFrozenFirst(layout.order, frozen), frozen };
}

/** 设置列宽（自动 clamp 到合法区间）。 */
export function setColumnWidth(
  columns: string[],
  layout: GridColumnLayout,
  col: string,
  width: number,
): GridColumnLayout {
  const norm = normalizeColumnLayout(layout, columns);
  if (!columns.includes(col)) return norm;
  return { ...norm, widths: { ...norm.widths, [col]: clampColumnWidth(width) } };
}

/** 清除单列的显式列宽，恢复自适应宽度。 */
export function clearColumnWidth(
  columns: string[],
  layout: GridColumnLayout,
  col: string,
): GridColumnLayout {
  const norm = normalizeColumnLayout(layout, columns);
  if (!(col in norm.widths)) return norm;
  const widths = { ...norm.widths };
  delete widths[col];
  return { ...norm, widths };
}

const LAYOUT_STORAGE_PREFIX = "oxihelm.gridColumnLayout.v1";

/** 生成按 连接/库/表 隔离的列布局持久化键。 */
export function gridLayoutStorageKey(
  connId: string,
  database: string,
  tableName: string,
): string {
  return `${LAYOUT_STORAGE_PREFIX}::${connId}::${database}::${tableName}`;
}

/** 解析历史持久化的列布局 JSON（非法输入返回 null，绝不抛出）。 */
export function parseStoredColumnLayout(raw: string | null): GridColumnLayout | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const order = Array.isArray(record.order)
      ? record.order.filter((item): item is string => typeof item === "string")
      : [];
    const frozen = Array.isArray(record.frozen)
      ? record.frozen.filter((item): item is string => typeof item === "string")
      : [];
    const widths: Record<string, number> = {};
    if (record.widths && typeof record.widths === "object") {
      for (const [col, width] of Object.entries(record.widths as Record<string, unknown>)) {
        if (typeof width === "number" && Number.isFinite(width)) {
          widths[col] = clampColumnWidth(width);
        }
      }
    }
    return { order, widths, frozen };
  } catch {
    return null;
  }
}

export function loadStoredColumnLayout(key: string): GridColumnLayout {
  if (typeof localStorage === "undefined") return EMPTY_GRID_LAYOUT;
  try {
    return parseStoredColumnLayout(localStorage.getItem(key)) ?? EMPTY_GRID_LAYOUT;
  } catch {
    return EMPTY_GRID_LAYOUT;
  }
}

export function saveStoredColumnLayout(key: string, layout: GridColumnLayout): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // 存储不可用时仅保留内存态
  }
}

export interface GridColumnLayoutController {
  layout: GridColumnLayout;
  displayColumns: GridDisplayColumn[];
  resizeColumn: (col: string, width: number) => void;
  moveColumnBy: (col: string, delta: number) => void;
  moveColumnTo: (from: string, to: string) => void;
  toggleFreeze: (col: string) => void;
  resetColumnWidth: (col: string) => void;
  resetLayout: () => void;
}

/** 表维度列布局状态 Hook：切换表时自动载入对应持久化布局，变更即时写回。 */
export function useGridColumnLayout(
  connId: string,
  database: string,
  tableName: string,
  columns: string[],
): GridColumnLayoutController {
  const storageKey = gridLayoutStorageKey(connId, database, tableName);
  const [state, setState] = useState<{ key: string; layout: GridColumnLayout }>(() => ({
    key: storageKey,
    layout: normalizeColumnLayout(loadStoredColumnLayout(storageKey), columns),
  }));

  const baseLayout = useMemo(
    () =>
      normalizeColumnLayout(
        state.key === storageKey ? state.layout : loadStoredColumnLayout(storageKey),
        columns,
      ),
    [state, storageKey, columns],
  );

  const displayColumns = useMemo(
    () => buildDisplayColumns(columns, baseLayout),
    [columns, baseLayout],
  );

  const update = useCallback(
    (updater: (layout: GridColumnLayout) => GridColumnLayout) => {
      setState((prev) => {
        const base = normalizeColumnLayout(
          prev.key === storageKey ? prev.layout : loadStoredColumnLayout(storageKey),
          columns,
        );
        const next = normalizeColumnLayout(updater(base), columns);
        saveStoredColumnLayout(storageKey, next);
        return { key: storageKey, layout: next };
      });
    },
    [storageKey, columns],
  );

  return {
    layout: baseLayout,
    displayColumns,
    resizeColumn: (col, width) => update((l) => setColumnWidth(columns, l, col, width)),
    moveColumnBy: (col, delta) => update((l) => moveColumnBy(columns, l, col, delta)),
    moveColumnTo: (from, to) => update((l) => reorderColumnTo(columns, l, from, to)),
    toggleFreeze: (col) => update((l) => toggleFrozenColumn(l, col)),
    resetColumnWidth: (col) => update((l) => clearColumnWidth(columns, l, col)),
    resetLayout: () => update(() => EMPTY_GRID_LAYOUT),
  };
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
}

/** 计算虚拟滚动窗口：仅挂载可视区与上下缓冲行，上下用 spacer 撑起滚动高度。 */
export function computeVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  headerHeight: number,
  overscan: number,
): VirtualWindow {
  const safeRowHeight = Math.max(1, rowHeight);
  const safeViewport = Math.max(safeRowHeight, viewportHeight);
  const startIndex = Math.max(
    0,
    Math.min(
      totalRows,
      Math.floor(Math.max(0, scrollTop - headerHeight) / safeRowHeight) - overscan,
    ),
  );
  const endIndex = Math.max(
    startIndex,
    Math.min(
      totalRows,
      Math.ceil((scrollTop + safeViewport) / safeRowHeight) + overscan,
    ),
  );
  return {
    startIndex,
    endIndex,
    topSpacerHeight: startIndex * safeRowHeight,
    bottomSpacerHeight: (totalRows - endIndex) * safeRowHeight,
  };
}

/** 虚拟滚动可滚动到的最底部位置（行数收缩时用于夹紧 scrollTop）。 */
export function maxVirtualScrollTop(
  totalRows: number,
  viewportHeight: number,
  rowHeight: number,
  headerHeight: number,
): number {
  return Math.max(0, headerHeight + totalRows * rowHeight - viewportHeight);
}

/**
 * 把原始结果行下标（选中键 / 活动单元格使用 rIdx）映射为过滤后 `indexedRows` 中的布局位置；
 * 列筛选开启时二者不再相等，自动滚动必须使用本函数返回值。
 */
export function resolveFilteredRowPosition(
  indexedRows: ReadonlyArray<{ rIdx: number }>,
  originalRowIndex: number | null,
): number {
  if (originalRowIndex === null) return -1;
  return indexedRows.findIndex((item) => item.rIdx === originalRowIndex);
}

/** 浮动菜单锚点（触发按钮的视口坐标）。 */
export interface FloatingMenuAnchor {
  left: number;
  top: number;
  bottom: number;
}

export interface FloatingMenuSize {
  width: number;
  height: number;
}

export interface FloatingMenuViewport {
  width: number;
  height: number;
}

export interface FloatingMenuPosition {
  left: number;
  top: number;
  placement: "below" | "above";
}

export const FLOATING_MENU_MARGIN = 8;
export const FLOATING_MENU_GAP = 4;

/**
 * 计算 `position: fixed` 浮动菜单的视口坐标：默认贴在锚点下方，底部空间不足时向上翻转，
 * 左右/上下均夹紧在视口安全边距内，避免被滚动容器（overflow-auto）裁切或溢出视口。
 */
export function computeFloatingMenuPosition(
  anchor: FloatingMenuAnchor,
  viewport: FloatingMenuViewport,
  menu: FloatingMenuSize,
  margin = FLOATING_MENU_MARGIN,
  gap = FLOATING_MENU_GAP,
): FloatingMenuPosition {
  const safeWidth = Math.max(0, viewport.width);
  const safeHeight = Math.max(0, viewport.height);
  const menuWidth = Math.max(0, menu.width);
  const menuHeight = Math.max(0, menu.height);
  const maxLeft = Math.max(margin, safeWidth - margin - menuWidth);
  const left = Math.min(Math.max(margin, anchor.left), maxLeft);

  const belowTop = anchor.bottom + gap;
  const aboveTop = anchor.top - gap - menuHeight;
  const fitsBelow = belowTop + menuHeight <= safeHeight - margin;
  const fitsAbove = aboveTop >= margin;
  let top: number;
  let placement: "below" | "above";
  if (fitsBelow || !fitsAbove) {
    const maxTop = Math.max(margin, safeHeight - margin - menuHeight);
    top = Math.min(Math.max(margin, belowTop), maxTop);
    placement = "below";
  } else {
    const maxTop = Math.max(margin, safeHeight - margin - menuHeight);
    top = Math.min(Math.max(margin, aboveTop), maxTop);
    placement = "above";
  }
  return { left: Math.round(left), top: Math.round(top), placement };
}
