import type { DbMultiQueryResult } from "../../types/multiQuery";
import type { SqlResultEntry } from "./SqlResultPanel";

/** 将 SQL 文本压缩为单行摘要（用于多结果标签展示语句摘要）。 */
export function summarizeSqlText(sql: string, maxLength = 48): string {
  const compact = sql.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

/**
 * 把原生多结果 / 事务内执行返回的 `DbMultiQueryResult` 拆成统一的多结果标签条目，
 * 与 split-statement 多结果共用 `SqlResultPanel` 的虚拟滚动、导出与标签切换。
 */
export function multiResultToEntries(
  res: DbMultiQueryResult,
  meta: { source: "multi" | "tx"; sql: string; seq: number },
): SqlResultEntry[] {
  const sourceLabel = meta.source === "tx" ? "事务内结果" : "原生多结果";
  const baseId = `native-${meta.source}-${meta.seq}`;
  return res.results.map((set, idx) => ({
    id: `${baseId}-${idx}`,
    sql: meta.sql,
    source: meta.source,
    summary: `${sourceLabel} ${idx + 1} · ${res.message}`,
    result: {
      columns: set.columns,
      rows: set.rows,
      affectedRows: set.affectedRows,
      elapsedMs: res.elapsedMs,
      truncated: false,
      message: `${sourceLabel} · 结果集 ${idx + 1}：${res.message}`,
    },
  }));
}
