/** SQL 行级差异（供表设计器保存前 DDL 预览与对象源码改动高亮复用）。 */

export type SqlDiffLineKind = "same" | "added" | "removed";

export interface SqlDiffLine {
  kind: SqlDiffLineKind;
  text: string;
  /** 原始 DDL 中的 1 起始行号（`same` / `removed` 行携带）。 */
  oldLine?: number;
  /** 新 DDL 中的 1 起始行号（`same` / `added` 行携带）。 */
  newLine?: number;
}

/** 将 SQL 文本按行切分：统一换行符并忽略结尾换行产生的尾部空行。 */
export function splitSqlLines(sql: string): string[] {
  if (!sql) return [];
  const normalized = sql.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * 计算原始文本 → 新文本的行级 diff（基于最长公共子序列）。
 * 同一变更块内先输出 `removed` 再输出 `added`；行文本与行号均保持原始内容不做改写。
 */
export function diffSqlLines(original: string, next: string): SqlDiffLine[] {
  const a = splitSqlLines(original);
  const b = splitSqlLines(next);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];

  // 行数极大时退化为整块替换，避免 O(n*m) 内存/耗时失控（DDL 场景通常远小于该阈值）
  if (n * m > 4_000_000) {
    return [
      ...a.map((text, idx) => ({ kind: "removed" as const, text, oldLine: idx + 1 })),
      ...b.map((text, idx) => ({ kind: "added" as const, text, newLine: idx + 1 })),
    ];
  }

  // lcs[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const out: SqlDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      out.push({ kind: "removed", text: a[i], oldLine: i + 1 });
      i += 1;
    } else {
      out.push({ kind: "added", text: b[j], newLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ kind: "removed", text: a[i], oldLine: i + 1 });
    i += 1;
  }
  while (j < m) {
    out.push({ kind: "added", text: b[j], newLine: j + 1 });
    j += 1;
  }
  return out;
}

/** 统计 diff 中新增/删除行数（用于预览标题摘要）。 */
export function summarizeSqlDiff(lines: SqlDiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
}
