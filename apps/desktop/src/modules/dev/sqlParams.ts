/** 参数化 SQL：识别命名参数 `:name` 并按方言安全替换为 SQL 字面量（跳过字符串、注释、`::` 类型转换与 `:=`）。 */

import type { ConnectionKind } from "../../types/oxihelm";

function isIdentStart(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z_]/.test(ch));
}

function isIdentChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
}

interface ScanDialect {
  /** 仅 MySQL 家族（MySQL / MariaDB / ClickHouse）启用反斜杠字符串转义。 */
  backslashEscapes: boolean;
  /** 仅 MySQL 家族把 `#` 视为行注释（PostgreSQL 的 `#>` / `#>>` 是 JSON 操作符）。 */
  hashComments: boolean;
  mysqlLike: boolean;
}

function dialectFlags(kind?: ConnectionKind): ScanDialect {
  const mysqlLike = kind === "mysql" || kind === "mariadb" || kind === "clickhouse";
  return { backslashEscapes: mysqlLike, hashComments: mysqlLike, mysqlLike };
}

/** 跳过单/双引号或反引号字符串；仅方言启用反斜杠转义时把 `\` 作为转义符，双写引号始终支持。 */
function skipQuoted(sql: string, start: number, quote: string, backslashEscapes: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (backslashEscapes && ch === "\\" && quote !== "`") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** 匹配 PostgreSQL 美元引号标签（`$$` / `$tag$`），非标签返回 null。 */
function matchDollarTag(sql: string, start: number): string | null {
  if (sql[start] !== "$") return null;
  let i = start + 1;
  while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i += 1;
  if (sql[i] !== "$") return null;
  return sql.slice(start, i + 1);
}

/**
 * 按方言扫描 SQL，回调所有命名参数（位于 `:name`）的位置与名称。
 * 跳过：单/双/反引号字符串、`$$` 美元引号、`--` / `/* *\/` 注释（`#` 仅 MySQL 家族）、
 * `::` 类型转换、`:=` 赋值。
 */
function scanParams(
  sql: string,
  dialect: ScanDialect,
  onParam: (start: number, end: number, name: string) => void,
): void {
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, ch, dialect.backslashEscapes);
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        i = close < 0 ? sql.length : close + tag.length;
        continue;
      }
      i += 1;
      continue;
    }
    if ((ch === "-" && next === "-") || (dialect.hashComments && ch === "#")) {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (ch === ":" && next === ":") {
      i += 2;
      continue;
    }
    if (ch === ":" && next === "=") {
      i += 2;
      continue;
    }
    if (ch === ":" && isIdentStart(sql[i + 1])) {
      let j = i + 1;
      while (j < sql.length && isIdentChar(sql[j])) j += 1;
      onParam(i, j, sql.slice(i + 1, j));
      i = j;
      continue;
    }
    i += 1;
  }
}

/** 按出现顺序提取 SQL 中的命名参数名（去重）。`kind` 决定方言词法（默认标准 SQL）。 */
export function extractSqlParams(sql: string, kind?: ConnectionKind): string[] {
  const names: string[] = [];
  scanParams(sql, dialectFlags(kind), (_start, _end, name) => {
    if (!names.includes(name)) names.push(name);
  });
  return names;
}

/** 十进制/科学计数法数值字面量（不含前导零整数，避免吞掉编号类字符串的零填充）。 */
const SQL_NUMBER_PATTERN = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * 将单个参数值格式化为该方言的 SQL 字面量：
 * - `null` → SQL `NULL`；
 * - 纯数值（整数/小数/科学计数法）→ 原样不加引号（适配 `LIMIT :limit` 与整型列）；
 * - 其余 → 字符串字面量（单引号翻倍；MySQL 家族同时转义反斜杠）。
 */
export function formatSqlParamLiteral(value: string | null, kind?: ConnectionKind): string {
  if (value === null) return "NULL";
  const trimmed = value.trim();
  if (SQL_NUMBER_PATTERN.test(trimmed)) return trimmed;
  const { mysqlLike } = dialectFlags(kind);
  const escaped = mysqlLike
    ? value.replaceAll("\\", "\\\\").replaceAll("'", "''")
    : value.replaceAll("'", "''");
  return `'${escaped}'`;
}

/**
 * 将命名参数替换为安全 SQL 字面量；未提供值的参数（含 undefined）保持原样，便于提示补全。
 */
export function substituteSqlParams(
  sql: string,
  values: Record<string, string | null | undefined>,
  kind?: ConnectionKind,
): string {
  let out = "";
  let last = 0;
  scanParams(sql, dialectFlags(kind), (start, end, name) => {
    const value = values[name];
    if (value === undefined) return;
    out += sql.slice(last, start) + formatSqlParamLiteral(value, kind);
    last = end;
  });
  out += sql.slice(last);
  return out;
}
