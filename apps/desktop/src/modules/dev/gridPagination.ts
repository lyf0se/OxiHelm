import { quoteTableIdent } from "../devSqlMutation";
import type { ConnectionKind, DbQueryResult } from "../../types/oxihelm";

/**
 * 表查看器分页相关纯函数：每页条数选项、COUNT(*) 总数查询构造与结果解析。
 */

/** 分页栏可选的每页条数（上限与后端预览通道 MAX_PREVIEW_ROWS = 2000 对齐）。 */
export const TABLE_PAGE_SIZE_OPTIONS: readonly number[] = [50, 100, 200, 500, 1000, 2000];

/** 返回可选每页条数列表，并确保当前页大小始终包含在选项中（避免历史值不在列表导致 select 失配）。 */
export function resolvePageSizeOptions(current: number): number[] {
  const options = new Set<number>(TABLE_PAGE_SIZE_OPTIONS);
  if (Number.isInteger(current) && current > 0) options.add(current);
  return Array.from(options).sort((a, b) => a - b);
}

export type CountSqlResult = { ok: true; sql: string } | { ok: false; error: string };

/**
 * 构造当前表 + WHERE 条件的 `COUNT(*)` 只读查询（按方言安全引用表名）。
 * WHERE 中出现分号时拒绝生成，防止多语句拼接。
 */
export function buildTableCountSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  whereClause: string,
): CountSqlResult {
  const where = whereClause.trim();
  if (where.includes(";")) {
    return { ok: false, error: "WHERE 条件不允许包含分号 `;`" };
  }
  if (!tableName.trim()) {
    return { ok: false, error: "缺少表名，无法统计总数" };
  }
  const ident = quoteTableIdent(kind, database.trim(), tableName);
  const sql = where
    ? `SELECT COUNT(*) AS row_count FROM ${ident} WHERE ${where};`
    : `SELECT COUNT(*) AS row_count FROM ${ident};`;
  return { ok: true, sql };
}

/** 从 COUNT(*) 查询结果中解析非负整数总数；无法解析返回 null。 */
export function parseCountResult(result: DbQueryResult): number | null {
  const raw = result.rows[0]?.[0];
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null;
  }
  if (typeof raw === "bigint") {
    const asNumber = Number(raw);
    return Number.isSafeInteger(asNumber) && asNumber >= 0 ? asNumber : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const asNumber = Number(trimmed);
    return Number.isSafeInteger(asNumber) ? asNumber : null;
  }
  return null;
}
