import { quoteTableIdent } from "../devSqlMutation";
import { formatRowsAsMarkdown } from "./gridFormatters";
import { triggerDownload } from "./helpers";
import type { ConnectionKind, DbQueryResult } from "../../types/oxihelm";

/**
 * 数据网格导出纯函数与下载封装：
 * - 电子表格公式注入防护（CSV / TSV / XLSX 导出前统一处理文本单元格）；
 * - CSV / TSV / Markdown 内容生成；
 * - 表格全量查询 SQL（供独立 XLSX 导出通道使用，不受分页 LIMIT 限制）。
 */

const PURE_NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 将单元格值转换为电子表格安全的文本：
 * - `null` / `undefined` 输出空串；
 * - 以 `=` `+` `-` `@` `\t` `\r` 开头的文本前置单引号 `'`，防止被 Excel / WPS 当作公式执行；
 * - 纯数字文本（含负数、小数、科学计数法，如 `-12.5`）保持原样，避免误伤数值列。
 */
export function formatCellForSpreadsheet(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  const text =
    typeof value === "string"
      ? value
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (PURE_NUMBER_TEXT.test(text)) return text;
  const first = text.charAt(0);
  if (
    first === "=" ||
    first === "+" ||
    first === "-" ||
    first === "@" ||
    first === "\t" ||
    first === "\r"
  ) {
    return `'${text}`;
  }
  return text;
}

function quoteCsvCell(raw: string): string {
  if (raw.includes(",") || raw.includes('"') || raw.includes("\n") || raw.includes("\r")) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/** 生成带表头、启用公式防护的 CSV 文本（表头与数据单元格同样做公式注入防护）。 */
export function buildProtectedCsvContent(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0) return "";
  const header = columns.map((col) => quoteCsvCell(formatCellForSpreadsheet(col))).join(",");
  const lines = rows.map((row) =>
    columns
      .map((_, idx) => quoteCsvCell(formatCellForSpreadsheet(row[idx])))
      .join(","),
  );
  return [header, ...lines].join("\n");
}

/** 生成带表头、启用公式防护的 TSV 文本（制表符/换行替换为空格以保持列结构）。 */
export function buildProtectedTsvContent(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0) return "";
  const clean = (text: string) => text.replace(/\t/g, " ").replace(/\r?\n/g, " ");
  const header = columns.map((col) => clean(formatCellForSpreadsheet(col))).join("\t");
  const lines = rows.map((row) =>
    columns
      .map((_, idx) => clean(formatCellForSpreadsheet(row[idx])))
      .join("\t"),
  );
  return [header, ...lines].join("\n");
}

/** 生成 GitHub Flavored Markdown 表格文本（复用多格式行序列化，转义 `|` 与换行）。 */
export function buildMarkdownTableContent(columns: string[], rows: unknown[][]): string {
  return formatRowsAsMarkdown(columns, rows);
}

/** 下载 CSV（公式防护版）。 */
export function exportTableCsv(result: DbQueryResult, prefix: string): void {
  if (result.columns.length === 0) return;
  triggerDownload(
    `${prefix}_${Date.now()}.csv`,
    buildProtectedCsvContent(result.columns, result.rows),
    "text/csv;charset=utf-8",
  );
}

/** 下载 TSV。 */
export function exportTableTsv(result: DbQueryResult, prefix: string): void {
  if (result.columns.length === 0) return;
  triggerDownload(
    `${prefix}_${Date.now()}.tsv`,
    buildProtectedTsvContent(result.columns, result.rows),
    "text/tab-separated-values;charset=utf-8",
  );
}

/** 下载 Markdown 表格。 */
export function exportTableMarkdown(result: DbQueryResult, prefix: string): void {
  if (result.columns.length === 0) return;
  triggerDownload(
    `${prefix}_${Date.now()}.md`,
    buildMarkdownTableContent(result.columns, result.rows),
    "text/markdown;charset=utf-8",
  );
}

export type FullSelectSqlResult = { ok: true; sql: string } | { ok: false; error: string };

/**
 * 构造导出当前表全部数据（应用 WHERE / ORDER BY，但不带分页 LIMIT/OFFSET）的 SELECT 语句。
 * 供独立 XLSX 导出通道使用；条件中出现分号时拒绝。
 */
export function buildTableFullSelectSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  whereClause: string,
  orderByClause: string,
): FullSelectSqlResult {
  const where = whereClause.trim();
  const orderBy = orderByClause.trim();
  if (where.includes(";") || orderBy.includes(";")) {
    return { ok: false, error: "WHERE / ORDER BY 条件不允许包含分号 `;`" };
  }
  if (!tableName.trim()) {
    return { ok: false, error: "缺少表名，无法导出" };
  }
  let sql = `SELECT * FROM ${quoteTableIdent(kind, database.trim(), tableName)}`;
  if (where) sql += ` WHERE ${where}`;
  if (orderBy) sql += ` ORDER BY ${orderBy}`;
  return { ok: true, sql: `${sql};` };
}
