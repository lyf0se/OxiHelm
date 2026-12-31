import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import type {
  ConnectionKind,
  DbColumnMeta,
  DbForeignKeyMeta,
  DbIndexMeta,
  DbTableStructure,
} from "../../types/oxihelm";

/** 单条原子结构差异项（表级 / 列级 / 索引级 / 外键级）。 */
export type SchemaDiffKind =
  | "table_added"
  | "table_removed"
  | "column_added"
  | "column_removed"
  | "column_modified"
  | "index_added"
  | "index_removed"
  | "index_modified"
  | "fk_added"
  | "fk_removed";

export interface SchemaDiffItem {
  id: string;
  table: string;
  kind: SchemaDiffKind;
  objectName: string;
  summary: string;
  sourceDetail?: string;
  targetDetail?: string;
  isDestructive: boolean;
  /** 将目标库升级至源库结构所需的单条或多条迁移 SQL。 */
  statements: string[];
  warning?: string;
}

export interface TableDiffGroup {
  table: string;
  status: "added" | "removed" | "modified" | "identical";
  items: SchemaDiffItem[];
}

export interface SchemaDiffReport {
  tablesAdded: number;
  tablesRemoved: number;
  tablesModified: number;
  tablesIdentical: number;
  totalChanges: number;
  destructiveCount: number;
  groups: TableDiffGroup[];
}

function normType(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function normDefault(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return raw.trim();
}

function normList(list: string[]): string {
  return list.map((s) => s.trim().toLowerCase()).join(",");
}

function formatColSummary(c: DbColumnMeta): string {
  const parts = [c.dataType, c.nullable ? "NULL" : "NOT NULL"];
  if (c.isPrimaryKey) parts.push("PK");
  if (c.defaultValue !== null && c.defaultValue !== undefined && c.defaultValue !== "") {
    parts.push(`DEFAULT ${c.defaultValue}`);
  }
  return parts.join(" · ");
}

function formatIndexSummary(idx: DbIndexMeta): string {
  const tag = idx.isPrimary ? "PRIMARY" : idx.isUnique ? "UNIQUE" : "INDEX";
  return `${tag} (${idx.columns.join(", ")})`;
}

function formatFkSummary(fk: DbForeignKeyMeta): string {
  return `(${fk.columns.join(", ")}) → ${fk.referencedTable}(${fk.referencedColumns.join(", ")})`;
}

function buildColumnDefSql(kind: ConnectionKind, col: DbColumnMeta): string {
  const qCol = quoteColumnIdent(kind, col.name);
  let def = `${qCol} ${col.dataType}`;
  if (!col.nullable) def += " NOT NULL";
  const d = normDefault(col.defaultValue);
  if (d) {
    def += ` DEFAULT ${d}`;
  }
  if (
    (kind === "mysql" || kind === "mariadb") &&
    col.comment &&
    col.comment.trim()
  ) {
    def += ` COMMENT '${col.comment.trim().replace(/'/g, "''")}'`;
  }
  return def;
}

function buildCreateTableFallbackSql(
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
  const pks = st.columns.filter((c) => c.isPrimaryKey).map((c) => quoteColumnIdent(targetKind, c.name));
  if (pks.length > 0) {
    lines.push(`  PRIMARY KEY (${pks.join(", ")})`);
  }
  return `CREATE TABLE ${qTbl} (\n${lines.join(",\n")}\n);`;
}

function buildCreateIndexSql(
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

function buildDropIndexSql(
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

function buildModifyColumnStatements(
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
      statements: [
        `ALTER TABLE ${qTbl} MODIFY COLUMN ${qCol} ${srcCol.dataType};`,
      ],
    };
  }

  // MySQL / MariaDB
  return {
    statements: [`ALTER TABLE ${qTbl} MODIFY COLUMN ${buildColumnDefSql(targetKind, srcCol)};`],
  };
}

function buildAddFkSql(
  targetKind: ConnectionKind,
  targetDatabase: string,
  table: string,
  fk: DbForeignKeyMeta,
): { statements: string[]; warning?: string } {
  if (targetKind === "sqlite") {
    return {
      statements: [
        `-- SQLite 不支持 ALTER TABLE ADD FOREIGN KEY，请重建表添加约束 ${fk.name}`,
      ],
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

function buildDropFkSql(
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

/**
 * 对比源库（基准）与目标库（待升级）的全库表结构差异，生成结构化差异清单与目标方言迁移 SQL。
 */
export function computeSchemaDiff(
  sourceTables: DbTableStructure[],
  targetTables: DbTableStructure[],
  targetKind: ConnectionKind,
  targetDatabase: string,
): SchemaDiffReport {
  const srcMap = new Map<string, DbTableStructure>();
  const tgtMap = new Map<string, DbTableStructure>();

  for (const s of sourceTables) srcMap.set(s.table.toLowerCase(), s);
  for (const t of targetTables) tgtMap.set(t.table.toLowerCase(), t);

  const allKeys = Array.from(new Set([...srcMap.keys(), ...tgtMap.keys()])).sort();
  const groups: TableDiffGroup[] = [];

  let tablesAdded = 0;
  let tablesRemoved = 0;
  let tablesModified = 0;
  let tablesIdentical = 0;
  let totalChanges = 0;
  let destructiveCount = 0;

  for (const key of allKeys) {
    const src = srcMap.get(key);
    const tgt = tgtMap.get(key);

    if (src && !tgt) {
      tablesAdded += 1;
      const item: SchemaDiffItem = {
        id: `tbl-add-${src.table}`,
        table: src.table,
        kind: "table_added",
        objectName: src.table,
        summary: `新增表（${src.columns.length} 列，${src.indexes?.length ?? 0} 索引）`,
        sourceDetail: `${src.columns.length} 列`,
        targetDetail: "不存在",
        isDestructive: false,
        statements: [buildCreateTableFallbackSql(src, targetKind, targetDatabase)],
      };
      totalChanges += 1;
      groups.push({ table: src.table, status: "added", items: [item] });
      continue;
    }

    if (!src && tgt) {
      tablesRemoved += 1;
      const qTbl = quoteTableIdent(targetKind, targetDatabase, tgt.table);
      const item: SchemaDiffItem = {
        id: `tbl-del-${tgt.table}`,
        table: tgt.table,
        kind: "table_removed",
        objectName: tgt.table,
        summary: "目标库多余表（删除将永久丢失该表数据）",
        sourceDetail: "不存在",
        targetDetail: `${tgt.columns.length} 列`,
        isDestructive: true,
        statements: [`DROP TABLE ${qTbl};`],
      };
      totalChanges += 1;
      destructiveCount += 1;
      groups.push({ table: tgt.table, status: "removed", items: [item] });
      continue;
    }

    if (!src || !tgt) continue;

    // 同名表：逐列、逐索引、逐外键比对
    const items: SchemaDiffItem[] = [];
    const qTbl = quoteTableIdent(targetKind, targetDatabase, tgt.table);

    // 1. 列对比
    const srcCols = new Map(src.columns.map((c) => [c.name.toLowerCase(), c]));
    const tgtCols = new Map(tgt.columns.map((c) => [c.name.toLowerCase(), c]));

    for (const sc of src.columns) {
      const tc = tgtCols.get(sc.name.toLowerCase());
      if (!tc) {
        items.push({
          id: `col-add-${tgt.table}-${sc.name}`,
          table: tgt.table,
          kind: "column_added",
          objectName: sc.name,
          summary: `新增列 ${sc.name} (${sc.dataType})`,
          sourceDetail: formatColSummary(sc),
          targetDetail: "缺失",
          isDestructive: false,
          statements: [`ALTER TABLE ${qTbl} ADD COLUMN ${buildColumnDefSql(targetKind, sc)};`],
        });
      } else {
        const typeChanged = normType(sc.dataType) !== normType(tc.dataType);
        const nullChanged = sc.nullable !== tc.nullable;
        const defaultChanged = normDefault(sc.defaultValue) !== normDefault(tc.defaultValue);
        if (typeChanged || nullChanged || defaultChanged) {
          const diffs: string[] = [];
          if (typeChanged) diffs.push(`类型 ${tc.dataType} → ${sc.dataType}`);
          if (nullChanged) diffs.push(sc.nullable ? "改为可空" : "改为 NOT NULL");
          if (defaultChanged) diffs.push("默认值变更");
          const mod = buildModifyColumnStatements(targetKind, targetDatabase, tgt.table, sc, tc);
          items.push({
            id: `col-mod-${tgt.table}-${sc.name}`,
            table: tgt.table,
            kind: "column_modified",
            objectName: sc.name,
            summary: `列 ${sc.name}：${diffs.join("，")}`,
            sourceDetail: formatColSummary(sc),
            targetDetail: formatColSummary(tc),
            isDestructive: typeChanged,
            statements: mod.statements,
            warning: mod.warning,
          });
        }
      }
    }

    for (const tc of tgt.columns) {
      if (!srcCols.has(tc.name.toLowerCase())) {
        items.push({
          id: `col-del-${tgt.table}-${tc.name}`,
          table: tgt.table,
          kind: "column_removed",
          objectName: tc.name,
          summary: `删除列 ${tc.name}（将丢弃该列历史数据）`,
          sourceDetail: "不存在",
          targetDetail: formatColSummary(tc),
          isDestructive: true,
          statements: [
            `ALTER TABLE ${qTbl} DROP COLUMN ${quoteColumnIdent(targetKind, tc.name)};`,
          ],
        });
      }
    }

    // 2. 索引对比（跳过主键索引，仅比对命名二级/唯一索引）
    const srcIdxs = new Map(
      (src.indexes ?? [])
        .filter((i) => !i.isPrimary)
        .map((i) => [i.name.toLowerCase(), i]),
    );
    const tgtIdxs = new Map(
      (tgt.indexes ?? [])
        .filter((i) => !i.isPrimary)
        .map((i) => [i.name.toLowerCase(), i]),
    );

    for (const [k, si] of srcIdxs.entries()) {
      const ti = tgtIdxs.get(k);
      if (!ti) {
        items.push({
          id: `idx-add-${tgt.table}-${si.name}`,
          table: tgt.table,
          kind: "index_added",
          objectName: si.name,
          summary: `新增索引 ${si.name} (${si.columns.join(", ")})`,
          sourceDetail: formatIndexSummary(si),
          targetDetail: "缺失",
          isDestructive: false,
          statements: [buildCreateIndexSql(targetKind, targetDatabase, tgt.table, si)],
        });
      } else if (
        si.isUnique !== ti.isUnique ||
        normList(si.columns) !== normList(ti.columns)
      ) {
        items.push({
          id: `idx-mod-${tgt.table}-${si.name}`,
          table: tgt.table,
          kind: "index_modified",
          objectName: si.name,
          summary: `重建索引 ${si.name}`,
          sourceDetail: formatIndexSummary(si),
          targetDetail: formatIndexSummary(ti),
          isDestructive: false,
          statements: [
            buildDropIndexSql(targetKind, targetDatabase, tgt.table, ti.name),
            buildCreateIndexSql(targetKind, targetDatabase, tgt.table, si),
          ],
        });
      }
    }

    for (const [k, ti] of tgtIdxs.entries()) {
      if (!srcIdxs.has(k)) {
        items.push({
          id: `idx-del-${tgt.table}-${ti.name}`,
          table: tgt.table,
          kind: "index_removed",
          objectName: ti.name,
          summary: `删除多余索引 ${ti.name}`,
          sourceDetail: "不存在",
          targetDetail: formatIndexSummary(ti),
          isDestructive: true,
          statements: [buildDropIndexSql(targetKind, targetDatabase, tgt.table, ti.name)],
        });
      }
    }

    // 3. 外键对比
    const srcFks = new Map((src.foreignKeys ?? []).map((f) => [f.name.toLowerCase(), f]));
    const tgtFks = new Map((tgt.foreignKeys ?? []).map((f) => [f.name.toLowerCase(), f]));

    for (const [k, sf] of srcFks.entries()) {
      if (!tgtFks.has(k)) {
        const added = buildAddFkSql(targetKind, targetDatabase, tgt.table, sf);
        items.push({
          id: `fk-add-${tgt.table}-${sf.name}`,
          table: tgt.table,
          kind: "fk_added",
          objectName: sf.name,
          summary: `新增外键 ${sf.name}`,
          sourceDetail: formatFkSummary(sf),
          targetDetail: "缺失",
          isDestructive: false,
          statements: added.statements,
          warning: added.warning,
        });
      }
    }

    for (const [k, tf] of tgtFks.entries()) {
      if (!srcFks.has(k)) {
        const dropped = buildDropFkSql(targetKind, targetDatabase, tgt.table, tf.name);
        items.push({
          id: `fk-del-${tgt.table}-${tf.name}`,
          table: tgt.table,
          kind: "fk_removed",
          objectName: tf.name,
          summary: `删除多余外键 ${tf.name}`,
          sourceDetail: "不存在",
          targetDetail: formatFkSummary(tf),
          isDestructive: true,
          statements: dropped.statements,
          warning: dropped.warning,
        });
      }
    }

    if (items.length === 0) {
      tablesIdentical += 1;
      groups.push({ table: tgt.table, status: "identical", items: [] });
    } else {
      tablesModified += 1;
      totalChanges += items.length;
      destructiveCount += items.filter((i) => i.isDestructive).length;
      groups.push({ table: tgt.table, status: "modified", items });
    }
  }

  return {
    tablesAdded,
    tablesRemoved,
    tablesModified,
    tablesIdentical,
    totalChanges,
    destructiveCount,
    groups,
  };
}

/** 按安全依赖顺序（建表 → 增改列 → 索引/外键 → 删除操作）汇总选中的迁移 SQL 脚本。 */
export function generateMigrationSql(
  report: SchemaDiffReport,
  selectedIds: Set<string>,
): { script: string; executableStatements: string[] } {
  const orderWeight: Record<SchemaDiffKind, number> = {
    table_added: 1,
    column_added: 2,
    column_modified: 3,
    index_added: 4,
    index_modified: 5,
    fk_added: 6,
    fk_removed: 7,
    index_removed: 8,
    column_removed: 9,
    table_removed: 10,
  };

  const selectedItems = report.groups
    .flatMap((g) => g.items)
    .filter((item) => selectedIds.has(item.id))
    .sort((a, b) => orderWeight[a.kind] - orderWeight[b.kind] || a.table.localeCompare(b.table));

  const lines: string[] = [];
  const executableStatements: string[] = [];

  for (const item of selectedItems) {
    lines.push(`-- [${item.table}] ${item.summary}`);
    for (const stmt of item.statements) {
      lines.push(stmt);
      const trimmed = stmt.trim();
      if (trimmed && !trimmed.startsWith("--")) {
        executableStatements.push(trimmed);
      }
    }
    lines.push("");
  }

  return {
    script: lines.join("\n").trim(),
    executableStatements,
  };
}
