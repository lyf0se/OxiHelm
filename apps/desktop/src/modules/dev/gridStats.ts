/**
 * 数据网格字段统计（仅针对当前已加载的页内数据，不额外发起查询）。
 */

export interface ColumnPageStats {
  total: number;
  nonNull: number;
  nullCount: number;
  /** 空值率（0–1）。 */
  nullRate: number;
  uniqueCount: number;
  min: string | null;
  max: string | null;
}

/** 精确十进制候选：`unscaled * 10^(-scale)`，比较全程使用 BigInt，不经过 Number 浮点。 */
interface NumericCandidate {
  unscaled: bigint;
  scale: number;
  /** 保留原始展示文本（如 `90071992547409.93`、`1e-3`、`010`）。 */
  display: string;
}

const DECIMAL_TEXT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_EXPONENT = 1000;

function statsValueToken(value: unknown): string {
  if (typeof value === "object") {
    try {
      return `object:${JSON.stringify(value)}`;
    } catch {
      return `object:${String(value)}`;
    }
  }
  return `${typeof value}:${String(value)}`;
}

function statsValueText(value: unknown): string {
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? "";
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * 解析十进制文本（支持符号、小数点与科学计数法）为精确的 `unscaled × 10^(-scale)` 表示。
 * 例：`-12.50` → `{-1250n, 2}`；`1e-3` → `{1n, 3}`；`1.5e3` → `{1500n, 0}`。
 */
function parseDecimalCandidate(raw: string): NumericCandidate | null {
  const text = raw.trim();
  if (!text || !DECIMAL_TEXT_RE.test(text)) return null;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const intPart = match[2] ?? "";
  const fracPart = match[3] ?? "";
  const digits = `${intPart}${fracPart}`;
  if (!digits) return null;
  const exponent = match[4] ? Number(match[4]) : 0;
  if (!Number.isFinite(exponent) || Math.abs(exponent) > MAX_EXPONENT) return null;
  const negative = match[1] === "-";
  let unscaled = BigInt(digits);
  if (negative) unscaled = -unscaled;
  let scale = fracPart.length - exponent;
  if (scale < 0) {
    unscaled *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { unscaled, scale, display: text };
}

/**
 * 将单格值归类为数值候选：
 * - 有限 number 经其十进制文本精确解析（避免后续比较再经浮点）；
 * - bigint 以精确整数参与；
 * - 数值字符串（后端大整数 / DECIMAL 常以字符串回传，含小数与科学计数法）按精确十进制解析，
 *   并保留原始文本用于展示（如 `90071992547409.93`、`1e-3`）。
 */
function toNumericCandidate(value: unknown): NumericCandidate | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return parseDecimalCandidate(String(value));
  }
  if (typeof value === "bigint") {
    return { unscaled: value, scale: 0, display: String(value) };
  }
  if (typeof value === "string") {
    return parseDecimalCandidate(value);
  }
  return null;
}

/** 精确比较两个十进制候选（对齐 scale 后用 BigInt 比较）。 */
function compareCandidates(a: NumericCandidate, b: NumericCandidate): number {
  if (a.scale === b.scale) {
    return a.unscaled < b.unscaled ? -1 : a.unscaled > b.unscaled ? 1 : 0;
  }
  const maxScale = Math.max(a.scale, b.scale);
  const left = a.unscaled * 10n ** BigInt(maxScale - a.scale);
  const right = b.unscaled * 10n ** BigInt(maxScale - b.scale);
  return left < right ? -1 : left > right ? 1 : 0;
}

function numericBounds(candidates: NumericCandidate[]): { min: string; max: string } {
  let minIdx = 0;
  let maxIdx = 0;
  for (let i = 1; i < candidates.length; i += 1) {
    if (compareCandidates(candidates[i], candidates[minIdx]) < 0) minIdx = i;
    if (compareCandidates(candidates[i], candidates[maxIdx]) > 0) maxIdx = i;
  }
  return { min: candidates[minIdx].display, max: candidates[maxIdx].display };
}

/**
 * 计算某列在当前页行集中的统计信息：
 * - `null` / `undefined` 记为 NULL；
 * - 唯一值按「类型 + 文本」区分（数字 1 与字符串 "1" 不合并）；
 * - 存在数值（有限 number / bigint / 数值字符串）时最小/最大在数值集合中比较，
 *   全部走精确十进制（BigInt 对齐 scale）比较并保留原始展示文本，不经 Number 浮点；
 *   非数值文本不参与数值极值；
 * - 不存在任何数值时，最小/最大按文本字典序比较（布尔按 "false"/"true" 文本参与）。
 */
export function computeColumnStats(rows: unknown[][], colIdx: number): ColumnPageStats {
  const total = rows.length;
  let nullCount = 0;
  const unique = new Set<string>();
  const numericCandidates: NumericCandidate[] = [];
  let textMin: string | null = null;
  let textMax: string | null = null;

  for (const row of rows) {
    const value = row[colIdx];
    if (value === null || value === undefined) {
      nullCount += 1;
      continue;
    }
    unique.add(statsValueToken(value));
    const numeric = toNumericCandidate(value);
    if (numeric) {
      numericCandidates.push(numeric);
      continue;
    }
    const text = statsValueText(value);
    if (textMin === null || text < textMin) textMin = text;
    if (textMax === null || text > textMax) textMax = text;
  }

  const nonNull = total - nullCount;
  let min: string | null = textMin;
  let max: string | null = textMax;
  if (numericCandidates.length > 0) {
    const bounds = numericBounds(numericCandidates);
    min = bounds.min;
    max = bounds.max;
  }
  return {
    total,
    nonNull,
    nullCount,
    nullRate: total === 0 ? 0 : nullCount / total,
    uniqueCount: unique.size,
    min,
    max,
  };
}

/** 将空值率格式化为百分比文案（保留 1 位小数）。 */
export function formatNullRate(nullRate: number): string {
  return `${(nullRate * 100).toFixed(1)}%`;
}
