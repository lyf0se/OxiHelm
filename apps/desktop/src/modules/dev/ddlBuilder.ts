import type { ConnectionKind, DbTableStructure } from "../../types/oxihelm";
import {
  formatSqlStringLiteral,
  quoteColumnIdent,
  quoteTableIdent,
} from "../devSqlMutation";

/**
 * 可视化表结构设计器 DDL 生成引擎（MySQL / MariaDB / PostgreSQL / SQLite）。
 *
 * 所有生成结果均为标准 SQL 语句数组，交由 OxiHelm 服务端 L1/L2 风控弹窗确认后执行。
 */

export interface DesignerColumnDraft {
  id: string;
  /** 编辑既有表时的原始列名；新建列为空。 */
  originalName?: string;
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  autoIncrement: boolean;
  defaultValue: string;
  comment: string;
  /** 编辑模式下标记待删除（仍可撤销）。 */
  deleted?: boolean;
}

export interface DesignerIndexDraft {
  id: string;
  originalName?: string;
  name: string;
  columns: string[];
  isUnique: boolean;
  deleted?: boolean;
}

export interface DesignerForeignKeyDraft {
  id: string;
  /** 编辑既有表时的原始约束名；新建约束为空。 */
  originalName?: string;
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string;
  onUpdate: string;
  deleted?: boolean;
}

export interface DdlBuildOutput {
  statements: string[];
  warnings: string[];
}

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

/** 为新建表生成默认初始字段（自增主键 id）。 */
export function defaultInitialColumns(kind: ConnectionKind): DesignerColumnDraft[] {
  return [
    {
      id: "col-init-id",
      name: "id",
      dataType: kind === "sqlite" ? "INTEGER" : "BIGINT",
      nullable: false,
      isPrimaryKey: true,
      autoIncrement: true,
      defaultValue: "",
      comment: "主键 ID",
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

/** 构造单列定义片段（CREATE TABLE / ADD COLUMN / MODIFY COLUMN 共用）。 */
function formatColumnDefinition(
  kind: ConnectionKind,
  col: DesignerColumnDraft,
  inlineSinglePk: boolean,
): string {
  const qCol = quoteColumnIdent(kind, col.name.trim());
  const rawType = col.dataType.trim() || "TEXT";

  if (kind === "sqlite") {
    if (inlineSinglePk && col.isPrimaryKey && col.autoIncrement && /^int(?:eger)?$/i.test(rawType)) {
      return `${qCol} INTEGER PRIMARY KEY AUTOINCREMENT`;
    }
    const parts = [qCol, rawType];
    if (inlineSinglePk && col.isPrimaryKey) {
      parts.push("PRIMARY KEY");
    }
    if (!col.nullable && !col.isPrimaryKey) {
      parts.push("NOT NULL");
    }
    if (col.defaultValue.trim()) {
      parts.push(`DEFAULT ${col.defaultValue.trim()}`);
    }
    return parts.join(" ");
  }

  if (kind === "postgres") {
    const parts = [qCol, rawType];
    if (col.autoIncrement && !/serial/i.test(rawType)) {
      parts.push("GENERATED BY DEFAULT AS IDENTITY");
    }
    if (!col.nullable || col.isPrimaryKey) {
      parts.push("NOT NULL");
    }
    if (col.defaultValue.trim() && !col.autoIncrement) {
      parts.push(`DEFAULT ${col.defaultValue.trim()}`);
    }
    return parts.join(" ");
  }

  // MySQL / MariaDB
  const parts = [qCol, rawType];
  if (!col.nullable || col.isPrimaryKey) {
    parts.push("NOT NULL");
  } else {
    parts.push("NULL");
  }
  if (col.autoIncrement) {
    parts.push("AUTO_INCREMENT");
  } else if (col.defaultValue.trim()) {
    parts.push(`DEFAULT ${col.defaultValue.trim()}`);
  }
  if (col.comment.trim()) {
    parts.push(`COMMENT ${formatSqlStringLiteral(kind, col.comment.trim())}`);
  }
  return parts.join(" ");
}

function formatCreateIndexSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  idx: DesignerIndexDraft,
): string {
  const uniqueKw = idx.isUnique ? "UNIQUE " : "";
  const qIdx = quoteColumnIdent(kind, idx.name.trim());
  const qTable = quoteTableIdent(kind, database, tableName);
  const cols = idx.columns.map((c) => quoteColumnIdent(kind, c)).join(", ");
  return `CREATE ${uniqueKw}INDEX ${qIdx} ON ${qTable} (${cols});`;
}

function formatDropIndexSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  indexName: string,
): string {
  const qIdx = quoteColumnIdent(kind, indexName);
  if (kind === "mysql" || kind === "mariadb") {
    return `DROP INDEX ${qIdx} ON ${quoteTableIdent(kind, database, tableName)};`;
  }
  return `DROP INDEX ${qIdx};`;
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
    warnings.push(`外键「${fkName}」的引用动作「${raw.trim()}」不合法，已跳过该外键。`);
    return null;
  }
  if (action === "SET DEFAULT" && (kind === "mysql" || kind === "mariadb" || kind === "sqlite")) {
    warnings.push(
      `${kind === "sqlite" ? "SQLite" : "MySQL InnoDB"} 不支持外键引用动作 SET DEFAULT，已跳过该外键。`,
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
    warnings.push(`当前数据库方言暂不支持在表设计器中生成外键约束（${name || "未命名"}）。`);
    return null;
  }
  if (!name || cols.length === 0 || !refTable) {
    warnings.push("外键缺少约束名、本表列或目标表，已跳过。");
    return null;
  }
  if (refCols.length > 0 && refCols.length !== cols.length) {
    warnings.push(`外键「${name}」本表列与目标列数量不一致，已跳过。`);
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
    warnings.push(`当前数据库方言暂不支持在表设计器中生成外键约束（${fk.name || "未命名"}）。`);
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
  const cleanTable = tableName.trim();
  const activeCols = columns.filter((c) => !c.deleted && c.name.trim());
  if (!cleanTable || activeCols.length === 0) {
    return { statements: [], warnings };
  }

  const pkCols = activeCols.filter((c) => c.isPrimaryKey);
  const inlineSingleSqlitePk = kind === "sqlite" && pkCols.length === 1;
  const colDefs = activeCols.map((c) => `  ${formatColumnDefinition(kind, c, inlineSingleSqlitePk)}`);

  if (pkCols.length > 0 && !inlineSingleSqlitePk) {
    const pkList = pkCols.map((c) => quoteColumnIdent(kind, c.name.trim())).join(", ");
    colDefs.push(`  PRIMARY KEY (${pkList})`);
  }

  for (const fk of foreignKeys) {
    if (fk.deleted) continue;
    const clause = formatForeignKeyClause(kind, fk, warnings);
    if (clause) colDefs.push(`  ${clause}`);
  }

  const qTable = quoteTableIdent(kind, database, cleanTable);
  const suffix =
    kind === "mysql" || kind === "mariadb" ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;" : ";";
  const statements: string[] = [`CREATE TABLE ${qTable} (\n${colDefs.join(",\n")}\n)${suffix}`];

  if (kind === "postgres") {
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
    statements.push(formatCreateIndexSql(kind, database, cleanTable, idx));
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
  const statements: string[] = [];
  const warnings: string[] = [];
  const qTable = quoteTableIdent(kind, database, tableName.trim());
  const origColMap = new Map(original.columns.map((c) => [c.name, c]));

  // 1. 删除列
  for (const col of columns) {
    if (col.deleted && col.originalName) {
      statements.push(
        `ALTER TABLE ${qTable} DROP COLUMN ${quoteColumnIdent(kind, col.originalName)};`,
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
        `ALTER TABLE ${qTable} RENAME COLUMN ${quoteColumnIdent(kind, col.originalName)} TO ${quoteColumnIdent(kind, nextName)};`,
      );
    }

    const typeChanged = col.dataType.trim().toLowerCase() !== orig.dataType.trim().toLowerCase();
    const nullableChanged = col.nullable !== orig.nullable;
    const defaultChanged = col.defaultValue.trim() !== (orig.defaultValue ?? "").trim();
    const commentChanged = col.comment.trim() !== (orig.comment ?? "").trim();

    if (typeChanged || nullableChanged || defaultChanged || commentChanged) {
      if (kind === "sqlite") {
        warnings.push(
          `SQLite 原生 ALTER TABLE 不支持原地修改列「${nextName}」的类型/可空/默认值，已自动跳过该列修改。`,
        );
      } else if (kind === "mysql" || kind === "mariadb") {
        const def = formatColumnDefinition(kind, { ...col, name: nextName }, false);
        statements.push(`ALTER TABLE ${qTable} MODIFY COLUMN ${def};`);
      } else if (kind === "postgres") {
        const qCol = quoteColumnIdent(kind, nextName);
        if (typeChanged) {
          statements.push(`ALTER TABLE ${qTable} ALTER COLUMN ${qCol} TYPE ${col.dataType.trim()};`);
        }
        if (nullableChanged) {
          statements.push(
            `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} ${col.nullable ? "DROP NOT NULL" : "SET NOT NULL"};`,
          );
        }
        if (defaultChanged) {
          statements.push(
            col.defaultValue.trim()
              ? `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} SET DEFAULT ${col.defaultValue.trim()};`
              : `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} DROP DEFAULT;`,
          );
        }
        if (commentChanged) {
          statements.push(
            `COMMENT ON COLUMN ${qTable}.${qCol} IS ${formatSqlStringLiteral(kind, col.comment.trim())};`,
          );
        }
      }
    }
  }

  // 3. 新增列
  for (const col of columns) {
    if (col.deleted || col.originalName || !col.name.trim()) continue;
    const def = formatColumnDefinition(kind, col, false);
    statements.push(`ALTER TABLE ${qTable} ADD COLUMN ${def};`);
    if (kind === "postgres" && col.comment.trim()) {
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
      statements.push(formatDropIndexSql(kind, database, tableName, idx.originalName));
      continue;
    }
    if (idx.deleted || !idx.name.trim() || idx.columns.length === 0) continue;

    if (!idx.originalName) {
      statements.push(formatCreateIndexSql(kind, database, tableName, idx));
    } else {
      const orig = origIdxMap.get(idx.originalName);
      const changed =
        !orig ||
        orig.name !== idx.name.trim() ||
        orig.isUnique !== idx.isUnique ||
        orig.columns.join(",") !== idx.columns.join(",");
      if (changed) {
        statements.push(formatDropIndexSql(kind, database, tableName, idx.originalName));
        statements.push(formatCreateIndexSql(kind, database, tableName, idx));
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
