import type { ConnectionKind } from "../../types/oxihelm";
import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import { blockingWarning } from "./ddlBuilderTypes";
import type { DdlBuildOutput, DesignerForeignKeyDraft } from "./ddlBuilderTypes";

/** SQLite 不支持通过 ALTER TABLE 直接增删外键约束。 */
export const SQLITE_FK_WARNING = "SQLite 不支持直接修改外键，请重建表";
const FK_ACTIONS = new Set(["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"]);
const FK_SUPPORTED_KINDS = new Set<ConnectionKind>([
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "sqlserver",
  "oracle",
]);

/** 引用目标表标识符（支持 schema.table / db.table 形式）。 */
function quoteReferencedTableIdent(kind: ConnectionKind, refTable: string): string {
  if (kind === "mysql" || kind === "mariadb") {
    return refTable
      .split(".")
      .map((seg) => `\`${seg.replace(/`/g, "``")}\``)
      .join(".");
  }
  return quoteTableIdent(kind, "", refTable);
}

/** 规范化 ON DELETE / ON UPDATE 引用动作，仅放行白名单关键字；非法动作返回 null 并阻止生成 DDL。 */
function normalizeFkAction(
  kind: ConnectionKind,
  raw: string,
  fkName: string,
  warnings: string[],
): string | null {
  const action = raw.trim().toUpperCase().replace(/\s+/g, " ");
  if (!action) return "";
  if (!FK_ACTIONS.has(action)) {
    warnings.push(blockingWarning(`外键「${fkName}」的引用动作「${raw.trim()}」不合法，已跳过该外键。`));
    return null;
  }
  if (
    action === "SET DEFAULT" &&
    (kind === "mysql" || kind === "mariadb" || kind === "sqlite" || kind === "oracle")
  ) {
    const engineName = kind === "sqlite" ? "SQLite" : kind === "oracle" ? "Oracle" : "MySQL InnoDB";
    warnings.push(
      blockingWarning(`${engineName} 不支持外键引用动作 SET DEFAULT，已跳过该外键。`),
    );
    return null;
  }
  return action;
}

/** 构造表级 FOREIGN KEY 约束子句（CREATE TABLE 内与 ALTER TABLE ADD CONSTRAINT 共用）。 */
export function formatForeignKeyClause(
  kind: ConnectionKind,
  fk: DesignerForeignKeyDraft,
  warnings: string[],
): string | null {
  const name = fk.name.trim();
  const cols = fk.columns.map((c) => c.trim()).filter(Boolean);
  const refTable = fk.referencedTable.trim();
  const refCols = fk.referencedColumns.map((c) => c.trim()).filter(Boolean);

  if (!FK_SUPPORTED_KINDS.has(kind)) {
    warnings.push(
      blockingWarning(`当前数据库方言暂不支持在表设计器中生成外键约束（${name || "未命名"}）。`),
    );
    return null;
  }
  if (!name || cols.length === 0 || !refTable) {
    warnings.push(blockingWarning("外键缺少约束名、本表列或目标表，已跳过。"));
    return null;
  }
  if (refCols.length > 0 && refCols.length !== cols.length) {
    warnings.push(blockingWarning(`外键「${name}」本表列与目标列数量不一致，已跳过。`));
    return null;
  }

  const onDelete = normalizeFkAction(kind, fk.onDelete, name, warnings);
  const onUpdate = normalizeFkAction(kind, fk.onUpdate, name, warnings);
  if (onDelete === null || onUpdate === null) return null;
  if (kind === "oracle" && onUpdate) {
    warnings.push(
      blockingWarning(
        `Oracle 不支持外键 ON UPDATE 动作（外键「${name}」），请将 ON UPDATE 留空或用触发器实现。`,
      ),
    );
    return null;
  }
  if (kind === "oracle" && (onDelete === "RESTRICT" || onDelete === "NO ACTION")) {
    warnings.push(
      blockingWarning(
        `Oracle 不支持外键 ON DELETE ${onDelete} 动作（外键「${name}」），请将 ON DELETE 留空或改用 CASCADE / SET NULL。`,
      ),
    );
    return null;
  }
  const colList = cols.map((c) => quoteColumnIdent(kind, c)).join(", ");
  const refColList = refCols.length
    ? ` (${refCols.map((c) => quoteColumnIdent(kind, c)).join(", ")})`
    : "";
  const parts = [
    `CONSTRAINT ${quoteColumnIdent(kind, name)}`,
    `FOREIGN KEY (${colList})`,
    `REFERENCES ${quoteReferencedTableIdent(kind, refTable)}${refColList}`,
  ];
  if (onDelete) parts.push(`ON DELETE ${onDelete}`);
  if (onUpdate) parts.push(`ON UPDATE ${onUpdate}`);
  return parts.join(" ");
}

/** 生成删除既有外键约束的 DROP 语句（MySQL 使用 DROP FOREIGN KEY，其余方言使用 DROP CONSTRAINT）。 */
function formatDropForeignKeySql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  fkName: string,
): string {
  const qTable = quoteTableIdent(kind, database, tableName.trim());
  const qFk = quoteColumnIdent(kind, fkName);
  if (kind === "mysql" || kind === "mariadb") {
    return `ALTER TABLE ${qTable} DROP FOREIGN KEY ${qFk};`;
  }
  return `ALTER TABLE ${qTable} DROP CONSTRAINT ${qFk};`;
}

/**
 * 生成单条外键约束变更 DDL：
 * - 新建外键输出 ADD CONSTRAINT；
 * - 修改已有外键输出先 DROP 再 ADD；
 * - 删除已有外键仅输出 DROP；
 * - SQLite 因不支持 ALTER DROP/ADD FK，明确提示并禁止生成写语句。
 */
export function buildForeignKeyDdl(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  fk: DesignerForeignKeyDraft,
): DdlBuildOutput {
  const warnings: string[] = [];
  if (kind === "sqlite") {
    return { statements: [], warnings: [SQLITE_FK_WARNING] };
  }
  if (!FK_SUPPORTED_KINDS.has(kind)) {
    warnings.push(
      blockingWarning(`当前数据库方言暂不支持在表设计器中生成外键约束（${fk.name || "未命名"}）。`),
    );
    return { statements: [], warnings };
  }

  const qTable = quoteTableIdent(kind, database, tableName.trim());
  const statements: string[] = [];
  if (fk.deleted) {
    if (fk.originalName) {
      statements.push(formatDropForeignKeySql(kind, database, tableName, fk.originalName));
    }
    return { statements, warnings };
  }

  const clause = formatForeignKeyClause(kind, fk, warnings);
  if (!clause) return { statements, warnings };
  if (fk.originalName) {
    statements.push(formatDropForeignKeySql(kind, database, tableName, fk.originalName));
  }
  statements.push(`ALTER TABLE ${qTable} ADD ${clause};`);
  return { statements, warnings };
}
