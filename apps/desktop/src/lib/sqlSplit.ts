/**
 * 词法感知 SQL 语句分割器：
 * - 正确跳过单引号、双引号、反引号、PostgreSQL 美元引号（$$...$$ / $tag$...$tag$）；
 * - 正确跳过行注释（-- ...、# ...）与块注释（/* ... *\/）；
 * - 用于「执行光标所在单条语句」与「多语句顺序执行 + 多结果集 Tab」。
 */

export interface SqlStatementSpan {
  /** 去除首尾空白后的语句文本（不含末尾分号）。 */
  sql: string;
  /** 原始文本中的起始字符偏移（含前导空白前的位置）。 */
  start: number;
  /** 原始文本中的结束字符偏移（不含分号后的字符）。 */
  end: number;
}

/** 将一段可能包含多条语句的 SQL 文本拆分为有序语句片段。 */
export function splitSqlStatements(input: string): SqlStatementSpan[] {
  const spans: SqlStatementSpan[] = [];
  const len = input.length;
  let segStart = 0;
  let i = 0;

  let quote: "'" | '"' | "`" | null = null;
  let dollarTag: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  const pushSegment = (endIdx: number) => {
    const raw = input.slice(segStart, endIdx);
    const trimmed = raw.trim();
    if (trimmed) {
      spans.push({
        sql: trimmed,
        start: segStart,
        end: endIdx,
      });
    }
  };

  while (i < len) {
    const ch = input[i];
    const next = i + 1 < len ? input[i + 1] : "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (dollarTag) {
      if (input.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i += 1;
      }
      continue;
    }

    if (quote) {
      if (ch === "\\" && quote === "'" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }

    // 注释开始
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "#") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }

    // 引号开始
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }

    // PostgreSQL 美元引号 $tag$...$tag$
    if (ch === "$") {
      const m = input.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (m) {
        dollarTag = m[0];
        i += dollarTag.length;
        continue;
      }
    }

    // 语句分隔符
    if (ch === ";") {
      pushSegment(i);
      segStart = i + 1;
      i += 1;
      continue;
    }

    i += 1;
  }

  pushSegment(len);
  return spans;
}

/** 根据光标位置提取当前所在的单条 SQL 语句；光标落于末尾分号后时回退到最后一条非空语句。 */
export function extractStatementAtCursor(input: string, cursorOffset: number): string {
  const spans = splitSqlStatements(input);
  if (spans.length === 0) return "";
  if (spans.length === 1) return spans[0].sql;

  const clamped = Math.max(0, Math.min(cursorOffset, input.length));
  for (const span of spans) {
    // 命中该语句范围（含紧邻末尾分号的位置）
    if (clamped >= span.start && clamped <= span.end + 1) {
      return span.sql;
    }
  }
  return spans[spans.length - 1].sql;
}
