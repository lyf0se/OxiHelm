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
  /** 例程对象类型（FUNCTION / PROCEDURE / TRIGGER / SEQUENCE / EVENT，用于迁移依赖排序）。 */
  objectType?: string;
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
  /** 因源/目标结构读取失败而跳过对比的对象名（绝不据此生成 DROP/变更）。 */
  skippedDueToFailures: string[];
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
  /** 源端结构读取失败的对象名（表/视图）；失败项跳过对比，避免误判为多余对象生成 DROP。 */
  sourceFailedNames?: string[];
  /** 目标端结构读取失败的对象名（表/视图）。 */
  targetFailedNames?: string[];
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
  const sourceFailed = new Set(
    (options.sourceFailedNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  const targetFailed = new Set(
    (options.targetFailedNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  const skippedDueToFailures: string[] = [];
  // 重命名检测仅使用两侧均未读取失败的表，避免失败表被配对为重命名
  const renameSafeSource = sourceBase.filter(
    (s) => !sourceFailed.has(s.table.toLowerCase()) && !targetFailed.has(s.table.toLowerCase()),
  );
  const renameSafeTarget = targetBase.filter(
    (t) => !targetFailed.has(t.table.toLowerCase()) && !sourceFailed.has(t.table.toLowerCase()),
  );
  const renamePairs = detectRenames ? detectTableRenames(renameSafeSource, renameSafeTarget) : [];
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

    // 任一侧结构读取失败：跳过该表对比（绝不把读取失败误判为多余表/新增表或生成 DROP）
    if (sourceFailed.has(key) || targetFailed.has(key)) {
      skippedDueToFailures.push(src?.table ?? tgt?.table ?? key);
      continue;
    }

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

  // 视图与例程对象差异（同样跳过读取失败对象）
  const diffSkipOptions = {
    sourceFailed: options.sourceFailedNames,
    targetFailed: options.targetFailedNames,
  };
  const viewDiff = computeViewDiffGroups(
    sourceViews,
    targetViews,
    targetKind,
    targetDatabase,
    diffSkipOptions,
  );
  const objectDiff = computeObjectDiffGroups(
    options.sourceObjects ?? [],
    options.targetObjects ?? [],
    targetKind,
    targetDatabase,
    diffSkipOptions,
  );
  for (const group of [...viewDiff.groups, ...objectDiff.groups]) {
    totalChanges += group.items.length;
    destructiveCount += group.items.filter((i) => i.isDestructive).length;
    groups.push(group);
  }
  skippedDueToFailures.push(...viewDiff.skipped, ...objectDiff.skipped);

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
    skippedDueToFailures: Array.from(new Set(skippedDueToFailures)),
    groups,
  };
}

const FORWARD_ORDER: Record<SchemaDiffKind, number> = {
  table_renamed: 0,
  table_added: 1,
  column_renamed: 2,
  column_added: 3,
  column_modified: 4,
  index_added: 5,
  index_modified: 5,
  object_added: 6,
  object_modified: 6,
  fk_added: 7,
  view_added: 8,
  view_modified: 8,
  fk_removed: 9,
  index_removed: 10,
  column_removed: 11,
  object_removed: 12,
  view_removed: 12,
  table_removed: 13,
};

/** 同权重对象创建顺序：序列 → 函数 → 存储过程 → 事件 → 触发器（触发器最后，可引用前序对象）。 */
function objectTypeOrder(item: SchemaDiffItem): number {
  if (!item.kind.startsWith("object_")) return 0;
  switch ((item.objectType ?? "").toUpperCase()) {
    case "SEQUENCE":
      return 1;
    case "FUNCTION":
      return 2;
    case "PROCEDURE":
      return 3;
    case "EVENT":
      return 4;
    case "TRIGGER":
      return 5;
    default:
      return 4;
  }
}

function compareForward(a: SchemaDiffItem, b: SchemaDiffItem): number {
  return (
    FORWARD_ORDER[a.kind] - FORWARD_ORDER[b.kind] ||
    objectTypeOrder(a) - objectTypeOrder(b) ||
    a.table.localeCompare(b.table) ||
    a.id.localeCompare(b.id)
  );
}

/** 正向迁移顺序：建表 → 列变更 → 索引 → 对象（序列/函数/过程/事件→触发器）→ 外键 → 视图 → 删除类操作。 */
function orderedSelectedItems(report: SchemaDiffReport, selectedIds: Set<string>): SchemaDiffItem[] {
  return report.groups
    .flatMap((g) => g.items)
    .filter((item) => selectedIds.has(item.id))
    .sort(compareForward);
}

function buildScript(
  report: SchemaDiffReport,
  selectedIds: Set<string>,
  pick: (item: SchemaDiffItem) => string[],
  reverse: boolean,
): { script: string; executableStatements: string[] } {
  const forward = orderedSelectedItems(report, selectedIds);
  // 回滚严格按迁移执行顺序整体倒序（含同权重项逆序），保证依赖安全撤销
  const selectedItems = reverse ? [...forward].reverse() : forward;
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
