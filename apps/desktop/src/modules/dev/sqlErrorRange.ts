import { splitSqlStatements } from "../../lib/sqlSplit";
import type { SqlStatementSpan } from "../../lib/sqlSplit";
import { locateSqlErrorOffset } from "./sqlErrorLocation";

/** 实际被执行的语句文本及其在编辑器全文中的起始偏移（驱动错误位置相对该语句文本）。 */
export interface SqlExecutedRange {
  sql: string;
  baseOffset: number;
}

/** 编辑器全文坐标系下的错误高亮范围（0 起始偏移）。 */
export interface SqlErrorHighlightRange {
  from: number;
  to: number;
}

/** 一次「执行」请求对应的语句列表及各自在编辑器全文中的位置（无法定位时为 null）。 */
export interface RunStatementPlan {
  statements: string[];
  ranges: Array<SqlExecutedRange | null>;
}

function trimmedTextStart(text: string, start: number, end: number): number {
  const maxEnd = Math.min(Math.max(0, end), text.length);
  let cursor = Math.max(0, Math.min(start, maxEnd));
  while (cursor < maxEnd && /\s/.test(text[cursor])) cursor += 1;
  return cursor;
}

/** 将语句片段（基于 `text` 切分）映射为相对 `baseOffset` 的编辑器全文坐标。 */
export function executedRangesForSpans(
  text: string,
  spans: SqlStatementSpan[],
  baseOffset = 0,
): SqlExecutedRange[] {
  return spans.map((span) => {
    const textStart = trimmedTextStart(text, span.start, span.end);
    const rawEnd = Math.min(span.end, text.length);
    return {
      sql: text.slice(textStart, rawEnd).trimEnd(),
      baseOffset: baseOffset + textStart,
    };
  });
}

/** 按光标位置定位当前语句及其在编辑器全文中的起始偏移（与「执行当前语句」语义一致）。 */
export function executedRangeForCursor(
  fullSql: string,
  cursorOffset: number,
): SqlExecutedRange | null {
  const spans = splitSqlStatements(fullSql);
  if (spans.length === 0) return null;
  let target = spans[spans.length - 1];
  if (spans.length > 1) {
    const clamped = Math.max(0, Math.min(cursorOffset, fullSql.length));
    const hit = spans.find((span) => clamped >= span.start && clamped <= span.end + 1);
    if (hit) target = hit;
  }
  const textStart = trimmedTextStart(fullSql, target.start, target.end);
  const rawEnd = Math.min(target.end, fullSql.length);
  return { sql: fullSql.slice(textStart, rawEnd).trimEnd(), baseOffset: textStart };
}

/**
 * 规划一次执行的语句与范围：
 * - `overrideSql`（AI/外部回填等）：不在编辑器原文中，范围记 null（错误定位回退整篇）；
 * - `all`：按完整编辑器拆分并记录每条语句起点；
 * - `current`：优先执行选中文本（记录选区起点），否则执行光标所在语句。
 */
export function planRunStatements(args: {
  sqlText: string;
  mode: "current" | "all";
  overrideSql?: string;
  selectedText: string;
  selectionFrom: number | null;
  cursorOffset: number;
}): RunStatementPlan {
  const { sqlText, mode, overrideSql, selectedText, selectionFrom, cursorOffset } = args;
  if (overrideSql !== undefined) {
    const trimmed = overrideSql.trim();
    return trimmed ? { statements: [trimmed], ranges: [null] } : { statements: [], ranges: [] };
  }
  if (mode === "all") {
    const spans = splitSqlStatements(sqlText);
    return { statements: spans.map((s) => s.sql), ranges: executedRangesForSpans(sqlText, spans) };
  }
  const trimmedSelection = selectedText.trim();
  if (trimmedSelection) {
    const spans = splitSqlStatements(selectedText);
    const base = selectionFrom ?? 0;
    return {
      statements: spans.map((s) => s.sql),
      ranges: executedRangesForSpans(selectedText, spans, base),
    };
  }
  const range = executedRangeForCursor(sqlText, cursorOffset);
  return range?.sql
    ? { statements: [range.sql], ranges: [range] }
    : { statements: [], ranges: [] };
}

/**
 * 将驱动/解析器错误位置映射到编辑器全文坐标：
 * - 优先在被执行的语句片段（`executed`）内解析，再加上 `baseOffset`；
 * - 片段不可定位或未提供时回退到整篇 SQL 定位（兼容 EXPLAIN / 外部执行）。
 */
export function mapErrorRange(
  fullSql: string,
  executed: SqlExecutedRange | null | undefined,
  message: string | null | undefined,
): SqlErrorHighlightRange | null {
  if (!message) return null;
  if (executed?.sql) {
    const loc = locateSqlErrorOffset(executed.sql, message);
    if (loc) {
      const docLen = fullSql.length;
      if (docLen === 0) return null;
      const from = Math.max(0, Math.min(executed.baseOffset + loc.from, docLen - 1));
      const to = Math.max(from + 1, Math.min(executed.baseOffset + loc.to, docLen));
      return { from, to };
    }
  }
  const fallback = locateSqlErrorOffset(fullSql, message);
  return fallback ? { from: fallback.from, to: fallback.to } : null;
}
