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
 * 计算某列在当前页行集中的统计信息：
 * - `null` / `undefined` 记为 NULL；
 * - 唯一值按「类型 + 文本」区分（数字 1 与字符串 "1" 不合并）；
 * - 存在数值（number / 可精确转 number 的 bigint）时最小/最大按数值比较，否则按文本字典序比较。
 */
export function computeColumnStats(rows: unknown[][], colIdx: number): ColumnPageStats {
  const total = rows.length;
  let nullCount = 0;
  const unique = new Set<string>();
  let numericMin = Number.POSITIVE_INFINITY;
  let numericMax = Number.NEGATIVE_INFINITY;
  let hasNumeric = false;
  let textMin: string | null = null;
  let textMax: string | null = null;

  for (const row of rows) {
    const value = row[colIdx];
    if (value === null || value === undefined) {
      nullCount += 1;
      continue;
    }
    unique.add(statsValueToken(value));
    if (typeof value === "number" && Number.isFinite(value)) {
      hasNumeric = true;
      numericMin = Math.min(numericMin, value);
      numericMax = Math.max(numericMax, value);
      continue;
    }
    if (typeof value === "bigint") {
      const asNumber = Number(value);
      if (Number.isSafeInteger(asNumber)) {
        hasNumeric = true;
        numericMin = Math.min(numericMin, asNumber);
        numericMax = Math.max(numericMax, asNumber);
        continue;
      }
    }
    const text = statsValueText(value);
    if (textMin === null || text < textMin) textMin = text;
    if (textMax === null || text > textMax) textMax = text;
  }

  const nonNull = total - nullCount;
  return {
    total,
    nonNull,
    nullCount,
    nullRate: total === 0 ? 0 : nullCount / total,
    uniqueCount: unique.size,
    min: hasNumeric ? String(numericMin) : textMin,
    max: hasNumeric ? String(numericMax) : textMax,
  };
}

/** 将空值率格式化为百分比文案（保留 1 位小数）。 */
export function formatNullRate(nullRate: number): string {
  return `${(nullRate * 100).toFixed(1)}%`;
}
