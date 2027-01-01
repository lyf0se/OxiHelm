import type { SqlKeywordCase } from "../../lib/theme";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbObjectNode,
  DbQueryResult,
  DbTableStructure,
} from "../../types/oxihelm";
import { quoteTableIdent } from "../devSqlMutation";
import { formatSqlWithLexer } from "./sqlFormatLexer";

/** 表查看器单页最大行数（与后端预览上限一致）。 */
export const MAX_TABLE_PAGE_SIZE = 2000;

export interface SqlQueryTab {
  id: string;
  kind: "query";
  title: string;
  sql: string;
}

export interface TableViewerTab {
  id: string;
  kind: "table";
  title: string;
  database: string;
  tableName: string;
  isView?: boolean;
  whereClause: string;
  orderByClause: string;
  page: number;
  pageSize: number;
  viewMode: "data" | "structure" | "ddl";
  result: DbQueryResult | null;
  structure: DbTableStructure | null;
  loading: boolean;
  loadingStructure: boolean;
  lastSql: string;
}

export type DevTab = SqlQueryTab | TableViewerTab;

export const DB_KINDS: ConnectionKind[] = [
  "mysql",
  "mariadb",
  "sqlite",
  "redis",
  "postgres",
  "mongodb",
  "clickhouse",
  "sqlserver",
  "oracle",
];

export const DB_KIND_STYLE: Record<string, { badge: string; bg: string }> = {
  mysql: { badge: "MySQL", bg: "#00618A" },
  mariadb: { badge: "MariaDB", bg: "#003545" },
  postgres: { badge: "PG", bg: "#336791" },
  sqlite: { badge: "SQLite", bg: "#0284C7" },
  redis: { badge: "Redis", bg: "#DC382D" },
  mongodb: { badge: "MongoDB", bg: "#13AA52" },
  clickhouse: { badge: "ClickHouse", bg: "#D97706" },
  sqlserver: { badge: "SQL Server", bg: "#CC2927" },
  oracle: { badge: "Oracle", bg: "#F80000" },
};

export const REDIS_TYPE_BADGE: Record<string, string> = {
  string: "bg-accent-soft text-accent",
  hash: "bg-blue-500/15 text-blue-400",
  list: "bg-amber-500/15 text-amber-400",
  set: "bg-purple-500/15 text-purple-400",
  zset: "bg-pink-500/15 text-pink-400",
  stream: "bg-teal-500/15 text-teal-300",
  json: "bg-lime-500/15 text-lime-300",
  rejson: "bg-lime-500/15 text-lime-300",
  "rejson-rl": "bg-lime-500/15 text-lime-300",
};

export const SQL_KEYWORDS = [
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "ON",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "DISTINCT",
  "COUNT",
  "SUM",
  "AVG",
  "MAX",
  "MIN",
  "AND",
  "OR",
  "NOT",
  "NULL",
  "IS",
  "IN",
  "LIKE",
  "BETWEEN",
  "SHOW",
  "DESC",
  "EXPLAIN",
  "CREATE",
  "ALTER",
  "DROP",
];

export const REDIS_DB_INDICES = Array.from({ length: 16 }, (_, idx) => idx);

export function formatCellValue(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function escapeCsvField(raw: string): string {
  if (raw.includes(",") || raw.includes('"') || raw.includes("\n") || raw.includes("\r")) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportResultCsv(res: DbQueryResult, prefix: string): void {
  if (res.columns.length === 0) return;
  const header = res.columns.map(escapeCsvField).join(",");
  const lines = res.rows.map((row) =>
    row
      .map((cell) => escapeCsvField(cell === null || cell === undefined ? "" : formatCellValue(cell)))
      .join(","),
  );
  triggerDownload(
    `${prefix}_${Date.now()}.csv`,
    [header, ...lines].join("\n"),
    "text/csv;charset=utf-8",
  );
}

export function exportResultJson(res: DbQueryResult, prefix: string): void {
  if (res.columns.length === 0) return;
  const objects = res.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    res.columns.forEach((col, i) => {
      obj[col] = row[i];
    });
    return obj;
  });
  triggerDownload(
    `${prefix}_${Date.now()}.json`,
    JSON.stringify(objects, null, 2),
    "application/json;charset=utf-8",
  );
}

export function defaultSqlForKind(kind: ConnectionKind): string {
  if (kind === "sqlite") {
    return "SELECT name, type FROM sqlite_master WHERE type IN ('table','view');";
  }
  if (kind === "mysql" || kind === "mariadb") {
    return "SELECT VERSION() AS version, DATABASE() AS current_db;";
  }
  if (kind === "postgres") {
    return "SELECT version() AS version, current_database() AS current_db;";
  }
  if (kind === "clickhouse") {
    return "SELECT version() AS version, currentDatabase() AS current_db;";
  }
  if (kind === "sqlserver") {
    return "SELECT CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(64)) AS version, DB_NAME() AS current_db;";
  }
  return "SELECT 1 AS ping;";
}

export function defaultSqlTabs(kind: ConnectionKind): DevTab[] {
  return [{ id: "q-1", kind: "query", title: "查询 1", sql: defaultSqlForKind(kind) }];
}

/** 提取现有查询标签的最大递增序号，避免关闭前序标签后出现重复编号。 */
export function nextQueryTabNumber(tabs: DevTab[]): number {
  let maxNum = 0;
  for (const t of tabs) {
    if (t.kind !== "query") continue;
    const m = t.title.match(/^查询\s*(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return maxNum + 1;
}

export function isSystemDb(kind: ConnectionKind, dbName: string): boolean {
  const lower = dbName.toLowerCase();
  if (kind === "mysql" || kind === "mariadb") {
    return ["information_schema", "performance_schema", "mysql", "sys"].includes(lower);
  }
  if (kind === "postgres") {
    return ["template0", "template1"].includes(lower);
  }
  if (kind === "clickhouse") {
    return ["system", "information_schema"].includes(lower);
  }
  if (kind === "sqlserver") {
    return ["master", "tempdb", "model", "msdb"].includes(lower);
  }
  if (kind === "mongodb") {
    return ["admin", "local", "config"].includes(lower);
  }
  return false;
}

/** 构造表查看器分页查询 SQL；无附加条件且首屏时保持简洁形式，SQL Server 自动生成 TOP / OFFSET FETCH。 */
export function buildTableSelectSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  whereClause: string,
  orderByClause: string,
  page: number,
  pageSize: number,
): string {
  const ident = quoteTableIdent(kind, database, tableName);
  const cleanWhere = whereClause.trim();
  const cleanOrder = orderByClause.trim();
  const safePage = Math.max(1, page);
  const safeSize = Math.min(MAX_TABLE_PAGE_SIZE, Math.max(1, pageSize));
  const offset = (safePage - 1) * safeSize;

  if (kind === "sqlserver") {
    if (offset === 0) {
      let sql = `SELECT TOP ${safeSize} * FROM ${ident}`;
      if (cleanWhere) sql += ` WHERE ${cleanWhere}`;
      if (cleanOrder) sql += ` ORDER BY ${cleanOrder}`;
      return `${sql};`;
    }
    let sql = `SELECT * FROM ${ident}`;
    if (cleanWhere) sql += ` WHERE ${cleanWhere}`;
    sql += ` ORDER BY ${cleanOrder || "(SELECT NULL)"} OFFSET ${offset} ROWS FETCH NEXT ${safeSize} ROWS ONLY`;
    return `${sql};`;
  }

  let sql = `SELECT * FROM ${ident}`;
  if (cleanWhere) {
    sql += ` WHERE ${cleanWhere}`;
  }
  if (cleanOrder) {
    sql += ` ORDER BY ${cleanOrder}`;
  }
  sql += ` LIMIT ${safeSize}`;
  if (offset > 0) {
    sql += ` OFFSET ${offset}`;
  }
  return `${sql};`;
}

/**
 * 将各数据库引擎原始版本字符串提炼为紧凑徽标文案（如 PostgreSQL 18.6 完整编译横幅 → v18.6），
 * 防止超长版本横幅挤压左侧 SQL 多标签栏，完整信息保留在 title 悬浮提示中。
 */
export function formatCompactServerVersion(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const pgMatch = trimmed.match(/^PostgreSQL\s+(\d+(?:\.\d+)*)/i);
  if (pgMatch) return `v${pgMatch[1]}`;
  const leadingVer = trimmed.match(/^v?(\d+(?:\.\d+)*)/i);
  if (leadingVer) return `v${leadingVer[1]}`;
  return trimmed.length > 20 ? `${trimmed.slice(0, 20)}…` : trimmed;
}

/** 解析 Redis `INFO keyspace` 输出中的各逻辑库键数量（如 `db0:keys=12,expires=1`）。 */
export function parseRedisKeyspace(output: unknown): Record<number, number> {
  if (typeof output !== "string" || !output.trim()) return {};
  const counts: Record<number, number> = {};
  for (const line of output.split(/\r?\n/)) {
    const m = line.trim().match(/^db(\d+):keys=(\d+)/i);
    if (m) {
      counts[Number(m[1])] = Number(m[2]);
    }
  }
  return counts;
}

/** 读取 Redis 连接配置的默认逻辑库索引（0–15，非法或空值回退 db0）。 */
export function getDefaultRedisDb(conn: ConnectionSummary): number {
  const parsed = conn.database ? Number.parseInt(conn.database.trim(), 10) : 0;
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 15 ? parsed : 0;
}

/** 依据结果集样本推断列类型徽标（用于表结构未返回前的兜底显示）。 */
export function inferColumnType(rows: unknown[][], colIdx: number): string {
  const limit = Math.min(rows.length, 20);
  for (let i = 0; i < limit; i++) {
    const val = rows[i]?.[colIdx];
    if (val === null || val === undefined) continue;
    if (typeof val === "boolean") return "BOOL";
    if (typeof val === "number") return Number.isInteger(val) ? "INT" : "FLOAT";
    if (typeof val === "object") return "JSON";
    if (typeof val === "string") {
      if (/^-?\d+$/.test(val.trim())) return "INT";
      if (/^-?\d+\.\d+$/.test(val.trim())) return "FLOAT";
      return "TEXT";
    }
    return "TEXT";
  }
  return "NULL";
}

/** 提取光标位置前的最后一个标识符前缀，供自动补全匹配。 */
export function extractPrefixAtCursor(text: string, cursor: number): { start: number; prefix: string } {
  const before = text.slice(0, cursor);
  const m = before.match(/([a-zA-Z_][a-zA-Z0-9_]*)$/);
  if (!m) return { start: cursor, prefix: "" };
  return { start: cursor - m[1].length, prefix: m[1] };
}

/** 轻量 SQL 关键字分行格式化，遵循数据库偏好设置。 */
export function simpleFormatSql(
  raw: string,
  keywordCase: SqlKeywordCase = "upper",
  indentSpaces = 2,
): string {
  return formatSqlWithLexer(raw, keywordCase, indentSpaces);
}

/** 去掉标识符外层引号（`"x"` / `` `x` `` / `[x]`）并还原转义的双写引号。 */
function unquoteIdentSegment(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      return trimmed.slice(1, -1).replace(/""/g, '"');
    }
    if (first === "`" && last === "`") {
      return trimmed.slice(1, -1).replace(/``/g, "`");
    }
    if (first === "[" && last === "]") {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** 取限定名的最后一段（兼容带引号且含点号的标识符）。 */
function lastQualifiedSegment(raw: string): string {
  const parts: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === quote) {
        if (quote === "[" ? raw[i + 1] === "]" : raw[i + 1] === quote) {
          buf += raw[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ".") {
      parts.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  const tail = parts[parts.length - 1] ?? "";
  return unquoteIdentSegment(tail);
}

function sameTableRef(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

const TRIGGER_IDENT_PATTERN =
  '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_\\u0080-\\uFFFF][\\w$\\u0080-\\uFFFF]*)';
const TRIGGER_ON_TABLE_RE = new RegExp(
  `\\bON\\s+(?:${TRIGGER_IDENT_PATTERN}\\s*\\.\\s*)*(${TRIGGER_IDENT_PATTERN})`,
  "i",
);

/** 仅在驱动未提供 `parentTable` 时，从定义文本中按词边界解析 `ON [schema.]table` 引用的表名。 */
function definitionReferencesTable(definition: string, tableName: string): boolean {
  const match = TRIGGER_ON_TABLE_RE.exec(definition);
  if (!match) return false;
  return sameTableRef(unquoteIdentSegment(match[1]), tableName);
}

/**
 * 从已加载的对象树元数据中找出当前表关联的触发器。
 * 严格以驱动返回的 `parentTable` 为准（整名或限定名末段精确相等，不做子串匹配）；
 * 仅当 `parentTable` 缺失时才回退到对定义文本的词边界解析。
 */
export function findTableTriggers(
  schemasByConn: Record<string, { databases: Array<{ name: string; objects?: DbObjectNode[] }> }>,
  connId: string,
  database: string,
  tableName: string,
): DbObjectNode[] {
  return (schemasByConn[connId]?.databases.find((d) => d.name === database)?.objects ?? []).filter(
    (obj) => {
      if (obj.objectType.toUpperCase() !== "TRIGGER") return false;
      const parent = (obj.parentTable ?? "").trim();
      if (parent.length > 0) {
        const parentNoQuotes = unquoteIdentSegment(parent);
        if (sameTableRef(parent, tableName) || sameTableRef(parentNoQuotes, tableName)) {
          return true;
        }
        if (sameTableRef(parent, `${database}.${tableName}`)) return true;
        return sameTableRef(lastQualifiedSegment(parent), tableName);
      }
      return obj.definition ? definitionReferencesTable(obj.definition, tableName) : false;
    },
  );
}
