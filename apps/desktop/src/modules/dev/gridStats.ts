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

type NumericCandidate =
  | { kind: "bigint"; value: bigint; display: string }
  | { kind: "number"; value: number; display: string };

const INTEGER_TEXT_RE = /^[+-]?\d+$/;
const DECIMAL_TEXT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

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

function parseIntegerText(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!INTEGER_TEXT_RE.test(trimmed)) return null;
  try {
    const normalized = trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    return BigInt(normalized);
  } catch {
    return null;
  }
}

/**
 * 将单格值归类为数值候选：
 * - 有限 number 原样参与；
 * - bigint 以精确整数参与；
 * - 数值字符串（后端大整数 / DECIMAL 常以字符串回传）按文本是否含小数点/指数分别以
 *   精确 bigint 或有限 number 参与，并保留原始文本用于展示（如 `9007199254740993`）。
 */
function toNumericCandidate(value: unknown): NumericCandidate | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? { kind: "number", value, display: String(value) } : null;
  }
  if (typeof value === "bigint") {
    return { kind: "bigint", value, display: String(value) };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!DECIMAL_TEXT_RE.test(trimmed)) return null;
    if (INTEGER_TEXT_RE.test(trimmed)) {
      const big = parseIntegerText(trimmed);
      return big === null ? null : { kind: "bigint", value: big, display: trimmed };
    }
    const asNumber = Number(trimmed);
    return Number.isFinite(asNumber)
      ? { kind: "number", value: asNumber, display: trimmed }
      : null;
  }
  return null;
}

function toExactBigInt(candidate: NumericCandidate): bigint | null {
  if (candidate.kind === "bigint") return candidate.value;
  return Number.isSafeInteger(candidate.value) ? BigInt(candidate.value) : null;
}

function toComparableNumber(candidate: NumericCandidate): number {
  return candidate.kind === "bigint" ? Number(candidate.value) : candidate.value;
}

function numericBounds(candidates: NumericCandidate[]): { min: string; max: string } {
  const exact = candidates.map(toExactBigInt);
  if (exact.every((item): item is bigint => item !== null)) {
    let minIdx = 0;
    let maxIdx = 0;
    for (let i = 1; i < exact.length; i += 1) {
      if (exact[i] < exact[minIdx]) minIdx = i;
      if (exact[i] > exact[maxIdx]) maxIdx = i;
    }
    return { min: candidates[minIdx].display, max: candidates[maxIdx].display };
  }
  let minIdx = 0;
  let maxIdx = 0;
  let minVal = toComparableNumber(candidates[0]);
  let maxVal = minVal;
  for (let i = 1; i < candidates.length; i += 1) {
    const val = toComparableNumber(candidates[i]);
    if (val < minVal) {
      minVal = val;
      minIdx = i;
    }
    if (val > maxVal) {
      maxVal = val;
      maxIdx = i;
    }
  }
  return { min: candidates[minIdx].display, max: candidates[maxIdx].display };
}

/**
 * 计算某列在当前页行集中的统计信息：
 * - `null` / `undefined` 记为 NULL；
 * - 唯一值按「类型 + 文本」区分（数字 1 与字符串 "1" 不合并）；
 * - 存在数值（有限 number / bigint / 数值字符串）时最小/最大在数值集合中比较
 *   （整数与整数形字符串走精确 BigInt 比较，其余走数值比较并保留原始展示文本），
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
