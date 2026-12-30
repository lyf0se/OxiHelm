import type { ConnectionKind, DbColumnMeta } from "../../types/oxihelm";
import {
  formatSqlInputLiteral,
  formatSqlStringLiteral,
  quoteColumnIdent,
  quoteTableIdent,
} from "../devSqlMutation";
import { formatCellValue } from "./helpers";

/**
 * 表数据网格增强纯函数集：
 * - 可视化 WHERE 条件构建器（方言安全转义）；
 * - 选中行多格式序列化（INSERT SQL / JSON / Markdown / TSV）；
 * - 单元格详情智能识别（JSON 格式化与校验、Unix 时间戳换算、字节统计）。
 */

export type VisualFilterOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "starts_with"
  | "ends_with"
  | "like"
  | "not_like"
  | "in"
  | "is_null"
  | "is_not_null";

export type VisualFilterCombinator = "AND" | "OR";

export interface VisualFilterRule {
  id: string;
  column: string;
  operator: VisualFilterOperator;
  value: string;
  enabled: boolean;
}

export const VISUAL_FILTER_OPERATORS: {
  id: VisualFilterOperator;
  label: string;
  needsValue: boolean;
  placeholder?: string;
}[] = [
  { id: "eq", label: "= 等于", needsValue: true, placeholder: "精确值" },
  { id: "neq", label: "!= 不等于", needsValue: true, placeholder: "排除值" },
  { id: "contains", label: "包含 (LIKE)", needsValue: true, placeholder: "关键词" },
  { id: "starts_with", label: "前缀匹配", needsValue: true, placeholder: "开头文本" },
  { id: "ends_with", label: "后缀匹配", needsValue: true, placeholder: "结尾文本" },
  { id: "gt", label: "> 大于", needsValue: true, placeholder: "数值或日期" },
  { id: "gte", label: ">= 大于等于", needsValue: true, placeholder: "数值或日期" },
  { id: "lt", label: "< 小于", needsValue: true, placeholder: "数值或日期" },
  { id: "lte", label: "<= 小于等于", needsValue: true, placeholder: "数值或日期" },
  { id: "in", label: "IN (多值)", needsValue: true, placeholder: "逗号分隔，如 1, 2, 3" },
  { id: "like", label: "自定义 LIKE", needsValue: true, placeholder: "如 %foo_bar%" },
  { id: "not_like", label: "NOT LIKE", needsValue: true, placeholder: "如 %test%" },
  { id: "is_null", label: "IS NULL", needsValue: false },
  { id: "is_not_null", label: "IS NOT NULL", needsValue: false },
];

export function operatorNeedsValue(op: VisualFilterOperator): boolean {
  return op !== "is_null" && op !== "is_not_null";
}

/** 根据可视化筛选规则构建方言安全的 WHERE 子句（不含 WHERE 关键字）。 */
export function buildVisualWhereClause(
  kind: ConnectionKind,
  rules: VisualFilterRule[],
  combinator: VisualFilterCombinator,
  colMetaMap?: Map<string, DbColumnMeta>,
): string {
  const parts: string[] = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const col = rule.column.trim();
    if (!col) continue;
    const qCol = quoteColumnIdent(kind, col);
    const meta = colMetaMap?.get(col);

    if (rule.operator === "is_null") {
      parts.push(`${qCol} IS NULL`);
      continue;
    }
    if (rule.operator === "is_not_null") {
      parts.push(`${qCol} IS NOT NULL`);
      continue;
    }

    const rawVal = rule.value;
    if (!rawVal.trim()) continue;

    switch (rule.operator) {
      case "eq":
        parts.push(`${qCol} = ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "neq":
        parts.push(`${qCol} <> ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "gt":
        parts.push(`${qCol} > ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "gte":
        parts.push(`${qCol} >= ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "lt":
        parts.push(`${qCol} < ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "lte":
        parts.push(`${qCol} <= ${formatSqlInputLiteral(kind, rawVal, false, meta)}`);
        break;
      case "contains":
        parts.push(`${qCol} LIKE ${formatSqlStringLiteral(kind, `%${rawVal.trim()}%`)}`);
        break;
      case "starts_with":
        parts.push(`${qCol} LIKE ${formatSqlStringLiteral(kind, `${rawVal.trim()}%`)}`);
        break;
      case "ends_with":
        parts.push(`${qCol} LIKE ${formatSqlStringLiteral(kind, `%${rawVal.trim()}`)}`);
        break;
      case "like":
        parts.push(`${qCol} LIKE ${formatSqlStringLiteral(kind, rawVal.trim())}`);
        break;
      case "not_like":
        parts.push(`${qCol} NOT LIKE ${formatSqlStringLiteral(kind, rawVal.trim())}`);
        break;
      case "in": {
        const items = rawVal
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((item) => formatSqlInputLiteral(kind, item, false, meta));
        if (items.length > 0) {
          parts.push(`${qCol} IN (${items.join(", ")})`);
        }
        break;
      }
    }
  }

  return parts.join(` ${combinator} `);
}

/** 将单个原始单元格值按方言转换为 SQL 字面量（供 INSERT 行复制使用）。 */
function formatRawCellAsSqlLiteral(
  kind: ConnectionKind,
  cell: unknown,
  meta?: DbColumnMeta,
): string {
  if (cell === null || cell === undefined) return "NULL";
  if (typeof cell === "boolean") return cell ? "TRUE" : "FALSE";
  if (typeof cell === "number" && Number.isFinite(cell)) return String(cell);
  if (typeof cell === "object") {
    return formatSqlStringLiteral(kind, JSON.stringify(cell));
  }
  return formatSqlInputLiteral(kind, String(cell), false, meta);
}

/** 将选中行格式化为按方言转义的可执行 INSERT INTO 语句。 */
export function formatRowsAsInsertSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  columns: string[],
  rows: unknown[][],
  colMetaMap?: Map<string, DbColumnMeta>,
): string {
  if (columns.length === 0 || rows.length === 0) return "";
  const tableIdent = quoteTableIdent(kind, database, tableName);
  const colList = columns.map((c) => quoteColumnIdent(kind, c)).join(", ");
  return rows
    .map((row) => {
      const values = columns
        .map((col, idx) => formatRawCellAsSqlLiteral(kind, row[idx], colMetaMap?.get(col)))
        .join(", ");
      return `INSERT INTO ${tableIdent} (${colList}) VALUES (${values});`;
    })
    .join("\n");
}

/** 将选中行格式化为 JSON（单行返回对象，多行返回数组）。 */
export function formatRowsAsJson(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0 || rows.length === 0) return "";
  const objects = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((col, idx) => {
      obj[col] = row[idx] === undefined ? null : row[idx];
    });
    return obj;
  });
  return JSON.stringify(objects.length === 1 ? objects[0] : objects, null, 2);
}

function escapeMarkdownCell(raw: string): string {
  return raw.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br/>");
}

/** 将选中行格式化为 GitHub Flavored Markdown 表格。 */
export function formatRowsAsMarkdown(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0 || rows.length === 0) return "";
  const header = `| ${columns.map(escapeMarkdownCell).join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) =>
      `| ${columns
        .map((_, idx) => escapeMarkdownCell(formatCellValue(row[idx])))
        .join(" | ")} |`,
  );
  return [header, divider, ...body].join("\n");
}

/** 将选中行格式化为带表头的 TSV（适合直接粘贴到 Excel / 飞书表格）。 */
export function formatRowsAsTsv(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0 || rows.length === 0) return "";
  const cleanCell = (val: unknown): string => {
    if (val === null || val === undefined) return "";
    return formatCellValue(val).replace(/\t/g, " ").replace(/\r?\n/g, " ");
  };
  const header = columns.map((c) => c.replace(/\t/g, " ")).join("\t");
  const body = rows.map((row) => columns.map((_, idx) => cleanCell(row[idx])).join("\t"));
  return [header, ...body].join("\n");
}

export interface JsonCellInspectResult {
  valid: boolean;
  formatted: string;
  minified: string;
  isStructured: boolean;
}

/** 检测并格式化 JSON 单元格内容（仅将对象/数组视为结构化 JSON，避免把纯数字或布尔误判为 JSON）。 */
export function inspectJsonCell(rawText: string): JsonCellInspectResult {
  const trimmed = rawText.trim();
  if (
    !trimmed ||
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return { valid: false, formatted: rawText, minified: rawText, isStructured: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const isStructured = parsed !== null && typeof parsed === "object";
    return {
      valid: true,
      formatted: JSON.stringify(parsed, null, 2),
      minified: JSON.stringify(parsed),
      isStructured,
    };
  } catch {
    return { valid: false, formatted: rawText, minified: rawText, isStructured: false };
  }
}

export interface TimestampInspectResult {
  unit: "s" | "ms";
  isoUtc: string;
  localText: string;
}

/** 自动检测 10 位秒级或 13 位毫秒级 Unix 时间戳（2000–2100 年合理区间）。 */
export function detectUnixTimestamp(raw: unknown): TimestampInspectResult | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  const text = typeof raw === "number" ? String(Math.trunc(raw)) : String(raw).trim();
  if (!/^\d{10}$/.test(text) && !/^\d{13}$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num)) return null;

  const isMs = text.length === 13;
  const ms = isMs ? num : num * 1000;
  // 限定在 2000-01-01 至 2100-01-01，避免把普通 ID 或手机号误判为时间戳
  const minMs = Date.UTC(2000, 0, 1);
  const maxMs = Date.UTC(2100, 0, 1);
  if (ms < minMs || ms > maxMs) return null;

  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const localText = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  return {
    unit: isMs ? "ms" : "s",
    isoUtc: date.toISOString(),
    localText,
  };
}

/** 计算字符串字符长度与 UTF-8 字节长度。 */
export function measureUtf8Size(text: string): { chars: number; bytes: number } {
  return {
    chars: text.length,
    bytes: new TextEncoder().encode(text).length,
  };
}
