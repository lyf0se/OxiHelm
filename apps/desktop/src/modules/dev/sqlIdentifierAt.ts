import type { SQLNamespace } from "@codemirror/lang-sql";

/** 解析出的可跳转表引用（`database === null` 表示当前活跃库/schema 下的未限定表名）。 */
export interface SqlTableRef {
  database: string | null;
  table: string;
}

/** 未加引号标识符字符：字母/数字/下划线/美元符及非 ASCII 字符。 */
function isUnquotedIdentChar(ch: string): boolean {
  return /[\w$]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

/** 解析单个标识符段（支持双引号/反引号双写转义与 SQL Server 方括号 `]]` 转义）。 */
function readIdentSegment(
  sql: string,
  start: number,
): { value: string; end: number } | null {
  const first = sql[start];
  if (first === undefined) return null;
  if (first === '"' || first === "`") {
    let i = start + 1;
    let value = "";
    while (i < sql.length) {
      const ch = sql[i];
      if (ch === first) {
        if (sql[i + 1] === first) {
          value += first;
          i += 2;
          continue;
        }
        return { value, end: i + 1 };
      }
      value += ch;
      i += 1;
    }
    return null;
  }
  if (first === "[") {
    let i = start + 1;
    let value = "";
    while (i < sql.length) {
      const ch = sql[i];
      if (ch === "]") {
        if (sql[i + 1] === "]") {
          value += "]";
          i += 2;
          continue;
        }
        return { value, end: i + 1 };
      }
      value += ch;
      i += 1;
    }
    return null;
  }
  if (!isUnquotedIdentChar(first)) return null;
  let i = start + 1;
  while (i < sql.length && isUnquotedIdentChar(sql[i])) i += 1;
  return { value: sql.slice(start, i), end: i };
}

function skipSpaces(sql: string, pos: number): number {
  let i = pos;
  while (i < sql.length && /\s/.test(sql[i])) i += 1;
  return i;
}

/**
 * 从 `start` 处解析点分标识符链（`a.b.c` / `"my.schema"."my.table"` / `[dbo].[t]`）。
 * 引号/反引号/方括号包裹的段按整体解析，段内点号不会被拆开；返回去引号后的各段与链结束下标。
 */
export function readIdentifierChain(
  sql: string,
  start: number,
): { parts: string[]; start: number; end: number } | null {
  const first = readIdentSegment(sql, start);
  if (!first) return null;
  const parts = [first.value];
  let end = first.end;
  let cursor = first.end;
  for (;;) {
    const dotPos = skipSpaces(sql, cursor);
    if (sql[dotPos] !== ".") break;
    const segStart = skipSpaces(sql, dotPos + 1);
    const seg = readIdentSegment(sql, segStart);
    if (!seg) break;
    parts.push(seg.value);
    end = seg.end;
    cursor = seg.end;
  }
  return { parts, start, end };
}

/**
 * 取光标/点击位置所属的点分标识符链（如 `shop.orders`、`orders.id`、`"sales"."orders"`）。
 * 引号标识符整体解析（内部点号不拆分）；单引号字符串字面量与注释内的文本不会产生命中。
 */
export function identifierChainAt(sql: string, offset: number): string[] {
  if (!sql) return [];
  const target = Math.min(Math.max(offset, 0), sql.length);
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      // 跳过单引号字符串字面量（'' 为转义）
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    const chain = readIdentifierChain(sql, i);
    if (chain) {
      if (chain.start <= target && target <= chain.end) {
        return chain.parts;
      }
      i = chain.end;
      continue;
    }
    i += 1;
  }
  return [];
}

/** 将可能带引号与 schema 限定的标识符拆为去引号后的段（如 `"sales"."orders"` → `["sales","orders"]`）。 */
export function splitQualifiedIdentifier(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const chain = readIdentifierChain(trimmed, 0);
  return chain ? chain.parts : [trimmed];
}

function isNamespaceObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 将标识符链解析为 Schema 中真实存在的表引用；列名、别名或未知限定返回 null。
 *
 * `SQLNamespace` 形态：`{ [schemaOrDb]: { [table]: Completion[] }, [activeTable]: Completion[] }`。
 * - `schema.table` / `schema.table.column`：首段必须是命名空间对象且第二段为表叶子数组；
 *   未知 schema 不会回退到顶层同名表；
 * - `table.column`：首段是顶层提升的活跃表（Completion[]）；
 * - `table`：仅命中顶层提升的活跃表。
 */
export function resolveTableRefFromSchema(
  schema: SQLNamespace,
  parts: string[],
): SqlTableRef | null {
  if (!schema || Array.isArray(schema) || parts.length === 0) return null;
  const root = schema as Record<string, unknown>;
  if (parts.length >= 2) {
    const [first, second] = parts;
    const firstNode = root[first];
    if (isNamespaceObject(firstNode)) {
      if (Object.hasOwn(firstNode, second) && Array.isArray(firstNode[second])) {
        return { database: first, table: second };
      }
      return null;
    }
    if (Array.isArray(firstNode)) {
      return { database: null, table: first };
    }
    return null;
  }
  return Array.isArray(root[parts[0]]) ? { database: null, table: parts[0] } : null;
}
