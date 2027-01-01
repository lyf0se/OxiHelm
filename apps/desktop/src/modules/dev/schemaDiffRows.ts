import { quoteTableIdent } from "../devSqlMutation";
import type { ConnectionKind, DbQueryResult } from "../../types/oxihelm";

/** Schema Diff 数据行差异：行数统计 SQL 与结果汇总（只读 COUNT(*)，不改动任何数据）。 */

export interface RowCountDiffRow {
  table: string;
  sourceCount: number | null;
  targetCount: number | null;
  delta: number | null;
  status: "equal" | "different" | "onlySource" | "onlyTarget" | "error";
  error?: string;
}

/** 生成行数统计 SQL（按目标方言引用表名）。 */
export function buildRowCountSql(kind: ConnectionKind, database: string, table: string): string {
  return `SELECT COUNT(*) AS row_count FROM ${quoteTableIdent(kind, database, table)};`;
}

/** 从 COUNT(*) 查询结果解析非负整数行数；解析失败返回 null。 */
export function parseRowCount(result: DbQueryResult): number | null {
  const raw = result.rows[0]?.[0];
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

/** 汇总单表双端行数差异。 */
export function summarizeRowCounts(
  table: string,
  sourceCount: number | null,
  targetCount: number | null,
  sourceError?: string,
  targetError?: string,
): RowCountDiffRow {
  if (sourceError || targetError) {
    return {
      table,
      sourceCount,
      targetCount,
      delta: null,
      status: "error",
      error: [sourceError, targetError].filter(Boolean).join("；"),
    };
  }
  if (sourceCount !== null && targetCount === null) {
    return { table, sourceCount, targetCount: null, delta: null, status: "onlySource" };
  }
  if (sourceCount === null && targetCount !== null) {
    return { table, sourceCount: null, targetCount, delta: null, status: "onlyTarget" };
  }
  if (sourceCount === null || targetCount === null) {
    return {
      table,
      sourceCount,
      targetCount,
      delta: null,
      status: "error",
      error: "无法解析 COUNT(*) 结果",
    };
  }
  const delta = targetCount - sourceCount;
  return {
    table,
    sourceCount,
    targetCount,
    delta,
    status: delta === 0 ? "equal" : "different",
  };
}

/** 行数差异状态中文标签。 */
export function rowDiffStatusLabel(status: RowCountDiffRow["status"]): string {
  switch (status) {
    case "equal":
      return "一致";
    case "different":
      return "行数不同";
    case "onlySource":
      return "仅源库存在";
    case "onlyTarget":
      return "仅目标库存在";
    default:
      return "查询失败";
  }
}
