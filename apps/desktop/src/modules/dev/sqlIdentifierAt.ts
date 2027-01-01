import type { SQLNamespace } from "@codemirror/lang-sql";

/** 解析出的可跳转表引用（`database === null` 表示当前活跃库下的未限定表名）。 */
export interface SqlTableRef {
  database: string | null;
  table: string;
}

function isChainChar(ch: string): boolean {
  return /[A-Za-z0-9_$\u0080-\uFFFF.`"[\]]/.test(ch);
}

function unquoteIdent(part: string): string {
  const trimmed = part.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') return trimmed.slice(1, -1).replace(/""/g, '"');
    if (first === "`" && last === "`") return trimmed.slice(1, -1).replace(/``/g, "`");
    if (first === "[" && last === "]") return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 取光标/点击位置所属的点分标识符链（如 `shop.orders`、`orders.id`），支持引号标识符。 */
export function identifierChainAt(sql: string, offset: number): string[] {
  if (!sql) return [];
  let pos = Math.min(Math.max(offset, 0), sql.length);
  if (pos >= sql.length || !isChainChar(sql[pos])) {
    if (pos > 0 && isChainChar(sql[pos - 1])) {
      pos -= 1;
    } else {
      return [];
    }
  }
  let left = pos;
  while (left > 0 && isChainChar(sql[left - 1])) left -= 1;
  let right = pos + 1;
  while (right < sql.length && isChainChar(sql[right])) right += 1;
  const chain = sql.slice(left, right).replace(/^\.+|\.+$/g, "");
  if (!chain) return [];
  return chain
    .split(".")
    .map(unquoteIdent)
    .filter((part) => part.length > 0);
}

function isNamespaceObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 将标识符链解析为 Schema 中真实存在的表引用；列名或别名返回 null。 */
export function resolveTableRefFromSchema(
  schema: SQLNamespace,
  parts: string[],
): SqlTableRef | null {
  if (!schema || Array.isArray(schema) || parts.length === 0) return null;
  const root = schema as Record<string, unknown>;
  if (parts.length >= 3) {
    const [db, table] = parts;
    const dbNode = root[db];
    if (isNamespaceObject(dbNode) && Object.hasOwn(dbNode, table)) {
      return { database: db, table };
    }
  }
  if (parts.length >= 2) {
    const [first, second] = parts;
    const firstNode = root[first];
    if (isNamespaceObject(firstNode) && Object.hasOwn(firstNode, second)) {
      return { database: first, table: second };
    }
    if (Array.isArray(firstNode)) {
      return { database: null, table: first };
    }
    return null;
  }
  if (Array.isArray(root[parts[0]])) {
    return { database: null, table: parts[0] };
  }
  return null;
}
