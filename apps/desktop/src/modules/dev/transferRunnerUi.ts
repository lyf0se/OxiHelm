import { buildClearTargetSql, quoteTransferIdentifier } from "./dataTransfer";
import type { ConnectionKind } from "../../types/oxihelm";
import type { TransferWriteMode } from "../../types/transfer";

/** 预览源数据的采样上限（仅用于弹窗预览，不影响 Rust 流式传输的实际行数上限）。 */
export const TRANSFER_PREVIEW_SAMPLE_ROWS = 2000;

/** 合并手动源表与多选批量源表，去空去重；批量选择非空时优先。 */
export function normalizeSelectedSourceTables(manualTable: string, batchTables: string[]): string[] {
  const raw = batchTables.length > 0 ? batchTables : [manualTable];
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** 目标表映射：单表时使用目标表输入框（支持改名/新表），多表批量时同名映射。 */
export function resolveRunnerTargetTables(sourceTables: string[], singleTargetTable: string): string[] {
  if (sourceTables.length === 1) {
    const trimmed = singleTargetTable.trim();
    return [trimmed || sourceTables[0]];
  }
  return sourceTables.map((name) => name.trim());
}

function qualifiedTargetPath(kind: ConnectionKind, database: string | null | undefined, table: string): string {
  const cleanDb = (database ?? "").trim();
  const cleanTable = table.trim();
  if ((kind === "mysql" || kind === "mariadb") && cleanDb) {
    return `${cleanDb}.${cleanTable}`;
  }
  return cleanTable;
}

function quotedTarget(kind: ConnectionKind, database: string | null | undefined, table: string): string {
  return quoteTransferIdentifier(kind, qualifiedTargetPath(kind, database, table));
}

/**
 * 构造前端预评估用的代表性风控命令（与服务端 `transfer_runner` 规划出的风险语义保持一致）：
 * 自动建表 → CREATE TABLE IF NOT EXISTS；replace → 独立 TRUNCATE/DELETE；写入 → INSERT（upsert 附带冲突子句）。
 */
export function buildRunnerRiskCommand(args: {
  targetKind: ConnectionKind;
  targetDatabase?: string | null;
  targetTables: string[];
  mode: TransferWriteMode;
  autoCreate: boolean;
}): string {
  const statements: string[] = [];
  for (const table of args.targetTables) {
    const qualified = qualifiedTargetPath(args.targetKind, args.targetDatabase, table);
    const ident = quotedTarget(args.targetKind, args.targetDatabase, table);
    if (args.autoCreate) {
      statements.push(`CREATE TABLE IF NOT EXISTS ${ident} (col1 INTEGER PRIMARY KEY);`);
    }
    if (args.mode === "replace") {
      statements.push(`${buildClearTargetSql(qualified, args.targetKind)};`);
    }
    if (args.mode === "upsert") {
      if (args.targetKind === "mysql" || args.targetKind === "mariadb") {
        statements.push(
          `INSERT INTO ${ident} (col1) VALUES (NULL) ON DUPLICATE KEY UPDATE col1 = VALUES(col1);`,
        );
      } else {
        statements.push(
          `INSERT INTO ${ident} (col1) VALUES (NULL) ON CONFLICT (col1) DO UPDATE SET col1 = EXCLUDED.col1;`,
        );
      }
    } else {
      statements.push(`INSERT INTO ${ident} (col1) VALUES (NULL);`);
    }
  }
  return statements.join("\n");
}

/** 传输计划可读摘要（弹窗内展示，说明流式不限 2000 行、分批与风控语义）。 */
export function buildRunnerPlanSummary(args: {
  targetKind: ConnectionKind;
  sourceConnectionName: string;
  sourceDatabase: string;
  sourceTables: string[];
  targetConnectionName: string;
  targetDatabase: string;
  targetTables: string[];
  mode: TransferWriteMode;
  autoCreate: boolean;
  batchSize: number | null;
}): string {
  const srcDb = args.sourceDatabase.trim();
  const dstDb = args.targetDatabase.trim();
  const src = `${args.sourceConnectionName}/${srcDb ? `${srcDb}.` : ""}${args.sourceTables.join(", ")}`;
  const dst = `${args.targetConnectionName}/${dstDb ? `${dstDb}.` : ""}${args.targetTables.join(", ")}`;
  const modeLabel =
    args.mode === "replace"
      ? "先清空目标表（TRUNCATE/DELETE 独立前置且不可回滚）再写入"
      : args.mode === "upsert"
        ? "Upsert 按主键冲突覆盖（需目标表主键，仅 MySQL/MariaDB/PG/SQLite）"
        : "仅追加（INSERT）";
  const autoCreateNote = args.autoCreate
    ? "；自动建表 CREATE TABLE IF NOT EXISTS（复制列、主键、可移植默认值、索引与可用外键）"
    : "";
  // 写入加速仅取决于目标引擎与写入模式：Upsert 不走 COPY；MySQL/MariaDB 始终按 1 MB 字节上限自适应拆批
  const isMysqlLike = args.targetKind === "mysql" || args.targetKind === "mariadb";
  const speedNote =
    args.targetKind === "postgres"
      ? args.mode === "upsert"
        ? ""
        : "；PostgreSQL 目标走 COPY 文本流批写"
      : isMysqlLike
        ? "；MySQL/MariaDB 按 1 MB 字节上限自适应拆批"
        : "";
  const batchNote =
    args.batchSize === null
      ? "每批按引擎默认（PostgreSQL / MySQL / MariaDB 1000 行，其余 200 行）原子事务提交"
      : `每批 ≤${args.batchSize} 行原子事务提交`;
  return `传输计划：${src} → ${dst}；共 ${args.sourceTables.length} 张表；模式：${modeLabel}${autoCreateNote}${speedNote}；Rust 流式读取不受 2000 行预览限制，${batchNote}；启动前一次性完成服务端 L1/L2 风控确认。`;
}
