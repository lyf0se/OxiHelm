import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import { formatRenameColumnSql } from "./ddlBuilderDialects";
import { resolveDdlDialect } from "./ddlBuilderTypes";
import type {
  ConnectionKind,
  DbColumnMeta,
  DbForeignKeyMeta,
  DbIndexMeta,
  DbTableStructure,
} from "../../types/oxihelm";

/** Schema Diff 迁移 SQL 构造（按目标方言生成建表 / 改列 / 索引 / 外键 / 重命名语句）。 */

export function normType(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

export function normDefault(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return raw.trim();
}

export function buildColumnDefSql(kind: ConnectionKind, col: DbColumnMeta): string {
  const qCol = quoteColumnIdent(kind, col.name);
  let def = `${qCol} ${col.dataType}`;
  if (!col.nullable) def += " NOT NULL";
  const d = normDefault(col.defaultValue);
  if (d) {
    def += ` DEFAULT ${d}`;
  }
  if ((kind === "mysql" || kind === "mariadb") && col.comment && col.comment.trim()) {
    def += ` COMMENT '${col.comment.trim().replace(/'/g, "''")}'`;
  }
  return def;
}

export function buildCreateTableFallbackSql(
  st: DbTableStructure,
  targetKind: ConnectionKind,
  targetDatabase: string,
): string {
  if (st.ddl?.trim()) {
    const cleaned = st.ddl.trim();
    return cleaned.endsWith(";") ? cleaned : `${cleaned};`;
  }
  const qTbl = quoteTableIdent(targetKind, targetDatabase, st.table);
  const lines = st.columns.map((c) => `  ${buildColumnDefSql(targetKind, c)}`);
  const pks = st.columns
    .filter((c) => c.isPrimaryKey)
    .map((c) => quoteColumnIdent(targetKind, c.name));
  if (pks.length > 0) {
    lines.push(`  PRIMARY KEY (${pks.join(", ")})`);
  }
  return `CREATE TABLE ${qTbl} (\n${lines.join(",\n")}\n);`;
}

export function buildCreateIndexSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  idx: DbIndexMeta,
): string {
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  const qIdx = quoteColumnIdent(targetKind, idx.name);
  const cols = idx.columns.map((c) => quoteColumnIdent(targetKind, c)).join(", ");
  const uniq = idx.isUnique ? "UNIQUE " : "";
  return `CREATE ${uniq}INDEX ${qIdx} ON ${qTbl} (${cols});`;
}

export function buildDropIndexSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  idxName: string,
): string {
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  const qIdx = quoteColumnIdent(targetKind, idxName);
  if (targetKind === "mysql" || targetKind === "mariadb") {
    return `ALTER TABLE ${qTbl} DROP INDEX ${qIdx};`;
  }
  if (targetKind === "sqlserver") {
    return `DROP INDEX ${qIdx} ON ${qTbl};`;
  }
  return `DROP INDEX ${qIdx};`;
}

export function buildModifyColumnStatements(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  srcCol: DbColumnMeta,
  tgtCol: DbColumnMeta,
): { statements: string[]; warning?: string } {
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  const qCol = quoteColumnIdent(targetKind, srcCol.name);

  if (targetKind === "sqlite") {
    return {
      statements: [
        `-- SQLite 不支持直接 ALTER COLUMN 修改列定义，请重建表以变更 ${table}.${srcCol.name} (${tgtCol.dataType} -> ${srcCol.dataType})`,
      ],
      warning: "SQLite 不支持原位修改列类型/约束，需手动按重建表方式迁移",
    };
  }

  if (targetKind === "postgres") {
    const stmts: string[] = [];
    if (normType(srcCol.dataType) !== normType(tgtCol.dataType)) {
      stmts.push(`ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} TYPE ${srcCol.dataType};`);
    }
    if (srcCol.nullable !== tgtCol.nullable) {
      stmts.push(
        srcCol.nullable
          ? `ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} DROP NOT NULL;`
          : `ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} SET NOT NULL;`,
      );
    }
    if (normDefault(srcCol.defaultValue) !== normDefault(tgtCol.defaultValue)) {
      const nextDef = normDefault(srcCol.defaultValue);
      stmts.push(
        nextDef
          ? `ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} SET DEFAULT ${nextDef};`
          : `ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} DROP DEFAULT;`,
      );
    }
    return { statements: stmts };
  }

  if (targetKind === "sqlserver") {
    return {
      statements: [
        `ALTER TABLE ${qTbl} ALTER COLUMN ${qCol} ${srcCol.dataType} ${srcCol.nullable ? "NULL" : "NOT NULL"};`,
      ],
    };
  }

  if (targetKind === "clickhouse") {
    return {
      statements: [`ALTER TABLE ${qTbl} MODIFY COLUMN ${qCol} ${srcCol.dataType};`],
    };
  }

  // MySQL / MariaDB
  return {
    statements: [`ALTER TABLE ${qTbl} MODIFY COLUMN ${buildColumnDefSql(targetKind, srcCol)};`],
  };
}

export function buildAddFkSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  fk: DbForeignKeyMeta,
): { statements: string[]; warning?: string } {
  if (targetKind === "sqlite") {
    return {
      statements: [`-- SQLite 不支持 ALTER TABLE ADD FOREIGN KEY，请重建表添加约束 ${fk.name}`],
      warning: "SQLite 需重建表才能新增外键约束",
    };
  }
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  const qFk = quoteColumnIdent(targetKind, fk.name);
  const cols = fk.columns.map((c) => quoteColumnIdent(targetKind, c)).join(", ");
  const qRefTbl = quoteTableIdent(targetKind, targetDatabase, fk.referencedTable);
  const refCols = fk.referencedColumns.map((c) => quoteColumnIdent(targetKind, c)).join(", ");
  let sql = `ALTER TABLE ${qTbl} ADD CONSTRAINT ${qFk} FOREIGN KEY (${cols}) REFERENCES ${qRefTbl} (${refCols})`;
  if (fk.onUpdate) sql += ` ON UPDATE ${fk.onUpdate}`;
  if (fk.onDelete) sql += ` ON DELETE ${fk.onDelete}`;
  return { statements: [`${sql};`] };
}

export function buildDropFkSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  fkName: string,
): { statements: string[]; warning?: string } {
  if (targetKind === "sqlite") {
    return {
      statements: [`-- SQLite 需重建表才能删除外键约束 ${fkName}`],
      warning: "SQLite 需重建表才能删除外键约束",
    };
  }
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  const qFk = quoteColumnIdent(targetKind, fkName);
  if (targetKind === "mysql" || targetKind === "mariadb") {
    return { statements: [`ALTER TABLE ${qTbl} DROP FOREIGN KEY ${qFk};`] };
  }
  return { statements: [`ALTER TABLE ${qTbl} DROP CONSTRAINT ${qFk};`] };
}

/** 生成表重命名语句（各引擎专属语法）。 */
export function buildRenameTableSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  oldName: string,
  newName: string,
): string {
  const qOld = quoteTableIdent(targetKind, targetDatabase, oldName);
  // 新表名只能是未限定的最后一段（PostgreSQL `RENAME TO` 不允许带 schema 前缀）
  const newLeaf = newName.trim().split(".").pop()?.trim() || newName.trim();
  if (targetKind === "mysql" || targetKind === "mariadb" || targetKind === "clickhouse") {
    const qNew = quoteTableIdent(targetKind, targetDatabase, newLeaf);
    return `RENAME TABLE ${qOld} TO ${qNew};`;
  }
  if (targetKind === "sqlserver") {
    const escapeLiteral = (raw: string) => raw.replace(/'/g, "''");
    return `EXEC sp_rename N'${escapeLiteral(oldName)}', N'${escapeLiteral(newLeaf)}';`;
  }
  const qNew = quoteColumnIdent(targetKind, newLeaf);
  return `ALTER TABLE ${qOld} RENAME TO ${qNew};`;
}

/** 生成列重命名语句（复用表设计器方言实现，SQL Server 走 sp_rename）。 */
export function buildRenameColumnSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  oldName: string,
  newName: string,
): string {
  const dialect = resolveDdlDialect(targetKind);
  if (dialect) {
    return formatRenameColumnSql(dialect, targetDatabase, table, oldName, newName);
  }
  const qTbl = quoteTableIdent(targetKind, targetDatabase, table);
  return `ALTER TABLE ${qTbl} RENAME COLUMN ${quoteColumnIdent(targetKind, oldName)} TO ${quoteColumnIdent(targetKind, newName)};`;
}

/** 生成视图 / 例程对象的 DROP 语句；引擎不支持返回 null。 */
export function buildDropNamedObjectSql(
  kind: ConnectionKind,
  database: string,
  objectType: string,
  name: string,
  parentTable?: string | null,
): string | null {
  const upper = objectType.trim().toUpperCase();
  const quoted = quoteTableIdent(kind, database, name);
  if (upper === "VIEW" || upper === "TABLE") {
    return `DROP ${upper} ${quoted};`;
  }
  const supported: Record<string, readonly ConnectionKind[]> = {
    FUNCTION: ["mysql", "mariadb", "postgres", "sqlserver", "oracle"],
    PROCEDURE: ["mysql", "mariadb", "postgres", "sqlserver", "oracle"],
    TRIGGER: ["mysql", "mariadb", "sqlite", "postgres", "sqlserver", "oracle"],
    SEQUENCE: ["mariadb", "postgres", "sqlserver", "oracle"],
    EVENT: ["mysql", "mariadb"],
  };
  const kinds = supported[upper];
  if (!kinds || !kinds.includes(kind)) return null;
  if (upper === "TRIGGER" && kind === "postgres") {
    const parent = parentTable?.trim();
    if (!parent) return null;
    return `DROP TRIGGER ${quoted} ON ${quoteTableIdent(kind, database, parent)};`;
  }
  return `DROP ${upper} ${quoted};`;
}
