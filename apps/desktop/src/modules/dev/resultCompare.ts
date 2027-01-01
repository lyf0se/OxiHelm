/**
 * 多结果集对比纯函数：按行序或指定键列对齐两个结果集，输出列并集、逐单元格差异与汇总统计。
 *
 * 单元格比较使用稳定序列化（对象键排序），避免 `{"a":1,"b":2}` 与 `{"b":2,"a":1}` 被误判为不同。
 */

export interface ResultSetInput {
  columns: string[];
  rows: unknown[][];
}

export interface CompareCell {
  column: string;
  left: unknown;
  right: unknown;
  changed: boolean;
}

export type CompareRowStatus = "same" | "changed" | "added" | "removed";

export interface CompareRow {
  /** 行标识：按行序模式为行号（从 1 开始），按键列模式为键值展示文本。 */
  key: string;
  status: CompareRowStatus;
  cells: CompareCell[];
}

export interface CompareSummary {
  leftRows: number;
  rightRows: number;
  sameRows: number;
  changedRows: number;
  addedRows: number;
  removedRows: number;
  changedCells: number;
  addedColumns: string[];
  removedColumns: string[];
}

export interface CompareResult {
  columns: string[];
  rows: CompareRow[];
  summary: CompareSummary;
  truncated: boolean;
  /** 对齐后的总行数（截断/仅差异过滤前），用于准确展示截断提示。 */
  totalRows: number;
}

export interface CompareOptions {
  /** 键列名（两侧均存在时按该列值对齐；为空则按行序对齐）。 */
  keyColumn?: string | null;
  /** 最多返回的对比行数（默认 2000，仅影响 `rows`，汇总统计始终基于全部行）。 */
  maxRows?: number;
  /** 仅保留差异行（在截断前过滤，避免差异行位于截断窗口之外时被误判为空）。 */
  onlyDiff?: boolean;
}

function stableNormalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableNormalize);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = stableNormalize(obj[key]);
  }
  return out;
}

/** 单元格稳定比较键（null 与 undefined 视为等价）。 */
export function cellCompareKey(value: unknown): string {
  return JSON.stringify(stableNormalize(value));
}

/** 判断两个单元格值是否相等（对象键顺序无关）。 */
export function cellsEqual(left: unknown, right: unknown): boolean {
  return cellCompareKey(left) === cellCompareKey(right);
}

/** 将单元格格式化为可读文本（用于差异表格展示）。 */
export function formatCompareValue(value: unknown): string {
  if (value === undefined || value === null) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function columnIndex(columns: string[], name: string): number {
  return columns.findIndex((c) => c === name);
}

function rowKeyFor(row: unknown[], keyIndex: number): string {
  if (keyIndex < 0 || keyIndex >= row.length) return "(缺失)";
  return cellCompareKey(row[keyIndex]);
}

function buildAlignedPairs(
  left: ResultSetInput,
  right: ResultSetInput,
  keyColumn: string | null,
): Array<{ leftRow: unknown[] | null; rightRow: unknown[] | null; label: string }> {
  const leftKeyIdx = keyColumn ? columnIndex(left.columns, keyColumn) : -1;
  const rightKeyIdx = keyColumn ? columnIndex(right.columns, keyColumn) : -1;
  const useKey = Boolean(keyColumn) && leftKeyIdx >= 0 && rightKeyIdx >= 0;
  const pairs: Array<{ leftRow: unknown[] | null; rightRow: unknown[] | null; label: string }> = [];
  if (!useKey) {
    const max = Math.max(left.rows.length, right.rows.length);
    for (let i = 0; i < max; i += 1) {
      pairs.push({
        leftRow: i < left.rows.length ? left.rows[i] : null,
        rightRow: i < right.rows.length ? right.rows[i] : null,
        label: `第 ${i + 1} 行`,
      });
    }
    return pairs;
  }
  const rightByKey = new Map<string, { row: unknown[]; used: boolean }[]>();
  for (const row of right.rows) {
    const key = rowKeyFor(row, rightKeyIdx);
    const bucket = rightByKey.get(key) ?? [];
    bucket.push({ row, used: false });
    rightByKey.set(key, bucket);
  }
  const leftKeyCounts = new Map<string, number>();
  for (const leftRow of left.rows) {
    const baseKey = rowKeyFor(leftRow, leftKeyIdx);
    const seq = leftKeyCounts.get(baseKey) ?? 0;
    leftKeyCounts.set(baseKey, seq + 1);
    const candidates = rightByKey.get(baseKey) ?? [];
    const match = candidates.find((c) => !c.used);
    if (match) {
      match.used = true;
      const keyValue = leftRow[leftKeyIdx];
      pairs.push({ leftRow, rightRow: match.row, label: formatCompareValue(keyValue) });
    } else {
      pairs.push({ leftRow, rightRow: null, label: `${formatCompareValue(leftRow[leftKeyIdx])}（仅左侧）` });
    }
  }
  for (const bucket of rightByKey.values()) {
    for (const entry of bucket) {
      if (entry.used) continue;
      const keyValue = entry.row[rightKeyIdx];
      pairs.push({ leftRow: null, rightRow: entry.row, label: `${formatCompareValue(keyValue)}（仅右侧）` });
    }
  }
  return pairs;
}

/** 对比两个结果集，返回列并集、逐行状态与汇总统计。 */
export function compareResultSets(
  left: ResultSetInput,
  right: ResultSetInput,
  options: CompareOptions = {},
): CompareResult {
  const maxRows = Math.max(1, Math.floor(options.maxRows ?? 2000));
  const columns = [...left.columns, ...right.columns.filter((c) => !left.columns.includes(c))];
  const addedColumns = right.columns.filter((c) => !left.columns.includes(c));
  const removedColumns = left.columns.filter((c) => !right.columns.includes(c));
  const leftIdx = new Map(columns.map((c) => [c, columnIndex(left.columns, c)]));
  const rightIdx = new Map(columns.map((c) => [c, columnIndex(right.columns, c)]));
  const pairs = buildAlignedPairs(left, right, options.keyColumn ?? null);

  const summary: CompareSummary = {
    leftRows: left.rows.length,
    rightRows: right.rows.length,
    sameRows: 0,
    changedRows: 0,
    addedRows: 0,
    removedRows: 0,
    changedCells: 0,
    addedColumns,
    removedColumns,
  };
  const rows: CompareRow[] = [];
  for (const pair of pairs) {
    const cells: CompareCell[] = columns.map((column) => {
      const li = leftIdx.get(column) ?? -1;
      const ri = rightIdx.get(column) ?? -1;
      const lv = pair.leftRow && li >= 0 ? pair.leftRow[li] : undefined;
      const rv = pair.rightRow && ri >= 0 ? pair.rightRow[ri] : undefined;
      return { column, left: lv, right: rv, changed: !cellsEqual(lv, rv) };
    });
    const changedCells = cells.filter((c) => c.changed).length;
    let status: CompareRowStatus;
    if (!pair.leftRow && pair.rightRow) status = "added";
    else if (pair.leftRow && !pair.rightRow) status = "removed";
    else if (changedCells > 0) status = "changed";
    else status = "same";
    if (status === "same") summary.sameRows += 1;
    else if (status === "changed") summary.changedRows += 1;
    else if (status === "added") summary.addedRows += 1;
    else summary.removedRows += 1;
    if (status === "changed") summary.changedCells += changedCells;
    rows.push({ key: pair.label, status, cells });
  }
  const totalRows = rows.length;
  const filtered = options.onlyDiff ? rows.filter((r) => r.status !== "same") : rows;
  const truncated = filtered.length > maxRows;
  return {
    columns,
    rows: truncated ? filtered.slice(0, maxRows) : filtered,
    summary,
    truncated,
    totalRows,
  };
}

/** 两个结果集共有的列名（供「按列对齐」下拉选项复用）。 */
export function commonColumns(left: ResultSetInput, right: ResultSetInput): string[] {
  return left.columns.filter((c) => right.columns.includes(c));
}
