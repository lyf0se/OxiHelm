import type { ConnectionKind } from "../../types/oxihelm";
import { isBinaryPlaceholder } from "../devSqlMutation";

/** 单次源数据读取 / 写入的最大行数上限。 */
export const MAX_TRANSFER_ROWS = 2000;

/** 单次 dbExecuteBatchTx 事务最多写入的行数。 */
export const TRANSFER_BATCH_SIZE = 200;

/** 预览表格最多展示的行数。 */
export const TRANSFER_PREVIEW_ROWS = 10;

/** 清空模式（TRUNCATE / DELETE）不可回滚的显式警示文案。 */
export const TRUNCATE_ROLLBACK_WARNING =
  "警告：清空目标表的 TRUNCATE TABLE / DELETE 会隐式提交且不可回滚，将作为独立第 1 步先于写入执行；若后续写入失败，目标表将保持为空。";

/** 支持跨库表数据传输的关系型方言。 */
export const TRANSFER_DIALECTS = [
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "sqlserver",
  "clickhouse",
  "oracle",
] as const;

export type TransferDialect = (typeof TRANSFER_DIALECTS)[number];

export type TransferMode = "append" | "replace";

/** 显式指定目标方言与待写入行的输入结构。 */
export interface TransferValuesByDialect {
  dialect: ConnectionKind;
  rows: unknown[][];
}

/** 按方言分桶的行集合（取第一个非空方言）。 */
export type DialectRowsMap = Partial<Record<TransferDialect, unknown[][]>> & { dialect?: never };

/** 执行计划摘要中的一端描述。 */
export interface TransferPlanEndpoint {
  connectionName: string;
  database: string;
  table: string;
  mode?: TransferMode;
}

function isMySqlLike(dialect: ConnectionKind): boolean {
  return dialect === "mysql" || dialect === "mariadb" || dialect === "clickhouse";
}

function quoteSegment(dialect: ConnectionKind, segment: string): string {
  if (isMySqlLike(dialect)) {
    return `\`${segment.replace(/`/g, "``")}\``;
  }
  if (dialect === "sqlserver") {
    return `[${segment.replace(/\]/g, "]]")}]`;
  }
  return `"${segment.replace(/"/g, '""')}"`;
}

/**
 * 按方言安全转义库名/表名/列名（支持 `db.table` / `schema.table` 点分路径）。
 * 引号内的分隔符全部翻倍，拒绝空标识符与 NUL 字符，防止标识符逃逸注入。
 */
export function quoteTransferIdentifier(dialect: ConnectionKind, identifier: string): string {
  const trimmed = identifier.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("非法 SQL 标识符：不能为空或包含空字符");
  }
  const segments = trimmed.split(".").map((seg) => seg.trim());
  if (segments.some((seg) => !seg || seg.includes("\0"))) {
    throw new Error(`非法 SQL 标识符路径：${identifier}`);
  }
  return segments.map((seg) => quoteSegment(dialect, seg)).join(".");
}

function normalizeSelectLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit < 1) return 1;
  return Math.min(MAX_TRANSFER_ROWS, Math.floor(limit));
}

/**
 * 生成只读源表采样 SQL：SQL Server 使用 `TOP N`，其余方言使用 `LIMIT N`。
 * N 会被限制在 1..MAX_TRANSFER_ROWS 之间，表名按方言安全引用。
 */
export function buildSourceSelectSql(
  tableName: string,
  dialect: ConnectionKind,
  limit: number,
): string {
  const safeLimit = normalizeSelectLimit(limit);
  const ident = quoteTransferIdentifier(dialect, tableName);
  if (dialect === "sqlserver") {
    return `SELECT TOP ${safeLimit} * FROM ${ident}`;
  }
  if (dialect === "oracle") {
    return `SELECT * FROM ${ident} FETCH FIRST ${safeLimit} ROWS ONLY`;
  }
  return `SELECT * FROM ${ident} LIMIT ${safeLimit}`;
}

/** 按方言转义字符串字面量：MySQL/MariaDB/ClickHouse 转义反斜杠、单引号与 NUL；PG 含反斜杠时用 E'' 保证保真。 */
export function escapeTransferStringLiteral(dialect: ConnectionKind, raw: string): string {
  if (isMySqlLike(dialect)) {
    const escaped = raw.replace(/[\\'\0]/g, (ch) => {
      if (ch === "'") return "''";
      if (ch === "\\") return "\\\\";
      return "\\0";
    });
    return `'${escaped}'`;
  }
  const singleQuoted = raw.replace(/'/g, "''");
  if (dialect === "postgres" && raw.includes("\\")) {
    return `E'${singleQuoted.replace(/\\/g, "\\\\")}'`;
  }
  return `'${singleQuoted}'`;
}

/** 将源数据单元格按方言序列化为安全 SQL 字面量，保持 null / 布尔 / 数字 / 日期保真。 */
export function formatTransferLiteral(dialect: ConnectionKind, value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") {
    if (dialect === "postgres" || dialect === "sqlite") {
      return value ? "TRUE" : "FALSE";
    }
    return value ? "1" : "0";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "NULL";
    return escapeTransferStringLiteral(dialect, value.toISOString());
  }
  if (typeof value === "string") {
    if (isBinaryPlaceholder(value)) {
      throw new Error(
        `源单元格为占位符「${value}」（二进制 BLOB 或高精度数值无法通过前端中转保真写入），已中止以避免写入占位文本；请改用 SQL 转储/导入导出。`,
      );
    }
    return escapeTransferStringLiteral(dialect, value);
  }
  return escapeTransferStringLiteral(dialect, JSON.stringify(value));
}

/** 扫描源行中首个不可保真的二进制/大数占位符单元格（行号、列号从 0 开始）。 */
export function findLossyTransferCell(
  rows: unknown[][],
): { row: number; column: number; value: string } | null {
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    for (let c = 0; c < row.length; c += 1) {
      const value = row[c];
      if (typeof value === "string" && isBinaryPlaceholder(value)) {
        return { row: r, column: c, value };
      }
    }
  }
  return null;
}

function resolveDialectAndRows(
  input: TransferValuesByDialect | DialectRowsMap,
): { dialect: ConnectionKind; rows: unknown[][] } {
  if ("dialect" in input && input.dialect !== undefined) {
    return { dialect: input.dialect, rows: input.rows };
  }
  const map: DialectRowsMap = input;
  for (const dialect of TRANSFER_DIALECTS) {
    const rows = map[dialect];
    if (rows) return { dialect, rows };
  }
  throw new Error("未提供支持方言的数据行");
}

/**
 * 生成目标表的 INSERT 语句（字面量形式，供 dbExecuteBatchTx 在服务端风控后执行）。
 * 单次最多 MAX_TRANSFER_ROWS 行，列数不匹配或超限时直接拒绝。
 */
export function buildTransferInsertSql(
  targetTable: string,
  columns: string[],
  valuesByDialect: TransferValuesByDialect | DialectRowsMap,
): string {
  const { dialect, rows } = resolveDialectAndRows(valuesByDialect);
  if (columns.length === 0) {
    throw new Error("目标表列不能为空");
  }
  if (rows.length === 0) {
    throw new Error("没有可写入的数据行");
  }
  if (rows.length > MAX_TRANSFER_ROWS) {
    throw new Error(`单次传输最多 ${MAX_TRANSFER_ROWS} 行，当前 ${rows.length} 行`);
  }

  const tableIdent = quoteTransferIdentifier(dialect, targetTable);
  const columnList = columns.map((col) => quoteTransferIdentifier(dialect, col)).join(", ");
  const tuples = rows.map((row, idx) => {
    if (row.length !== columns.length) {
      throw new Error(`第 ${idx + 1} 行字段数 ${row.length} 与目标列数 ${columns.length} 不一致`);
    }
    return `(${row.map((cell) => formatTransferLiteral(dialect, cell)).join(", ")})`;
  });
  return `INSERT INTO ${tableIdent} (${columnList}) VALUES\n${tuples.join(",\n")}`;
}

/** 生成清空目标表语句（SQLite 不支持 TRUNCATE，统一降级为无 WHERE 的 DELETE，二者均为 L2 高危语句）。 */
export function buildClearTargetSql(targetTable: string, dialect: ConnectionKind): string {
  const ident = quoteTransferIdentifier(dialect, targetTable);
  return dialect === "sqlite" ? `DELETE FROM ${ident}` : `TRUNCATE TABLE ${ident}`;
}

/** 将源行切分为每批不超过 TRANSFER_BATCH_SIZE 行的批次。 */
export function chunkTransferRows(
  rows: unknown[][],
  batchSize: number = TRANSFER_BATCH_SIZE,
): unknown[][][] {
  if (rows.length > MAX_TRANSFER_ROWS) {
    throw new Error(`单次传输最多 ${MAX_TRANSFER_ROWS} 行，当前 ${rows.length} 行`);
  }
  const size = Math.min(MAX_TRANSFER_ROWS, Math.max(1, Math.floor(batchSize)));
  const batches: unknown[][][] = [];
  for (let i = 0; i < rows.length; i += size) {
    batches.push(rows.slice(i, i + size));
  }
  return batches;
}

/**
 * 构造完整传输执行步骤（每个步骤对应一次 `dbExecuteBatchTx` 调用）：
 * - `append`：仅按 ≤TRANSFER_BATCH_SIZE 行分批写入；
 * - `replace`：`TRUNCATE/DELETE` 独立为第 1 步（隐式提交且不可回滚，绝不与 INSERT 同事务混批），
 *   之后再逐批写入；
 * - 源数据含 `<BINARY N bytes>` / `<NUMERIC N bytes>` 占位符时直接拒绝，避免把占位文本写入目标库。
 */
export function buildTransferBatches(
  targetTable: string,
  columns: string[],
  valuesByDialect: TransferValuesByDialect | DialectRowsMap,
  mode: TransferMode,
): string[][] {
  const { dialect, rows } = resolveDialectAndRows(valuesByDialect);
  if (rows.length > MAX_TRANSFER_ROWS) {
    throw new Error(`单次传输最多 ${MAX_TRANSFER_ROWS} 行，当前 ${rows.length} 行`);
  }
  const lossy = findLossyTransferCell(rows);
  if (lossy) {
    throw new Error(
      `源数据第 ${lossy.row + 1} 行第 ${lossy.column + 1} 列为占位符「${lossy.value}」，前端中转无法保真写入 BLOB/高精度数值，已中止生成 SQL；请改用 SQL 转储/导入导出。`,
    );
  }
  const insertBatches = chunkTransferRows(rows).map((batch) =>
    buildTransferInsertSql(targetTable, columns, { dialect, rows: batch }),
  );
  if (mode !== "replace") {
    return insertBatches.map((sql) => [sql]);
  }
  return [[buildClearTargetSql(targetTable, dialect)], ...insertBatches.map((sql) => [sql])];
}

/** 将全部执行步骤拼接为单次风控评估命令文本（一次总评估覆盖清空与全部写入批次）。 */
export function buildTransferRiskCommand(batches: string[][]): string {
  return batches.flat().join(";\n");
}

function formatPlanEndpoint(endpoint: TransferPlanEndpoint | string): string {
  if (typeof endpoint === "string") return endpoint;
  const db = endpoint.database.trim();
  return `${endpoint.connectionName}/${db ? `${db}.` : ""}${endpoint.table}`;
}

/** 生成可读的跨连接传输执行计划摘要（含行数、执行步骤数、写入模式与一次性风控说明）。 */
export function buildTransferPlanSummary(
  source: TransferPlanEndpoint | string,
  target: TransferPlanEndpoint | string,
  rowCount: number,
  mode?: TransferMode,
): string {
  const count = Number.isFinite(rowCount) ? Math.max(0, Math.floor(rowCount)) : 0;
  const effectiveMode = mode ?? (typeof target !== "string" ? target.mode : undefined) ?? "append";
  const writeBatches = Math.ceil(count / TRANSFER_BATCH_SIZE);
  const totalSteps = effectiveMode === "replace" ? writeBatches + 1 : writeBatches;
  const modeLabel =
    effectiveMode === "replace"
      ? "先清空目标表（TRUNCATE/DELETE 独立为第 1 步且不可回滚）再写入"
      : "仅追加";
  return `传输计划：${formatPlanEndpoint(source)} → ${formatPlanEndpoint(target)}；共 ${count} 行，按每批 ≤${TRANSFER_BATCH_SIZE} 行分 ${totalSteps} 个执行步骤原子提交；模式：${modeLabel}；启动前一次性完成服务端 L1/L2 风控确认。`;
}
