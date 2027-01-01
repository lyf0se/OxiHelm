import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import {
  buildAddFkSql,
  buildColumnDefSql,
  buildCreateIndexSql,
  buildDropFkSql,
  buildDropIndexSql,
  buildModifyColumnStatements,
  buildRenameColumnSql,
  normDefault,
  normType,
} from "./schemaDiffSql";
import type { SchemaDiffItem } from "./schemaDiffEngine";
import type {
  ConnectionKind,
  DbColumnMeta,
  DbForeignKeyMeta,
  DbIndexMeta,
  DbTableStructure,
} from "../../types/oxihelm";

/** 表级结构对比与重命名启发式检测（从 schemaDiffEngine 拆分，保持单文件精简）。 */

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

/** 两列定义是否除列名外完全等价（用于列重命名启发式判定）。 */
function columnsRenameCompatible(src: DbColumnMeta, tgt: DbColumnMeta): boolean {
  return (
    normType(src.dataType) === normType(tgt.dataType) &&
    src.nullable === tgt.nullable &&
    normDefault(src.defaultValue) === normDefault(tgt.defaultValue) &&
    (src.comment ?? "").trim() === (tgt.comment ?? "").trim()
  );
}

/** 列名相似度：公共前缀 + 公共后缀字符数 / 较长名称长度（启发式）。 */
function columnNameSimilarity(left: string, right: string): number {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return 0;
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return (prefix + suffix) / Math.max(a.length, b.length);
}

export interface TableRenamePair {
  source: DbTableStructure;
  target: DbTableStructure;
}

/** 启发式检测表重命名：仅当源库多出表与目标库多出表列集合重合度 >= 0.6 时配对。 */
export function detectTableRenames(
  sourceTables: DbTableStructure[],
  targetTables: DbTableStructure[],
): TableRenamePair[] {
  const srcKeys = new Set(sourceTables.map((t) => t.table.toLowerCase()));
  const tgtKeys = new Set(targetTables.map((t) => t.table.toLowerCase()));
  const srcOnly = sourceTables.filter((t) => !tgtKeys.has(t.table.toLowerCase()));
  const tgtOnly = targetTables.filter((t) => !srcKeys.has(t.table.toLowerCase()));
  const candidates: Array<{ source: DbTableStructure; target: DbTableStructure; score: number }> = [];
  for (const source of srcOnly) {
    const srcCols = new Set(source.columns.map((c) => c.name.toLowerCase()));
    for (const target of tgtOnly) {
      const tgtCols = target.columns.map((c) => c.name.toLowerCase());
      if (srcCols.size === 0 || tgtCols.length === 0) continue;
      const shared = tgtCols.filter((c) => srcCols.has(c)).length;
      const score = shared / Math.max(srcCols.size, tgtCols.length);
      if (shared > 0 && score >= 0.6) {
        candidates.push({ source, target, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const usedSrc = new Set<string>();
  const usedTgt = new Set<string>();
  const pairs: TableRenamePair[] = [];
  for (const candidate of candidates) {
    const sKey = candidate.source.table.toLowerCase();
    const tKey = candidate.target.table.toLowerCase();
    if (usedSrc.has(sKey) || usedTgt.has(tKey)) continue;
    usedSrc.add(sKey);
    usedTgt.add(tKey);
    pairs.push({ source: candidate.source, target: candidate.target });
  }
  return pairs;
}

interface RenamedColumnPair {
  source: DbColumnMeta;
  target: DbColumnMeta;
}

/** 表内列重命名启发式：同类型/可空/默认值/注释，且（唯一候选 或 名称相似度 >= 0.5）。 */
const MIN_COLUMN_RENAME_SIMILARITY = 0.35;

function detectColumnRenames(
  addedColumns: DbColumnMeta[],
  removedColumns: DbColumnMeta[],
): RenamedColumnPair[] {
  const candidates: Array<{ source: DbColumnMeta; target: DbColumnMeta; score: number }> = [];
  for (const source of addedColumns) {
    for (const target of removedColumns) {
      if (!columnsRenameCompatible(source, target)) continue;
      const score = columnNameSimilarity(source.name, target.name);
      // 不再对「唯一一对增删列」绕过名称相似度，避免 created_at → amount 等无关列被默认误判为重命名
      if (score >= MIN_COLUMN_RENAME_SIMILARITY) {
        candidates.push({ source, target, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const usedSrc = new Set<string>();
  const usedTgt = new Set<string>();
  const pairs: RenamedColumnPair[] = [];
  for (const candidate of candidates) {
    if (usedSrc.has(candidate.source.name) || usedTgt.has(candidate.target.name)) continue;
    usedSrc.add(candidate.source.name);
    usedTgt.add(candidate.target.name);
    pairs.push({ source: candidate.source, target: candidate.target });
  }
  return pairs;
}

export function compareTableContent(
  src: DbTableStructure,
  tgt: DbTableStructure,
  targetKind: ConnectionKind,
  targetDatabase: string,
  detectRenames: boolean,
): { items: SchemaDiffItem[]; renamedCount: number } {
  const items: SchemaDiffItem[] = [];
  let renamedCount = 0;
  const effectiveTable = src.table;
  const qTbl = quoteTableIdent(targetKind, targetDatabase, effectiveTable);

  // 1. 列对比（含重命名启发式）
  const srcCols = new Map(src.columns.map((c) => [c.name.toLowerCase(), c]));
  const tgtCols = new Map(tgt.columns.map((c) => [c.name.toLowerCase(), c]));
  const addedCols: DbColumnMeta[] = [];
  const removedCols: DbColumnMeta[] = [];

  for (const sc of src.columns) {
    const tc = tgtCols.get(sc.name.toLowerCase());
    if (!tc) {
      addedCols.push(sc);
      continue;
    }
    const typeChanged = normType(sc.dataType) !== normType(tc.dataType);
    const nullChanged = sc.nullable !== tc.nullable;
    const defaultChanged = normDefault(sc.defaultValue) !== normDefault(tc.defaultValue);
    if (typeChanged || nullChanged || defaultChanged) {
      const diffs: string[] = [];
      if (typeChanged) diffs.push(`类型 ${tc.dataType} → ${sc.dataType}`);
      if (nullChanged) diffs.push(sc.nullable ? "改为可空" : "改为 NOT NULL");
      if (defaultChanged) diffs.push("默认值变更");
      const mod = buildModifyColumnStatements(targetKind, targetDatabase, effectiveTable, sc, tc);
      const rollback = buildModifyColumnStatements(targetKind, targetDatabase, effectiveTable, tc, sc);
      items.push({
        id: `col-mod-${tgt.table}-${sc.name}`,
        table: effectiveTable,
        kind: "column_modified",
        objectName: sc.name,
        summary: `列 ${sc.name}：${diffs.join("，")}`,
        sourceDetail: formatColSummary(sc),
        targetDetail: formatColSummary(tc),
        isDestructive: typeChanged,
        statements: mod.statements,
        rollbackStatements: rollback.statements,
        warning: mod.warning,
      });
    }
  }
  for (const tc of tgt.columns) {
    if (!srcCols.has(tc.name.toLowerCase())) {
      removedCols.push(tc);
    }
  }

  const renamePairs = detectRenames ? detectColumnRenames(addedCols, removedCols) : [];
  for (const pair of renamePairs) {
    renamedCount += 1;
    const from = pair.target.name;
    const to = pair.source.name;
    items.push({
      id: `col-ren-${tgt.table}-${from}-${to}`,
      table: effectiveTable,
      kind: "column_renamed",
      objectName: to,
      summary: `重命名列 ${from} → ${to}（同类型/约束启发式检测）`,
      sourceDetail: formatColSummary(pair.source),
      targetDetail: formatColSummary(pair.target),
      isDestructive: false,
      statements: [buildRenameColumnSql(targetKind, targetDatabase, effectiveTable, from, to)],
      rollbackStatements: [buildRenameColumnSql(targetKind, targetDatabase, effectiveTable, to, from)],
      warning: "列重命名由同类型/同约束列推断，可能存在误判；执行前请核对数据是否保留在原列",
    });
  }
  const renamedAdded = new Set(renamePairs.map((p) => p.source.name));
  const renamedRemoved = new Set(renamePairs.map((p) => p.target.name));
  for (const sc of addedCols) {
    if (renamedAdded.has(sc.name)) continue;
    items.push({
      id: `col-add-${tgt.table}-${sc.name}`,
      table: effectiveTable,
      kind: "column_added",
      objectName: sc.name,
      summary: `新增列 ${sc.name} (${sc.dataType})`,
      sourceDetail: formatColSummary(sc),
      targetDetail: "缺失",
      isDestructive: false,
      statements: [`ALTER TABLE ${qTbl} ADD COLUMN ${buildColumnDefSql(targetKind, sc)};`],
      rollbackStatements: [
        `ALTER TABLE ${qTbl} DROP COLUMN ${quoteColumnIdent(targetKind, sc.name)};`,
      ],
    });
  }
  for (const tc of removedCols) {
    if (renamedRemoved.has(tc.name)) continue;
    items.push({
      id: `col-del-${tgt.table}-${tc.name}`,
      table: effectiveTable,
      kind: "column_removed",
      objectName: tc.name,
      summary: `删除列 ${tc.name}（将丢弃该列历史数据）`,
      sourceDetail: "不存在",
      targetDetail: formatColSummary(tc),
      isDestructive: true,
      statements: [`ALTER TABLE ${qTbl} DROP COLUMN ${quoteColumnIdent(targetKind, tc.name)};`],
      rollbackStatements: [
        `ALTER TABLE ${qTbl} ADD COLUMN ${buildColumnDefSql(targetKind, tc)};`,
      ],
    });
  }

  // 2. 索引对比（跳过主键索引，仅比对命名二级/唯一索引）
  const srcIdxs = new Map(
    (src.indexes ?? []).filter((i) => !i.isPrimary).map((i) => [i.name.toLowerCase(), i]),
  );
  const tgtIdxs = new Map(
    (tgt.indexes ?? []).filter((i) => !i.isPrimary).map((i) => [i.name.toLowerCase(), i]),
  );
  for (const [k, si] of srcIdxs.entries()) {
    const ti = tgtIdxs.get(k);
    if (!ti) {
      items.push({
        id: `idx-add-${tgt.table}-${si.name}`,
        table: effectiveTable,
        kind: "index_added",
        objectName: si.name,
        summary: `新增索引 ${si.name} (${si.columns.join(", ")})`,
        sourceDetail: formatIndexSummary(si),
        targetDetail: "缺失",
        isDestructive: false,
        statements: [buildCreateIndexSql(targetKind, targetDatabase, effectiveTable, si)],
        rollbackStatements: [buildDropIndexSql(targetKind, targetDatabase, effectiveTable, si.name)],
      });
    } else if (si.isUnique !== ti.isUnique || normList(si.columns) !== normList(ti.columns)) {
      items.push({
        id: `idx-mod-${tgt.table}-${si.name}`,
        table: effectiveTable,
        kind: "index_modified",
        objectName: si.name,
        summary: `重建索引 ${si.name}`,
        sourceDetail: formatIndexSummary(si),
        targetDetail: formatIndexSummary(ti),
        isDestructive: false,
        statements: [
          buildDropIndexSql(targetKind, targetDatabase, effectiveTable, ti.name),
          buildCreateIndexSql(targetKind, targetDatabase, effectiveTable, si),
        ],
        rollbackStatements: [
          buildDropIndexSql(targetKind, targetDatabase, effectiveTable, si.name),
          buildCreateIndexSql(targetKind, targetDatabase, effectiveTable, ti),
        ],
      });
    }
  }
  for (const [k, ti] of tgtIdxs.entries()) {
    if (!srcIdxs.has(k)) {
      items.push({
        id: `idx-del-${tgt.table}-${ti.name}`,
        table: effectiveTable,
        kind: "index_removed",
        objectName: ti.name,
        summary: `删除多余索引 ${ti.name}`,
        sourceDetail: "不存在",
        targetDetail: formatIndexSummary(ti),
        isDestructive: true,
        statements: [buildDropIndexSql(targetKind, targetDatabase, effectiveTable, ti.name)],
        rollbackStatements: [buildCreateIndexSql(targetKind, targetDatabase, effectiveTable, ti)],
      });
    }
  }

  // 3. 外键对比
  const srcFks = new Map((src.foreignKeys ?? []).map((f) => [f.name.toLowerCase(), f]));
  const tgtFks = new Map((tgt.foreignKeys ?? []).map((f) => [f.name.toLowerCase(), f]));
  for (const [k, sf] of srcFks.entries()) {
    if (!tgtFks.has(k)) {
      const added = buildAddFkSql(targetKind, targetDatabase, effectiveTable, sf);
      const dropped = buildDropFkSql(targetKind, targetDatabase, effectiveTable, sf.name);
      items.push({
        id: `fk-add-${tgt.table}-${sf.name}`,
        table: effectiveTable,
        kind: "fk_added",
        objectName: sf.name,
        summary: `新增外键 ${sf.name}`,
        sourceDetail: formatFkSummary(sf),
        targetDetail: "缺失",
        isDestructive: false,
        statements: added.statements,
        rollbackStatements: dropped.statements,
        warning: added.warning,
      });
    }
  }
  for (const [k, tf] of tgtFks.entries()) {
    if (!srcFks.has(k)) {
      const dropped = buildDropFkSql(targetKind, targetDatabase, effectiveTable, tf.name);
      const added = buildAddFkSql(targetKind, targetDatabase, effectiveTable, tf);
      items.push({
        id: `fk-del-${tgt.table}-${tf.name}`,
        table: effectiveTable,
        kind: "fk_removed",
        objectName: tf.name,
        summary: `删除多余外键 ${tf.name}`,
        sourceDetail: "不存在",
        targetDetail: formatFkSummary(tf),
        isDestructive: true,
        statements: dropped.statements,
        rollbackStatements: added.statements,
        warning: dropped.warning,
      });
    }
  }

  return { items, renamedCount };
}
