import type {
  ConnectionKind,
  DbColumnMapping,
  DbColumnMeta,
  DbDataImportConflictMode,
} from "../../types/oxihelm";

/** 写入 SQL 预览输入：基于当前预览行与列映射生成前 N 条写语句（仅展示，不参与实际执行）。 */
export interface ImportSqlPreviewInput {
  kind: ConnectionKind;
  database?: string | null;
  table: string;
  sourceColumns: string[];
  mappings: DbColumnMapping[];
  rows: unknown[][];
  targetColumns: DbColumnMeta[];
  conflictMode: DbDataImportConflictMode;
  maxStatements?: number;
}

export interface ImportSqlPreviewResult {
  sql: string;
  shownRows: number;
  totalRows: number;
  truncated: boolean;
  warning: string | null;
}

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function isMySqlLike(kind: ConnectionKind): boolean {
  return kind === "mysql" || kind === "mariadb";
}

/** 与后端 `data_import.rs::quote_ident` 一致的标识符引用（MySQL 反引号，其余双引号）。 */
function quoteIdent(kind: ConnectionKind, ident: string): string {
  if (isMySqlLike(kind)) {
    return `\`${ident.replace(/`/g, "``")}\``;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

/** 与后端 `data_import.rs::quote_table` 一致的表名引用。 */
function quoteTable(kind: ConnectionKind, database: string | null | undefined, table: string): string {
  if (isMySqlLike(kind)) {
    const db = (database ?? "").trim();
    return db ? `${quoteIdent(kind, db)}.${quoteIdent(kind, table)}` : quoteIdent(kind, table);
  }
  if (kind === "postgres") {
    return table
      .split(".")
      .map((seg) => quoteIdent(kind, seg.trim()))
      .join(".");
  }
  return quoteIdent(kind, table);
}

function quoteStringLiteral(kind: ConnectionKind, raw: string): string {
  if (isMySqlLike(kind)) {
    const escaped = raw
      .replace(/\\/g, "\\\\")
      .replace(/\0/g, "\\0")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/'/g, "''");
    return `'${escaped}'`;
  }
  return `'${raw.replace(/'/g, "''")}'`;
}

function isNumericType(lower: string): boolean {
  return (
    lower.includes("int") ||
    lower.includes("decimal") ||
    lower.includes("numeric") ||
    lower.includes("float") ||
    lower.includes("double") ||
    lower.includes("real") ||
    lower.includes("serial")
  );
}

function isBoolType(lower: string): boolean {
  return lower === "bool" || lower === "boolean";
}

function boolLiteral(kind: ConnectionKind, value: boolean): string {
  if (kind === "sqlite") return value ? "1" : "0";
  return value ? "TRUE" : "FALSE";
}

function formatCellLiteral(
  kind: ConnectionKind,
  value: unknown,
  meta: DbColumnMeta | undefined,
  emptyAsNull: boolean,
): string {
  if (value === null || value === undefined) return "NULL";
  if (value === "" && emptyAsNull) return "NULL";
  if (typeof value === "boolean") return boolLiteral(kind, value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    const trimmed = value.trim();
    const typeLower = (meta?.dataType ?? "").toLowerCase();
    if (isNumericType(typeLower) && NUMERIC_LITERAL_RE.test(trimmed)) return trimmed;
    if (isBoolType(typeLower)) {
      if (trimmed.toLowerCase() === "true" || trimmed === "1") return boolLiteral(kind, true);
      if (trimmed.toLowerCase() === "false" || trimmed === "0") return boolLiteral(kind, false);
    }
    return quoteStringLiteral(kind, value);
  }
  try {
    return quoteStringLiteral(kind, JSON.stringify(value));
  } catch {
    return quoteStringLiteral(kind, String(value));
  }
}

/**
 * 生成数据导入写入 SQL 预览（前 `maxStatements` 条，默认 20 条）。
 * 语义尽量对齐后端 `data_import.rs::build_batch_insert_sql`：相同冲突策略动词与 PostgreSQL ON CONFLICT 子句，
 * 后端实际执行按批多行 INSERT（本预览逐行展示便于审阅列映射与转义）。
 */
export function buildImportSqlPreview(input: ImportSqlPreviewInput): ImportSqlPreviewResult {
  const maxStatements = Math.max(1, input.maxStatements ?? 20);
  const totalRows = input.rows.length;
  const activeMappings = input.mappings.filter((m) => m.targetColumn.trim().length > 0);
  if (activeMappings.length === 0 || totalRows === 0) {
    return {
      sql: "",
      shownRows: 0,
      totalRows,
      truncated: false,
      warning: activeMappings.length === 0 ? "尚未映射任何列，无法生成写入 SQL 预览" : "文件中没有可预览的数据行",
    };
  }

  const targetMap = new Map(input.targetColumns.map((c) => [c.name, c]));
  const pkColumns = input.targetColumns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const targetColumnsList = activeMappings.map((m) => m.targetColumn);
  const warnings: string[] = [];

  let verb = "INSERT INTO";
  let suffix = "";
  if (input.conflictMode === "skip") {
    if (isMySqlLike(input.kind)) verb = "INSERT IGNORE INTO";
    else if (input.kind === "sqlite") verb = "INSERT OR IGNORE INTO";
    else if (input.kind === "postgres") suffix = " ON CONFLICT DO NOTHING";
    else warnings.push("当前目标引擎不支持忽略冲突语法，实际导入按标准 INSERT 执行（冲突将报错/按遇错继续处理）");
  } else if (input.conflictMode === "replace") {
    if (isMySqlLike(input.kind)) {
      verb = "REPLACE INTO";
    } else if (input.kind === "sqlite") {
      verb = "INSERT OR REPLACE INTO";
    } else if (input.kind === "postgres") {
      if (pkColumns.length === 0) {
        warnings.push("目标表未识别到主键，PostgreSQL 冲突覆盖（ON CONFLICT DO UPDATE）需要主键，预览按标准 INSERT 展示");
      } else {
        const pkSql = pkColumns.map((c) => quoteIdent(input.kind, c)).join(", ");
        const updateCols = targetColumnsList
          .filter((c) => !pkColumns.includes(c))
          .map((c) => {
            const q = quoteIdent(input.kind, c);
            return `${q} = EXCLUDED.${q}`;
          });
        suffix =
          updateCols.length > 0
            ? ` ON CONFLICT (${pkSql}) DO UPDATE SET ${updateCols.join(", ")}`
            : ` ON CONFLICT (${pkSql}) DO NOTHING`;
      }
    } else {
      warnings.push("当前目标引擎不支持冲突覆盖语法，实际导入按标准 INSERT 执行（冲突将报错/按遇错继续处理）");
    }
  }

  const qTable = quoteTable(input.kind, input.database, input.table);
  const colsSql = targetColumnsList.map((c) => quoteIdent(input.kind, c)).join(", ");
  const shown = Math.min(totalRows, maxStatements);
  const statements: string[] = [];
  for (let r = 0; r < shown; r += 1) {
    const row = input.rows[r] ?? [];
    const values = activeMappings.map((m) => {
      const srcIdx = input.sourceColumns.indexOf(m.sourceColumn);
      const raw = srcIdx >= 0 ? row[srcIdx] : undefined;
      return formatCellLiteral(input.kind, raw, targetMap.get(m.targetColumn), m.emptyAsNull);
    });
    statements.push(`${verb} ${qTable} (${colsSql}) VALUES (${values.join(", ")})${suffix};`);
  }

  return {
    sql: statements.join("\n"),
    shownRows: shown,
    totalRows,
    truncated: totalRows > shown,
    warning: warnings.length > 0 ? warnings.join("；") : null,
  };
}
