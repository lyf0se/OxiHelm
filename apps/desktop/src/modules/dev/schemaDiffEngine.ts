import { quoteTableIdent } from "../devSqlMutation";
import { isViewStructure } from "./databaseDocs";
import { buildCreateTableFallbackSql, buildRenameTableSql } from "./schemaDiffSql";
import { computeObjectDiffGroups, computeViewDiffGroups } from "./schemaDiffObjects";
import { compareTableContent, detectTableRenames } from "./schemaDiffTables";
import type { ConnectionKind, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

/** 单条原子结构差异项（表 / 列 / 索引 / 外键 / 视图 / 例程对象）。 */
export type SchemaDiffKind =
  | "table_added"
  | "table_removed"
  | "table_renamed"
  | "column_added"
  | "column_removed"
  | "column_modified"
  | "column_renamed"
  | "index_added"
  | "index_removed"
  | "index_modified"
  | "fk_added"
  | "fk_removed"
  | "view_added"
  | "view_removed"
  | "view_modified"
  | "object_added"
  | "object_removed"
  | "object_modified";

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
  /** 将本次迁移回滚至目标库原结构的逆向 SQL（与 statements 对应）。 */
  rollbackStatements: string[];
  warning?: string;
}

export interface TableDiffGroup {
  table: string;
  /** 视图 / 例程对象的展示标题（缺省展示表名）。 */
  objectLabel?: string;
  status: "added" | "removed" | "modified" | "identical";
  items: SchemaDiffItem[];
}

export interface SchemaDiffReport {
  tablesAdded: number;
  tablesRemoved: number;
  tablesModified: number;
  tablesIdentical: number;
  viewsAdded: number;
  viewsRemoved: number;
  viewsModified: number;
  objectsAdded: number;
  objectsRemoved: number;
  objectsModified: number;
  /** 通过启发式检测到的重命名项数量（表 / 列）。 */
  renamedCount: number;
  totalChanges: number;
  destructiveCount: number;
  groups: TableDiffGroup[];
}

export interface SchemaDiffOptions {
  /** 源库例程/触发器/序列/事件对象（用于对象级差异对比）。 */
  sourceObjects?: DbObjectNode[];
  /** 目标库例程/触发器/序列/事件对象。 */
  targetObjects?: DbObjectNode[];
  /** 是否启用表/列重命名启发式检测（默认 true）。 */
  detectRenames?: boolean;
  /** 源库视图名称清单（对象树 table_type=VIEW；用于缺少 DDL 定义时仍准确识别视图）。 */
  sourceViewNames?: string[];
  /** 目标库视图名称清单。 */
  targetViewNames?: string[];
}

/**
 * 对比源库（基准）与目标库（待升级）的全库结构差异：表 / 列 / 索引 / 外键 / 视图 / 例程对象，
 * 输出结构化差异清单、目标方言迁移 SQL、逆向回滚 SQL 与重命名启发式检测结果。
 */
export function computeSchemaDiff(
  sourceTables: DbTableStructure[],
  targetTables: DbTableStructure[],
  targetKind: ConnectionKind,
  targetDatabase: string,
  options: SchemaDiffOptions = {},
): SchemaDiffReport {
  const detectRenames = options.detectRenames !== false;
  const sourceViewSet = new Set((options.sourceViewNames ?? []).map((n) => n.toLowerCase()));
  const targetViewSet = new Set((options.targetViewNames ?? []).map((n) => n.toLowerCase()));
  const isSourceView = (t: DbTableStructure) =>
    isViewStructure(t) || sourceViewSet.has(t.table.toLowerCase());
  const isTargetView = (t: DbTableStructure) =>
    isViewStructure(t) || targetViewSet.has(t.table.toLowerCase());
  const sourceBase = sourceTables.filter((t) => !isSourceView(t));
  const targetBase = targetTables.filter((t) => !isTargetView(t));
  const sourceViews = sourceTables.filter((t) => isSourceView(t));
  const targetViews = targetTables.filter((t) => isTargetView(t));

  const srcMap = new Map(sourceBase.map((s) => [s.table.toLowerCase(), s]));
  const tgtMap = new Map(targetBase.map((t) => [t.table.toLowerCase(), t]));
  const renamePairs = detectRenames ? detectTableRenames(sourceBase, targetBase) : [];
  const renamedSrcKeys = new Set(renamePairs.map((p) => p.source.table.toLowerCase()));
  const renamedTgtKeys = new Set(renamePairs.map((p) => p.target.table.toLowerCase()));
  const renameBySrcKey = new Map(renamePairs.map((p) => [p.source.table.toLowerCase(), p.target]));

  const allKeys = Array.from(
    new Set([
      ...srcMap.keys(),
      ...Array.from(tgtMap.keys()).filter((k) => !renamedTgtKeys.has(k)),
    ]),
  ).sort();
  const groups: TableDiffGroup[] = [];
  let tablesAdded = 0;
  let tablesRemoved = 0;
  let tablesModified = 0;
  let tablesIdentical = 0;
  let totalChanges = 0;
  let destructiveCount = 0;
  let renamedCount = 0;

  for (const key of allKeys) {
    const src = srcMap.get(key);
    const renamedTarget = renameBySrcKey.get(key);
    const tgt = renamedTarget ?? tgtMap.get(key);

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
        rollbackStatements: [`DROP TABLE ${quoteTableIdent(targetKind, targetDatabase, src.table)};`],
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
        rollbackStatements: [buildCreateTableFallbackSql(tgt, targetKind, targetDatabase)],
      };
      totalChanges += 1;
      destructiveCount += 1;
      groups.push({ table: tgt.table, status: "removed", items: [item] });
      continue;
    }

    if (!src || !tgt) continue;

    if (renamedTarget && renamedSrcKeys.has(key)) {
      renamedCount += 1;
      const renameItem: SchemaDiffItem = {
        id: `tbl-ren-${renamedTarget.table}-${src.table}`,
        table: src.table,
        kind: "table_renamed",
        objectName: src.table,
        summary: `重命名表 ${renamedTarget.table} → ${src.table}（列集合重合启发式检测）`,
        sourceDetail: `重命名后 ${src.table}（${src.columns.length} 列）`,
        targetDetail: `原名 ${renamedTarget.table}（${renamedTarget.columns.length} 列）`,
        isDestructive: false,
        statements: [buildRenameTableSql(targetKind, targetDatabase, renamedTarget.table, src.table)],
        rollbackStatements: [buildRenameTableSql(targetKind, targetDatabase, src.table, renamedTarget.table)],
        warning: "表重命名由列集合重合度启发式推断，请人工确认后再执行",
      };
      // 重命名后按新表名继续比对列/索引/外键差异
      const renamedView: DbTableStructure = { ...renamedTarget, table: src.table };
      const compared = compareTableContent(src, renamedView, targetKind, targetDatabase, detectRenames);
      renamedCount += compared.renamedCount;
      const items = [renameItem, ...compared.items];
      tablesModified += 1;
      totalChanges += items.length;
      destructiveCount += items.filter((i) => i.isDestructive).length;
      groups.push({ table: src.table, status: "modified", items });
      continue;
    }

    const compared = compareTableContent(src, tgt, targetKind, targetDatabase, detectRenames);
    renamedCount += compared.renamedCount;
    if (compared.items.length === 0) {
      tablesIdentical += 1;
      groups.push({ table: tgt.table, status: "identical", items: [] });
    } else {
      tablesModified += 1;
      totalChanges += compared.items.length;
      destructiveCount += compared.items.filter((i) => i.isDestructive).length;
      groups.push({ table: tgt.table, status: "modified", items: compared.items });
    }
  }

  // 视图与例程对象差异
  const viewDiff = computeViewDiffGroups(sourceViews, targetViews, targetKind, targetDatabase);
  const objectDiff = computeObjectDiffGroups(
    options.sourceObjects ?? [],
    options.targetObjects ?? [],
    targetKind,
    targetDatabase,
  );
  for (const group of [...viewDiff.groups, ...objectDiff.groups]) {
    totalChanges += group.items.length;
    destructiveCount += group.items.filter((i) => i.isDestructive).length;
    groups.push(group);
  }

  return {
    tablesAdded,
    tablesRemoved,
    tablesModified,
    tablesIdentical,
    viewsAdded: viewDiff.added,
    viewsRemoved: viewDiff.removed,
    viewsModified: viewDiff.modified,
    objectsAdded: objectDiff.added,
    objectsRemoved: objectDiff.removed,
    objectsModified: objectDiff.modified,
    renamedCount,
    totalChanges,
    destructiveCount,
    groups,
  };
}

const FORWARD_ORDER: Record<SchemaDiffKind, number> = {
  table_renamed: 0,
  view_added: 1,
  object_added: 1,
  table_added: 1,
  column_renamed: 2,
  column_added: 2,
  column_modified: 3,
  index_added: 4,
  index_modified: 5,
  fk_added: 6,
  view_modified: 6,
  object_modified: 6,
  fk_removed: 7,
  index_removed: 8,
  column_removed: 9,
  view_removed: 9,
  object_removed: 9,
  table_removed: 10,
};

function buildScript(
  report: SchemaDiffReport,
  selectedIds: Set<string>,
  pick: (item: SchemaDiffItem) => string[],
  reverse: boolean,
): { script: string; executableStatements: string[] } {
  const selectedItems = report.groups
    .flatMap((g) => g.items)
    .filter((item) => selectedIds.has(item.id))
    .sort((a, b) => {
      const weightA = FORWARD_ORDER[a.kind] * (reverse ? -1 : 1);
      const weightB = FORWARD_ORDER[b.kind] * (reverse ? -1 : 1);
      return weightA - weightB || a.table.localeCompare(b.table);
    });
  const lines: string[] = [];
  const executableStatements: string[] = [];
  for (const item of selectedItems) {
    const statements = pick(item);
    if (statements.length === 0) continue;
    lines.push(`-- [${item.table}] ${item.summary}`);
    for (const stmt of statements) {
      lines.push(stmt);
      const trimmed = stmt.trim();
      if (trimmed && !trimmed.startsWith("--")) {
        executableStatements.push(trimmed);
      }
    }
    lines.push("");
  }
  return { script: lines.join("\n").trim(), executableStatements };
}

/** 按安全依赖顺序（重命名 → 建表/视图/对象 → 增改列 → 索引/外键 → 删除操作）汇总选中的迁移 SQL 脚本。 */
export function generateMigrationSql(
  report: SchemaDiffReport,
  selectedIds: Set<string>,
): { script: string; executableStatements: string[] } {
  return buildScript(report, selectedIds, (item) => item.statements, false);
}

/** 生成与迁移脚本对应的回滚 SQL 脚本（按迁移的逆序执行逆向语句）。 */
export function generateRollbackSql(
  report: SchemaDiffReport,
  selectedIds: Set<string>,
): { script: string; executableStatements: string[] } {
  return buildScript(report, selectedIds, (item) => item.rollbackStatements ?? [], true);
}
