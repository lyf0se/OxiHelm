/**
 * CTE 未使用列淡化分析（保守启发式，纯函数）：
 * - 识别 `WITH [RECURSIVE] name [(cols)] AS [ [NOT] MATERIALIZED ] ( ... ) , ...` 链式 CTE；
 * - 列名来自显式列清单，或 CTE 体顶层 `SELECT` 列表中的简单列/别名（`expr AS alias` / `col`）；
 * - 仅当外层（后续 CTE 或主查询）以 `cte.col` 或别名 `alias.col` 限定引用了至少一个列、且未出现
 *   `cte.*` 通配时，才把从未被限定引用的列标记为未使用并返回其原文字符范围；
 * - 字符串 / 注释 / 美元引号内容以空白掩码参与结构扫描（长度保持不变，位置可直接映射回原文）。
 */

export interface UnusedCteColumn {
  cte: string;
  column: string;
  /** 原 SQL 中的起止偏移（左闭右开）。 */
  from: number;
  to: number;
}

function maskSql(sql: string): string {
  const out = sql.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k += 1) {
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
    }
  };
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === "$") {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      if (sql[j] === "$") {
        const tag = sql.slice(i, j + 1);
        const close = sql.indexOf(tag, j + 1);
        const end = close < 0 ? sql.length : close + tag.length;
        blank(i, end);
        i = end;
        continue;
      }
    }
    if ((ch === "-" && next === "-") || ch === "#") {
      const nl = sql.indexOf("\n", i);
      const end = nl < 0 ? sql.length : nl;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close < 0 ? sql.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function skipWs(masked: string, pos: number): number {
  let i = pos;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  return i;
}

function matchWord(masked: string, pos: number, word: string): boolean {
  if (masked.slice(pos, pos + word.length).toUpperCase() !== word) return false;
  const before = pos > 0 ? masked[pos - 1] : " ";
  const after = masked[pos + word.length] ?? " ";
  return !/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after);
}

function readIdentifier(masked: string, pos: number): { name: string; from: number; to: number } | null {
  const ch = masked[pos];
  if (ch === '"' || ch === "`") {
    const close = masked.indexOf(ch, pos + 1);
    if (close < 0) return null;
    const name = masked.slice(pos + 1, close);
    if (!name) return null;
    return { name, from: pos, to: close + 1 };
  }
  if (!/[A-Za-z_$]/.test(ch ?? "")) return null;
  let j = pos + 1;
  while (j < masked.length && /[A-Za-z0-9_$]/.test(masked[j])) j += 1;
  return { name: masked.slice(pos, j), from: pos, to: j };
}

function findMatchingParen(masked: string, openPos: number): number {
  let depth = 0;
  for (let i = openPos; i < masked.length; i += 1) {
    if (masked[i] === "(") depth += 1;
    else if (masked[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface CteDef {
  name: string;
  bodyStart: number;
  bodyEnd: number;
  columns: Array<{ name: string; from: number; to: number }>;
}

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "JOIN", "LEFT", "RIGHT", "INNER",
  "OUTER", "FULL", "CROSS", "ON", "USING", "UNION", "ALL", "DISTINCT", "HAVING", "AS", "AND", "OR",
  "NOT", "NULL", "CASE", "WHEN", "THEN", "ELSE", "END", "ASC", "DESC", "SET", "VALUES", "INTO",
  "RETURNING", "MATERIALIZED", "WINDOW", "FETCH", "FOR", "OVER", "PARTITION", "BY", "WITH", "LATERAL",
]);

/** 解析 CTE 体顶层 SELECT 列表中的列名/别名及其位置。 */
function deriveSelectColumns(masked: string, bodyStart: number, bodyEnd: number): Array<{ name: string; from: number; to: number }> {
  let pos = skipWs(masked, bodyStart);
  // 跳过前导括号内的嵌套 WITH/SELECT 不做展开，仅处理常见直接 SELECT 形态
  if (!matchWord(masked, pos, "SELECT")) return [];
  pos = skipWs(masked, pos + 6);
  if (matchWord(masked, pos, "DISTINCT")) pos = skipWs(masked, pos + 8);
  if (matchWord(masked, pos, "ALL")) pos = skipWs(masked, pos + 3);
  const listStart = pos;
  let depth = 0;
  let listEnd = bodyEnd;
  for (let i = listStart; i < bodyEnd; i += 1) {
    const ch = masked[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && matchWord(masked, i, "FROM")) {
      listEnd = i;
      break;
    }
  }
  const items: Array<{ from: number; to: number }> = [];
  let itemStart = listStart;
  depth = 0;
  for (let i = listStart; i <= listEnd; i += 1) {
    const ch = masked[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if ((ch === "," && depth === 0) || i === listEnd) {
      items.push({ from: itemStart, to: i });
      itemStart = i + 1;
    }
  }
  const cols: Array<{ name: string; from: number; to: number }> = [];
  for (const item of items) {
    const raw = masked.slice(item.from, item.to);
    if (!raw.trim() || raw.trim() === "*" || raw.includes(".*")) continue;
    // 末尾空白位置
    let end = item.to;
    while (end > item.from && /\s/.test(masked[end - 1])) end -= 1;
    // 显式 AS alias
    let aliasStart = -1;
    let aliasEnd = end;
    const asMatch = /(?:^|\s)AS\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*$/i.exec(raw);
    if (asMatch) {
      // 以实际匹配到的别名标识符末端反推偏移，兼容换行/Tab 分隔的 `col\n AS alias`
      const aliasName = asMatch[1];
      aliasStart = item.from + raw.trimEnd().length - aliasName.length;
    } else {
      // 简单列 / 限定列（t.col）直接取末段标识符
      const simpleCol = /^\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*$/.exec(raw);
      if (simpleCol) {
        aliasStart = item.from + raw.lastIndexOf(simpleCol[1]);
      } else {
        // 隐式别名（expr alias）
        const tail = /(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)\s*$/.exec(raw);
        if (tail) {
          const candidate = tail[1];
          if (SQL_KEYWORDS.has(candidate.toUpperCase())) continue;
          aliasStart = item.from + raw.lastIndexOf(candidate);
        }
      }
    }
    if (aliasStart < 0) continue;
    while (aliasStart < aliasEnd && /\s/.test(masked[aliasStart])) aliasStart += 1;
    const ident = readIdentifier(masked, aliasStart);
    if (!ident || ident.to > aliasEnd) continue;
    if (SQL_KEYWORDS.has(ident.name.toUpperCase())) continue;
    cols.push({ name: ident.name, from: ident.from, to: ident.to });
  }
  return cols;
}

function parseCteChain(masked: string): { ctes: CteDef[]; outerStart: number } | null {
  let searchFrom = 0;
  while (searchFrom < masked.length) {
    const idx = masked.slice(searchFrom).search(/\bWITH\b/i);
    if (idx < 0) return null;
    const withPos = searchFrom + idx;
    if (!matchWord(masked, withPos, "WITH")) {
      searchFrom = withPos + 4;
      continue;
    }
    // 前一个非空白字符若是标识符/右括号，则可能是其他语法（如 START WITH），跳过
    let pos = skipWs(masked, withPos + 4);
    if (matchWord(masked, pos, "RECURSIVE")) pos = skipWs(masked, pos + 9);
    const ctes: CteDef[] = [];
    let ok = true;
    while (pos < masked.length) {
      const ident = readIdentifier(masked, pos);
      if (!ident) {
        ok = false;
        break;
      }
      const name = ident.name;
      pos = skipWs(masked, ident.to);
      let columns: Array<{ name: string; from: number; to: number }> = [];
      if (masked[pos] === "(") {
        const close = findMatchingParen(masked, pos);
        if (close < 0) {
          ok = false;
          break;
        }
        let cpos = skipWs(masked, pos + 1);
        while (cpos < close) {
          const col = readIdentifier(masked, cpos);
          if (!col) break;
          columns.push(col);
          cpos = skipWs(masked, col.to);
          if (masked[cpos] === ",") cpos = skipWs(masked, cpos + 1);
          else break;
        }
        pos = skipWs(masked, close + 1);
      }
      if (!matchWord(masked, pos, "AS")) {
        ok = false;
        break;
      }
      pos = skipWs(masked, pos + 2);
      if (matchWord(masked, pos, "NOT")) pos = skipWs(masked, pos + 3);
      if (matchWord(masked, pos, "MATERIALIZED")) pos = skipWs(masked, pos + 12);
      if (masked[pos] !== "(") {
        ok = false;
        break;
      }
      const close = findMatchingParen(masked, pos);
      if (close < 0) {
        ok = false;
        break;
      }
      const bodyStart = pos + 1;
      const bodyEnd = close;
      const cols = columns.length > 0 ? columns : deriveSelectColumns(masked, bodyStart, bodyEnd);
      ctes.push({ name, bodyStart, bodyEnd, columns: cols });
      pos = skipWs(masked, close + 1);
      if (masked[pos] === ",") {
        pos = skipWs(masked, pos + 1);
        continue;
      }
      break;
    }
    if (ok && ctes.length > 0) {
      return { ctes, outerStart: pos };
    }
    searchFrom = withPos + 4;
  }
  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 外层以非限定形式引用 CTE 列（如 `SELECT c.id, name FROM c`）时视为已使用，避免误淡化。 */
function hasUnqualifiedColumnReference(rest: string, cteName: string, column: string): boolean {
  // 列名与 CTE 名同名时无法区分表引用与列引用，保守跳过
  if (column.toLowerCase() === cteName.toLowerCase()) return false;
  const re = new RegExp(`\\b${escapeRegExp(column)}\\b`, "gi");
  let match: RegExpExecArray | null = re.exec(rest);
  while (match) {
    const start = match.index;
    const end = start + match[0].length;
    const before = rest.slice(0, start).trimEnd();
    const after = rest.slice(end).trimStart();
    const prevChar = before.length > 0 ? before[before.length - 1] : "";
    const nextChar = after.length > 0 ? after[0] : "";
    const isQualifiedColumn = prevChar === ".";
    const isQualifier = nextChar === ".";
    const isTableRef = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s*$/i.test(before);
    if (!isQualifiedColumn && !isQualifier && !isTableRef) return true;
    match = re.exec(rest);
  }
  return false;
}

/** 找出 CTE 中从未被外层限定引用的列，返回其在原文中的位置范围（按 from 升序）。 */
export function findUnusedCteColumns(sql: string): UnusedCteColumn[] {
  const masked = maskSql(sql);
  const parsed = parseCteChain(masked);
  if (!parsed) return [];
  const results: UnusedCteColumn[] = [];
  for (const cte of parsed.ctes) {
    if (cte.columns.length === 0) continue;
    const rest = masked.slice(cte.bodyEnd + 1);
    // CTE 在 FROM/JOIN 中的别名（排除关键字）
    const aliases = new Set<string>([cte.name]);
    const fromRe = new RegExp(
      `(?:\\b(?:FROM|JOIN)\\b|,)\\s+${escapeRegExp(cte.name)}\\b(?:\\s+(?:AS\\s+)?([A-Za-z_$][A-Za-z0-9_$]*))?`,
      "gi",
    );
    let m: RegExpExecArray | null = fromRe.exec(rest);
    let mentioned = false;
    while (m) {
      mentioned = true;
      const alias = m[1];
      if (alias && !SQL_KEYWORDS.has(alias.toUpperCase()) && alias.toLowerCase() !== cte.name.toLowerCase()) {
        aliases.add(alias);
      }
      m = fromRe.exec(rest);
    }
    if (!mentioned) continue;
    let hasStar = false;
    const referenced = new Set<string>();
    for (const alias of aliases) {
      const esc = escapeRegExp(alias);
      if (new RegExp(`\\b${esc}\\s*\\.\\s*\\*`, "i").test(rest)) {
        hasStar = true;
        break;
      }
      const colRe = new RegExp(`\\b${esc}\\s*\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)`, "gi");
      let cm: RegExpExecArray | null = colRe.exec(rest);
      while (cm) {
        referenced.add(cm[1].toLowerCase());
        cm = colRe.exec(rest);
      }
    }
    // 保守策略：出现通配或没有任何限定列引用时不淡化，避免误伤
    if (hasStar || referenced.size === 0) continue;
    for (const col of cte.columns) {
      if (referenced.has(col.name.toLowerCase())) continue;
      if (hasUnqualifiedColumnReference(rest, cte.name, col.name)) continue;
      results.push({ cte: cte.name, column: col.name, from: col.from, to: col.to });
    }
  }
  results.sort((a, b) => a.from - b.from);
  return results;
}
