import type {
  ConnectionKind,
  DbColumnMeta,
  DbTableStructure,
} from "../types/oxihelm";

/** 单条待插入字段状态（用于生成 INSERT 语句）。 */
export interface InsertFieldSpec {
  column: string;
  value: string;
  isNull: boolean;
  useDefault: boolean;
  meta?: DbColumnMeta;
}

/** 单条已修改字段状态（用于生成 UPDATE SET 子句）。 */
export interface UpdateFieldSpec {
  column: string;
  value: string;
  isNull: boolean;
  meta?: DbColumnMeta;
}

/** 行定位 WHERE 条件构造结果。 */
export interface RowWhereResult {
  clause: string;
  usedPrimaryKey: boolean;
  pkColumns: string[];
  skippedColumns: string[];
}

/** 行单元格转编辑表单初始值结果。 */
export interface CellEditorDraft {
  value: string;
  isNull: boolean;
}

/** 单行多列待提交修改映射（列名 → 新草稿值）。 */
export type PendingRowEditsMap = Record<string, CellEditorDraft>;

/** 单条行内新增记录的字段草稿。 */
export interface PendingInsertFieldDraft {
  value: string;
  isNull: boolean;
  useDefault: boolean;
}

/** 单条待提交行内新增记录。 */
export interface PendingInsertRowSpec {
  tempId: string;
  fields: Record<string, PendingInsertFieldDraft>;
}

/** 单条批量 INSERT 执行项。 */
export interface BatchRowInsertItem {
  tempId: string;
  sql: string;
  includedCount: number;
}

/** 单行批量 UPDATE 执行项。 */
export interface BatchRowUpdateItem {
  rowIndex: number;
  sql: string;
  changedCount: number;
  usedPrimaryKey: boolean;
}

/** 表查看器多行暂存修改的批量 SQL 构造计划。 */
export interface BatchRowUpdatePlan {
  items: BatchRowUpdateItem[];
  errors: { rowIndex: number; reason: string }[];
  totalChanges: number;
  hasNonPkFallback: boolean;
}

const NUMERIC_BASE_TYPES = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "integer",
  "bigint",
  "int2",
  "int4",
  "int8",
  "serial",
  "smallserial",
  "bigserial",
  "float",
  "float4",
  "float8",
  "double",
  "real",
  "decimal",
  "numeric",
  "dec",
  "fixed",
  "year",
  "number",
]);

const BOOLEAN_BASE_TYPES = new Set(["bool", "boolean"]);

const JSON_BASE_TYPES = new Set(["json", "jsonb"]);

const BINARY_BASE_TYPES = new Set([
  "bytea",
  "blob",
  "tinyblob",
  "mediumblob",
  "longblob",
  "binary",
  "varbinary",
]);

const MULTILINE_BASE_TYPES = new Set([
  "text",
  "tinytext",
  "mediumtext",
  "longtext",
  "clob",
  "json",
  "jsonb",
  "xml",
]);

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const BINARY_PLACEHOLDER_RE = /^(?:<(?:BINARY|BLOB|NUMERIC)\s+\d+\s*(?:bytes|B)>|0x[0-9A-Fa-f]*(?:\.\.\.)?\s*\(\d+\s*B\)|0x(?:[0-9A-F]{2})*)$/;

/** 提取列类型小写基础类型名（自动剔除精度括号、unsigned 与尾部空白；数组类型保留 `[]`）。 */
export function extractBaseSqlType(dataType?: string): string {
  if (!dataType) return "";
  const lower = dataType.trim().toLowerCase();
  if (!lower) return "";
  if (lower.endsWith("[]") || lower.startsWith("array")) {
    return lower;
  }
  if (lower.startsWith("double precision")) {
    return "double";
  }
  const match = lower.match(/^([a-z0-9_]+)/);
  return match ? match[1] : lower;
}

/** 判断是否为标量数值类型（自动排除 PostgreSQL 数组 `integer[]` 与 `interval`）。 */
export function isNumericSqlType(dataType?: string): boolean {
  const base = extractBaseSqlType(dataType);
  if (!base || base.endsWith("[]")) return false;
  return NUMERIC_BASE_TYPES.has(base);
}

/** 判断是否为布尔类型。 */
export function isBooleanSqlType(dataType?: string): boolean {
  const base = extractBaseSqlType(dataType);
  if (!base || base.endsWith("[]")) return false;
  return BOOLEAN_BASE_TYPES.has(base);
}

/** 判断是否为 JSON / JSONB 类型。 */
export function isJsonSqlType(dataType?: string): boolean {
  const base = extractBaseSqlType(dataType);
  if (!base || base.endsWith("[]")) return false;
  return JSON_BASE_TYPES.has(base);
}

/** 判断是否为二进制大对象类型。 */
export function isBinarySqlType(dataType?: string): boolean {
  const base = extractBaseSqlType(dataType);
  if (!base || base.endsWith("[]")) return false;
  return BINARY_BASE_TYPES.has(base);
}

/** 判断是否适合默认以多行文本框编辑。 */
export function isMultilineOrLongSqlType(dataType?: string): boolean {
  const base = extractBaseSqlType(dataType);
  if (!base) return false;
  return MULTILINE_BASE_TYPES.has(base);
}

/** 判断单元格值是否为驱动返回的二进制/未解码占位字符串。 */
export function isBinaryPlaceholder(value: unknown): boolean {
  return typeof value === "string" && BINARY_PLACEHOLDER_RE.test(value);
}

/** 判断列在新增记录时是否具备自增或数据库默认值。 */
export function columnHasAutoDefault(kind: ConnectionKind, meta?: DbColumnMeta): boolean {
  if (!meta) return false;
  const extra = (meta.extra ?? "").toLowerCase();
  if (
    extra.includes("auto_increment") ||
    extra.includes("identity") ||
    extra.includes("generated")
  ) {
    return true;
  }
  if (meta.defaultValue !== null && meta.defaultValue !== undefined && meta.defaultValue !== "") {
    return true;
  }
  if (
    kind === "sqlite" &&
    meta.isPrimaryKey &&
    /^int(?:eger)?$/i.test(meta.dataType.trim())
  ) {
    return true;
  }
  return false;
}

/** 按数据库方言安全引用表标识符（内部引号翻倍转义）。 */
export function quoteTableIdent(
  kind: ConnectionKind,
  database: string,
  tableName: string,
): string {
  if (kind === "mysql" || kind === "mariadb" || kind === "clickhouse") {
    const qDb = `\`${database.replace(/`/g, "``")}\``;
    const qTbl = `\`${tableName.replace(/`/g, "``")}\``;
    return database.trim() ? `${qDb}.${qTbl}` : qTbl;
  }
  if (kind === "sqlserver") {
    return tableName
      .split(".")
      .map((seg) => `[${seg.replace(/\]/g, "]]")}]`)
      .join(".");
  }
  if (kind === "postgres") {
    return tableName
      .split(".")
      .map((seg) => `"${seg.replace(/"/g, '""')}"`)
      .join(".");
  }
  return `"${tableName.replace(/"/g, '""')}"`;
}

/** 按数据库方言安全引用单个列名。 */
export function quoteColumnIdent(kind: ConnectionKind, col: string): string {
  if (kind === "mysql" || kind === "mariadb" || kind === "clickhouse") {
    return `\`${col.replace(/`/g, "``")}\``;
  }
  if (kind === "sqlserver") {
    return `[${col.replace(/\]/g, "]]")}]`;
  }
  return `"${col.replace(/"/g, '""')}"`;
}

/**
 * 按方言安全格式化单引号 SQL 字符串字面量：
 * - MySQL / MariaDB 默认开启反斜杠转义，需先转义 `\` 与 `\0` 再翻倍 `'`；
 * - PostgreSQL（standard_conforming_strings=on）与 SQLite 仅需翻倍 `'`，绝不额外加反斜杠。
 */
export function formatSqlStringLiteral(kind: ConnectionKind, text: string): string {
  if (kind === "mysql" || kind === "mariadb") {
    const escaped = text
      .replace(/\\/g, "\\\\")
      .replace(/\0/g, "\\0")
      .replace(/'/g, "''");
    return `'${escaped}'`;
  }
  return `'${text.replace(/'/g, "''")}'`;
}

/** 将表单输入的字符串与 NULL 标志按列元数据转为安全的 SQL 字面量。 */
export function formatSqlInputLiteral(
  kind: ConnectionKind,
  rawValue: string,
  isNull: boolean,
  meta?: DbColumnMeta,
): string {
  if (isNull) return "NULL";

  const trimmed = rawValue.trim();
  if (isBooleanSqlType(meta?.dataType)) {
    const lower = trimmed.toLowerCase();
    if (lower === "true" || lower === "t" || lower === "1" || lower === "yes") {
      return "TRUE";
    }
    if (lower === "false" || lower === "f" || lower === "0" || lower === "no") {
      return "FALSE";
    }
  }

  if (isNumericSqlType(meta?.dataType) && NUMERIC_LITERAL_RE.test(trimmed)) {
    return trimmed;
  }

  return formatSqlStringLiteral(kind, rawValue);
}

/** 将查询结果行中原始单元格值转为用于 WHERE 匹配的 SQL 字面量。 */
export function formatRowCellAsSqlLiteral(
  kind: ConnectionKind,
  value: unknown,
  meta?: DbColumnMeta,
): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : formatSqlStringLiteral(kind, String(value));
  }
  if (typeof value === "object") {
    return formatSqlStringLiteral(kind, JSON.stringify(value));
  }
  const str = String(value);
  if (isNumericSqlType(meta?.dataType) && NUMERIC_LITERAL_RE.test(str.trim())) {
    return str.trim();
  }
  return formatSqlStringLiteral(kind, str);
}

/** 将结果网格中的单元格值转换为行编辑弹窗的初始草稿。 */
export function rowCellToEditorDraft(value: unknown): CellEditorDraft {
  if (value === null || value === undefined) {
    return { value: "", isNull: true };
  }
  if (typeof value === "object") {
    try {
      return { value: JSON.stringify(value, null, 2), isNull: false };
    } catch {
      return { value: String(value), isNull: false };
    }
  }
  if (typeof value === "boolean") {
    return { value: value ? "true" : "false", isNull: false };
  }
  return { value: String(value), isNull: false };
}

/** 将结果网格中的单元格值转换为行内单元格编辑器的初始草稿（JSON 保持紧凑单行）。 */
export function rowCellToInlineDraft(value: unknown): CellEditorDraft {
  if (value === null || value === undefined) {
    return { value: "", isNull: true };
  }
  if (typeof value === "object") {
    try {
      return { value: JSON.stringify(value), isNull: false };
    } catch {
      return { value: String(value), isNull: false };
    }
  }
  if (typeof value === "boolean") {
    return { value: value ? "true" : "false", isNull: false };
  }
  return { value: String(value), isNull: false };
}

/** 判断两份单元格编辑草稿是否语义等价。 */
export function isCellDraftEqual(a: CellEditorDraft, b: CellEditorDraft): boolean {
  if (a.isNull && b.isNull) return true;
  if (a.isNull !== b.isNull) return false;
  return a.value === b.value;
}

/** 判断某列是否可安全用于无主键回落 WHERE 精确等值匹配。 */
function canUseInFallbackWhere(
  kind: ConnectionKind,
  value: unknown,
  meta?: DbColumnMeta,
): boolean {
  if (isBinaryPlaceholder(value)) return false;
  if (isBinarySqlType(meta?.dataType)) return false;
  const base = extractBaseSqlType(meta?.dataType);
  // PostgreSQL 的 `json` 类型未定义 `=` 运算符（仅 `jsonb` 支持等值比较）
  if (kind === "postgres" && base === "json") return false;
  return true;
}

/**
 * 为指定数据行构造安全的 WHERE 定位条件：
 * 1. 优先使用表结构声明的主键列（支持单列与联合主键）；
 * 2. 若无主键，则回落为原行所有可等值比对字段的组合条件（自动跳过二进制占位与 PG json）；
 * 3. 若不存在任何可安全定位的列则返回 null，绝不生成裸 UPDATE / DELETE。
 */
export function buildRowWhereClause(
  kind: ConnectionKind,
  columns: string[],
  row: unknown[],
  structure?: DbTableStructure | null,
): RowWhereResult | null {
  if (columns.length === 0) return null;

  const colIndexMap = new Map<string, number>();
  columns.forEach((col, idx) => {
    colIndexMap.set(col, idx);
  });

  const colMetaMap = new Map<string, DbColumnMeta>();
  for (const col of structure?.columns ?? []) {
    colMetaMap.set(col.name, col);
  }

  const pkCols = (structure?.columns ?? [])
    .filter((c) => c.isPrimaryKey)
    .map((c) => c.name);

  if (
    pkCols.length > 0 &&
    pkCols.every((pk) => {
      const idx = colIndexMap.get(pk);
      return idx !== undefined && !isBinaryPlaceholder(row[idx]);
    })
  ) {
    const preds = pkCols.map((pk) => {
      const idx = colIndexMap.get(pk)!;
      const cell = row[idx];
      const qCol = quoteColumnIdent(kind, pk);
      if (cell === null || cell === undefined) {
        return `${qCol} IS NULL`;
      }
      return `${qCol} = ${formatRowCellAsSqlLiteral(kind, cell, colMetaMap.get(pk))}`;
    });
    return {
      clause: preds.join(" AND "),
      usedPrimaryKey: true,
      pkColumns: pkCols,
      skippedColumns: [],
    };
  }

  const preds: string[] = [];
  const skippedColumns: string[] = [];
  columns.forEach((col, idx) => {
    const cell = row[idx];
    const meta = colMetaMap.get(col);
    if (!canUseInFallbackWhere(kind, cell, meta)) {
      skippedColumns.push(col);
      return;
    }
    const qCol = quoteColumnIdent(kind, col);
    if (cell === null || cell === undefined) {
      preds.push(`${qCol} IS NULL`);
    } else {
      preds.push(`${qCol} = ${formatRowCellAsSqlLiteral(kind, cell, meta)}`);
    }
  });

  if (preds.length === 0) return null;
  return {
    clause: preds.join(" AND "),
    usedPrimaryKey: false,
    pkColumns: [],
    skippedColumns,
  };
}

/** 构造表数据新增 SQL（自动跳过勾选「使用默认值」的列）。 */
export function buildTableInsertSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  fields: InsertFieldSpec[],
): { sql: string; includedCount: number } {
  const tableIdent = quoteTableIdent(kind, database, tableName);
  const included = fields.filter((f) => !f.useDefault);

  if (included.length === 0) {
    if (kind === "mysql" || kind === "mariadb") {
      if (fields.length > 0) {
        const firstCol = quoteColumnIdent(kind, fields[0].column);
        return {
          sql: `INSERT INTO ${tableIdent} (${firstCol}) VALUES (DEFAULT);`,
          includedCount: 0,
        };
      }
      return { sql: `INSERT INTO ${tableIdent} () VALUES ();`, includedCount: 0 };
    }
    return { sql: `INSERT INTO ${tableIdent} DEFAULT VALUES;`, includedCount: 0 };
  }

  const colsSql = included.map((f) => quoteColumnIdent(kind, f.column)).join(", ");
  const valsSql = included
    .map((f) => formatSqlInputLiteral(kind, f.value, f.isNull, f.meta))
    .join(", ");

  return {
    sql: `INSERT INTO ${tableIdent} (${colsSql}) VALUES (${valsSql});`,
    includedCount: included.length,
  };
}

/** 将表查看器中多条暂存行内新记录转换为逐条 `INSERT INTO ...;` 执行项。 */
export function buildBatchRowInsertStatements(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  columns: string[],
  insertRows: PendingInsertRowSpec[],
  structure?: DbTableStructure | null,
): BatchRowInsertItem[] {
  if (columns.length === 0 || insertRows.length === 0) return [];
  const colMetaMap = new Map<string, DbColumnMeta>();
  for (const col of structure?.columns ?? []) {
    colMetaMap.set(col.name, col);
  }

  return insertRows.map((row) => {
    const specs: InsertFieldSpec[] = columns.map((col) => {
      const meta = colMetaMap.get(col);
      const draft = row.fields[col] ?? {
        value: "",
        isNull: meta?.nullable === true,
        useDefault: columnHasAutoDefault(kind, meta),
      };
      return {
        column: col,
        value: draft.value,
        isNull: draft.isNull,
        useDefault: draft.useDefault,
        meta,
      };
    });
    const built = buildTableInsertSql(kind, database, tableName, specs);
    return {
      tempId: row.tempId,
      sql: built.sql,
      includedCount: built.includedCount,
    };
  });
}

/** 构造表数据更新 SQL（仅更新已修改列，严格要求非空 WHERE 条件）。 */
export function buildTableUpdateSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  changes: UpdateFieldSpec[],
  whereClause: string,
  usedPrimaryKey: boolean,
): string | null {
  const cleanWhere = whereClause.trim();
  if (changes.length === 0 || !cleanWhere) return null;

  const tableIdent = quoteTableIdent(kind, database, tableName);
  const setSql = changes
    .map(
      (c) =>
        `${quoteColumnIdent(kind, c.column)} = ${formatSqlInputLiteral(
          kind,
          c.value,
          c.isNull,
          c.meta,
        )}`,
    )
    .join(", ");

  const limitSql =
    !usedPrimaryKey && (kind === "mysql" || kind === "mariadb") ? " LIMIT 1" : "";
  return `UPDATE ${tableIdent} SET ${setSql} WHERE ${cleanWhere}${limitSql};`;
}

/** 构造表数据删除 SQL（严格要求非空 WHERE 条件，无主键 MySQL/MariaDB 自动附带 LIMIT 1）。 */
export function buildTableDeleteSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  whereClause: string,
  usedPrimaryKey: boolean,
): string | null {
  const cleanWhere = whereClause.trim();
  if (!cleanWhere) return null;

  const tableIdent = quoteTableIdent(kind, database, tableName);
  const limitSql =
    !usedPrimaryKey && (kind === "mysql" || kind === "mariadb") ? " LIMIT 1" : "";
  return `DELETE FROM ${tableIdent} WHERE ${cleanWhere}${limitSql};`;
}

/**
 * 将表查看器中多行、多列的暂存修改合并为逐行单条 `UPDATE ... SET ... WHERE ...;` 执行计划。
 * 同一行修改多列自动合并为一条 UPDATE；无安全 WHERE 定位的行会被单独记录到 `errors` 而不放行。
 */
export function buildBatchRowUpdateStatements(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  columns: string[],
  rows: unknown[][],
  pendingByRow: Record<number, PendingRowEditsMap>,
  structure?: DbTableStructure | null,
): BatchRowUpdatePlan {
  const colMetaMap = new Map<string, DbColumnMeta>();
  for (const col of structure?.columns ?? []) {
    colMetaMap.set(col.name, col);
  }

  const items: BatchRowUpdateItem[] = [];
  const errors: { rowIndex: number; reason: string }[] = [];
  let totalChanges = 0;
  let hasNonPkFallback = false;

  const rowIndices = Object.keys(pendingByRow)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);

  for (const rowIndex of rowIndices) {
    const rowEdits = pendingByRow[rowIndex];
    const row = rows[rowIndex];
    if (!row || !rowEdits) continue;

    const changes: UpdateFieldSpec[] = columns
      .filter((col) => Object.prototype.hasOwnProperty.call(rowEdits, col))
      .map((col) => {
        const draft = rowEdits[col];
        return {
          column: col,
          value: draft.value,
          isNull: draft.isNull,
          meta: colMetaMap.get(col),
        };
      });
    if (changes.length === 0) continue;

    const whereInfo = buildRowWhereClause(kind, columns, row, structure);
    if (!whereInfo) {
      errors.push({
        rowIndex,
        reason: `第 ${rowIndex + 1} 行缺少主键且无可精确比对字段，无法生成安全 WHERE 条件`,
      });
      continue;
    }

    const sql = buildTableUpdateSql(
      kind,
      database,
      tableName,
      changes,
      whereInfo.clause,
      whereInfo.usedPrimaryKey,
    );
    if (!sql) continue;

    if (!whereInfo.usedPrimaryKey) {
      hasNonPkFallback = true;
    }
    totalChanges += changes.length;
    items.push({
      rowIndex,
      sql,
      changedCount: changes.length,
      usedPrimaryKey: whereInfo.usedPrimaryKey,
    });
  }

  return {
    items,
    errors,
    totalChanges,
    hasNonPkFallback,
  };
}
