import type { ConnectionKind, DbTableStructure } from "../../types/oxihelm";
import { formatSqlStringLiteral, quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import {
  BLOCKING_WARNING_PREFIX,
  blockingWarning,
  resolveDdlDialect,
} from "./ddlBuilderTypes";
import type {
  DdlBuildOutput,
  DdlDialect,
  DesignerColumnDraft,
  DesignerForeignKeyDraft,
  DesignerIndexDraft,
} from "./ddlBuilderTypes";
import {
  buildModifyColumnStatements,
  createTableTail,
  ddlColumnIdent,
  ddlTableIdent,
  defaultInitialIdType,
  formatAddColumnSql,
  formatColumnDefinition,
  formatCreateIndexSql,
  formatDropIndexSql,
  formatRenameColumnSql,
  usesTableLevelPrimaryKey,
} from "./ddlBuilderDialects";

export type {
  DdlBuildOutput,
  DesignerColumnDraft,
  DesignerForeignKeyDraft,
  DesignerIndexDraft,
} from "./ddlBuilderTypes";
export { defaultColumnType } from "./ddlBuilderDialects";
export { DDL_DIALECT_BY_KIND, resolveDdlDialect } from "./ddlBuilderTypes";

/**
 * 可视化表结构设计器 DDL 生成引擎（MySQL / MariaDB / PostgreSQL / SQLite / ClickHouse / SQL Server）。
 *
 * 各引擎专属语法全部显式穷举在 `ddlBuilderDialects.ts`，不支持的引擎或能力一律返回
 * `【阻断】` 警告并阻断保存，绝不回退 MySQL 语法或静默丢弃变更。
 */

/** SQLite 不支持通过 ALTER TABLE 直接增删外键约束。 */
const SQLITE_FK_WARNING = "SQLite 不支持直接修改外键，请重建表";
const FK_ACTIONS = new Set(["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"]);
const FK_SUPPORTED_KINDS = new Set<ConnectionKind>([
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "sqlserver",
]);

/** 是否存在阻断级 DDL 警告（出现时设计器必须禁用保存按钮）。 */
export function hasBlockingDdlWarning(warnings: string[]): boolean {
  return warnings.some((w) => w === SQLITE_FK_WARNING || w.startsWith(BLOCKING_WARNING_PREFIX));
}

/** 按数据库引擎提供常用字段类型建议。 */
export function commonTypesForKind(kind: ConnectionKind): string[] {
  if (kind === "postgres") {
    return [
      "BIGINT",
      "INTEGER",
      "SMALLINT",
      "VARCHAR(255)",
      "TEXT",
      "NUMERIC(18,2)",
      "BOOLEAN",
      "TIMESTAMPTZ",
      "TIMESTAMP",
      "DATE",
      "JSONB",
      "UUID",
      "BYTEA",
    ];
  }
  if (kind === "sqlite") {
    return ["INTEGER", "TEXT", "REAL", "NUMERIC", "BLOB"];
  }
  if (kind === "clickhouse") {
    return [
      "UInt64",
      "Int64",
      "Int32",
      "Float64",
      "String",
      "LowCardinality(String)",
      "DateTime",
      "DateTime64(3)",
      "Date",
      "UUID",
      "Bool",
      "Decimal(18,2)",
      "Nullable(String)",
    ];
  }
  if (kind === "sqlserver") {
    return [
      "BIGINT",
      "INT",
      "SMALLINT",
      "BIT",
      "NVARCHAR(255)",
      "NVARCHAR(MAX)",
      "VARCHAR(255)",
      "DECIMAL(18,2)",
      "DATETIME2",
      "DATETIMEOFFSET",
      "DATE",
      "UNIQUEIDENTIFIER",
      "VARBINARY(MAX)",
    ];
  }
  return [
    "BIGINT",
    "INT",
    "TINYINT(1)",
    "VARCHAR(255)",
    "VARCHAR(64)",
    "TEXT",
    "DECIMAL(18,2)",
    "DATETIME",
    "TIMESTAMP",
    "DATE",
    "JSON",
    "BLOB",
  ];
}

/** 为新建表生成默认初始字段（自增主键 id；ClickHouse 无自增列，使用 UInt64 非自增）。 */
export function defaultInitialColumns(kind: ConnectionKind): DesignerColumnDraft[] {
  return [
    {
      id: "col-init-id",
      name: "id",
      dataType: defaultInitialIdType(kind),
      nullable: false,
      isPrimaryKey: true,
      autoIncrement: kind !== "clickhouse",
      defaultValue: "",
      comment: kind === "sqlserver" ? "" : "主键 ID",
    },
  ];
}

/** 从现有表结构初始化编辑草稿（自动跳过主键索引，避免误删主键，并预填外键约束）。 */
export function structureToDesignerDraft(structure: DbTableStructure): {
  columns: DesignerColumnDraft[];
  indexes: DesignerIndexDraft[];
  foreignKeys: DesignerForeignKeyDraft[];
} {
  const columns: DesignerColumnDraft[] = structure.columns.map((c, idx) => {
    const extraLower = (c.extra ?? "").toLowerCase();
    const autoInc =
      extraLower.includes("auto_increment") ||
      extraLower.includes("identity") ||
      (c.defaultValue ?? "").toLowerCase().includes("nextval(");
    return {
      id: `col-${idx}-${c.name}`,
      originalName: c.name,
      name: c.name,
      dataType: c.dataType,
      nullable: c.nullable,
      isPrimaryKey: c.isPrimaryKey,
      autoIncrement: autoInc,
      defaultValue: c.defaultValue ?? "",
      comment: c.comment ?? "",
      deleted: false,
    };
  });

  const indexes: DesignerIndexDraft[] = (structure.indexes ?? [])
    .filter((i) => !i.isPrimary && !i.name.startsWith("sqlite_autoindex_"))
    .map((i, idx) => ({
      id: `idx-${idx}-${i.name}`,
      originalName: i.name,
      name: i.name,
      columns: [...i.columns],
      isUnique: i.isUnique,
      deleted: false,
    }));

  const foreignKeys: DesignerForeignKeyDraft[] = (structure.foreignKeys ?? []).map((fk, idx) => ({
    id: `fk-${idx}-${fk.name}`,
    originalName: fk.name,
    name: fk.name,
    columns: [...fk.columns],
    referencedTable: fk.referencedTable,
    referencedColumns: [...fk.referencedColumns],
    onDelete: fk.onDelete ?? "",
    onUpdate: fk.onUpdate ?? "",
    deleted: false,
  }));

  return { columns, indexes, foreignKeys };
}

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
  if (action === "SET DEFAULT" && (kind === "mysql" || kind === "mariadb" || kind === "sqlite")) {
    warnings.push(
      blockingWarning(
        `${kind === "sqlite" ? "SQLite" : "MySQL InnoDB"} 不支持外键引用动作 SET DEFAULT，已跳过该外键。`,
      ),
    );
    return null;
  }
  return action;
}

/** 构造表级 FOREIGN KEY 约束子句（CREATE TABLE 内与 ALTER TABLE ADD CONSTRAINT 共用）。 */
function formatForeignKeyClause(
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

/** 生成新建表完整 DDL 语句（含主键、PG 列注释、附加索引与表级外键约束）。 */
export function buildCreateTableDdl(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  columns: DesignerColumnDraft[],
  indexes: DesignerIndexDraft[],
  foreignKeys: DesignerForeignKeyDraft[] = [],
): DdlBuildOutput {
  const warnings: string[] = [];
  const dialect = resolveDdlDialect(kind);
  if (!dialect) {
    return {
      statements: [],
      warnings: [
        blockingWarning(`当前数据库引擎（${kind}）不支持可视化表设计器，请使用 SQL 编辑器手写 DDL。`),
      ],
    };
  }
  const cleanTable = tableName.trim();
  const activeCols = columns.filter((c) => !c.deleted && c.name.trim());
  if (!cleanTable || activeCols.length === 0) {
    return { statements: [], warnings };
  }

  const pkCols = activeCols.filter((c) => c.isPrimaryKey);
  const inlineSingleSqlitePk = dialect === "sqlite" && pkCols.length === 1;
  const colDefs = activeCols.map(
    (c) => `  ${formatColumnDefinition(dialect, c, inlineSingleSqlitePk, warnings)}`,
  );
  const pkIdents = pkCols.map((c) => ddlColumnIdent(dialect, c.name.trim()));

  if (pkCols.length > 0 && !inlineSingleSqlitePk && usesTableLevelPrimaryKey(dialect)) {
    colDefs.push(`  PRIMARY KEY (${pkIdents.join(", ")})`);
  }

  for (const fk of foreignKeys) {
    if (fk.deleted) continue;
    const clause = formatForeignKeyClause(kind, fk, warnings);
    if (clause) colDefs.push(`  ${clause}`);
  }

  const qTable = ddlTableIdent(dialect, database, cleanTable);
  const suffix = createTableTail(dialect, pkIdents);
  const statements: string[] = [`CREATE TABLE ${qTable} (\n${colDefs.join(",\n")}\n)${suffix}`];

  if (dialect === "postgres") {
    for (const c of activeCols) {
      if (c.comment.trim()) {
        statements.push(
          `COMMENT ON COLUMN ${qTable}.${quoteColumnIdent(kind, c.name.trim())} IS ${formatSqlStringLiteral(kind, c.comment.trim())};`,
        );
      }
    }
  }

  for (const idx of indexes) {
    if (idx.deleted || !idx.name.trim() || idx.columns.length === 0) continue;
    const stmt = formatCreateIndexSql(dialect, database, cleanTable, idx, warnings);
    if (stmt) statements.push(stmt);
  }

  return { statements, warnings };
}

/** 对比原表结构与草稿差异，生成方言安全的 ALTER TABLE / INDEX 变更 SQL 列表。 */
export function buildAlterTableDdl(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  original: DbTableStructure,
  columns: DesignerColumnDraft[],
  indexes: DesignerIndexDraft[],
  foreignKeys: DesignerForeignKeyDraft[] = [],
): DdlBuildOutput {
  const dialect = resolveDdlDialect(kind);
  if (!dialect) {
    return {
      statements: [],
      warnings: [
        blockingWarning(`当前数据库引擎（${kind}）不支持可视化表设计器，请使用 SQL 编辑器手写 DDL。`),
      ],
    };
  }
  const statements: string[] = [];
  const warnings: string[] = [];
  const qTable = ddlTableIdent(dialect, database, tableName.trim());
  const origColMap = new Map(original.columns.map((c) => [c.name, c]));

  // 1. 删除列
  for (const col of columns) {
    if (col.deleted && col.originalName) {
      statements.push(
        `ALTER TABLE ${qTable} DROP COLUMN ${ddlColumnIdent(dialect, col.originalName)};`,
      );
    }
  }

  // 2. 重命名 / 修改既有列
  for (const col of columns) {
    if (col.deleted || !col.originalName) continue;
    const orig = origColMap.get(col.originalName);
    if (!orig) continue;
    const nextName = col.name.trim();
    if (!nextName) continue;

    if (nextName !== col.originalName) {
      statements.push(
        formatRenameColumnSql(dialect, database, tableName.trim(), col.originalName, nextName),
      );
    }

    const typeChanged = col.dataType.trim().toLowerCase() !== orig.dataType.trim().toLowerCase();
    const nullableChanged = col.nullable !== orig.nullable;
    const defaultChanged = col.defaultValue.trim() !== (orig.defaultValue ?? "").trim();
    const commentChanged = col.comment.trim() !== (orig.comment ?? "").trim();
    const origExtra = (orig.extra ?? "").toLowerCase();
    const origAutoInc =
      origExtra.includes("auto_increment") ||
      origExtra.includes("identity") ||
      (orig.defaultValue ?? "").toLowerCase().includes("nextval(");
    const autoIncrementChanged = col.autoIncrement !== origAutoInc;

    if (typeChanged || nullableChanged || defaultChanged || commentChanged || autoIncrementChanged) {
      statements.push(
        ...buildModifyColumnStatements(
          dialect,
          database,
          tableName.trim(),
          col,
          nextName,
          orig,
          { typeChanged, nullableChanged, defaultChanged, commentChanged },
          warnings,
        ),
      );
    }
  }

  // 3. 新增列
  for (const col of columns) {
    if (col.deleted || col.originalName || !col.name.trim()) continue;
    const stmt = formatAddColumnSql(dialect, database, tableName.trim(), col, warnings);
    if (stmt) statements.push(stmt);
    if (dialect === "postgres" && col.comment.trim()) {
      statements.push(
        `COMMENT ON COLUMN ${qTable}.${quoteColumnIdent(kind, col.name.trim())} IS ${formatSqlStringLiteral(kind, col.comment.trim())};`,
      );
    }
  }

  // 4. 索引增删改（修改索引按 DROP + CREATE 组合）
  const origIdxMap = new Map(
    (original.indexes ?? []).filter((i) => !i.isPrimary).map((i) => [i.name, i]),
  );

  for (const idx of indexes) {
    if (idx.deleted && idx.originalName) {
      const dropStmt = formatDropIndexSql(
        dialect,
        database,
        tableName.trim(),
        idx.originalName,
        warnings,
      );
      if (dropStmt) statements.push(dropStmt);
      continue;
    }
    if (idx.deleted || !idx.name.trim() || idx.columns.length === 0) continue;

    if (!idx.originalName) {
      const createStmt = formatCreateIndexSql(
        dialect,
        database,
        tableName.trim(),
        idx,
        warnings,
      );
      if (createStmt) statements.push(createStmt);
    } else {
      const orig = origIdxMap.get(idx.originalName);
      const changed =
        !orig ||
        orig.name !== idx.name.trim() ||
        orig.isUnique !== idx.isUnique ||
        orig.columns.join(",") !== idx.columns.join(",");
      if (changed) {
        const dropStmt = formatDropIndexSql(
          dialect,
          database,
          tableName.trim(),
          idx.originalName,
          warnings,
        );
        if (dropStmt) statements.push(dropStmt);
        const createStmt = formatCreateIndexSql(
          dialect,
          database,
          tableName.trim(),
          idx,
          warnings,
        );
        if (createStmt) statements.push(createStmt);
      }
    }
  }

  // 5. 外键约束增删改（修改按 DROP + ADD 组合；SQLite 不支持直接修改外键）
  const origFkMap = new Map((original.foreignKeys ?? []).map((fk) => [fk.name, fk]));
  for (const fk of foreignKeys) {
    const orig = fk.originalName ? origFkMap.get(fk.originalName) : undefined;
    const changed =
      fk.deleted ||
      !fk.originalName ||
      !orig ||
      orig.name !== fk.name.trim() ||
      orig.columns.join(",") !== fk.columns.map((c) => c.trim()).join(",") ||
      orig.referencedTable !== fk.referencedTable.trim() ||
      orig.referencedColumns.join(",") !== fk.referencedColumns.map((c) => c.trim()).join(",") ||
      (orig.onDelete ?? "") !== fk.onDelete ||
      (orig.onUpdate ?? "") !== fk.onUpdate;
    if (!changed) continue;
    const fkOut = buildForeignKeyDdl(kind, database, tableName, fk);
    statements.push(...fkOut.statements);
    warnings.push(...fkOut.warnings);
  }

  return { statements, warnings: Array.from(new Set(warnings)) };
}

export type { DdlDialect };
