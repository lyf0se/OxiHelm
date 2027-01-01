import { quoteTableIdent } from "../devSqlMutation";
import { buildDropNamedObjectSql } from "./schemaDiffSql";
import type { TableDiffGroup } from "./schemaDiffEngine";
import type { ConnectionKind, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

/** 视图与例程/触发器/序列/事件对象的 Schema Diff（纯函数，供 schemaDiffEngine 调用）。 */

function ensureSemicolon(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

/**
 * 定义比较归一化：仅统一换行并去除首尾空白与末尾分号。
 * 保留大小写与字符串字面量内部空白（`'A'`/`'a'`、`'a  b'`/`'a b'` 必须判为不同定义）。
 */
function normalizeDefinition(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim().replace(/;+\s*$/, "");
}

function objectTypeLabel(objectType: string): string {
  const upper = objectType.trim().toUpperCase();
  const labels: Record<string, string> = {
    FUNCTION: "函数",
    PROCEDURE: "存储过程",
    TRIGGER: "触发器",
    SEQUENCE: "序列",
    EVENT: "事件",
  };
  return labels[upper] ?? upper;
}

function dropViewSql(kind: ConnectionKind, database: string, name: string): string {
  return (
    buildDropNamedObjectSql(kind, database, "VIEW", name) ??
    `DROP VIEW ${quoteTableIdent(kind, database, name)};`
  );
}

function viewCreateStatements(view: DbTableStructure): { statements: string[]; warning?: string } {
  const ddl = view.ddl?.trim();
  if (ddl) return { statements: [ensureSemicolon(ddl)] };
  return {
    statements: [`-- 视图 ${view.table} 缺少定义文本，无法自动生成建视图 SQL，请在目标库手动创建`],
    warning: "源/目标视图缺少 DDL 定义，需手动核对视图创建语句",
  };
}

function skippedNameSet(names?: readonly string[]): Set<string> {
  return new Set((names ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean));
}

export interface DiffSkipOptions {
  /** 源端结构读取失败的对象名（小写匹配）；跳过对比，绝不据此生成 DROP/变更。 */
  sourceFailed?: readonly string[];
  /** 目标端结构读取失败的对象名。 */
  targetFailed?: readonly string[];
}

export interface ViewDiffResult {
  groups: TableDiffGroup[];
  added: number;
  removed: number;
  modified: number;
  /** 因源/目标结构读取失败而跳过对比的对象名。 */
  skipped: string[];
}

/** 对比源/目标视图定义（新增 / 删除 / 定义变更需双方 DDL 可重建时才自动 DROP + CREATE）。 */
export function computeViewDiffGroups(
  sourceViews: DbTableStructure[],
  targetViews: DbTableStructure[],
  targetKind: ConnectionKind,
  targetDatabase: string,
  options: DiffSkipOptions = {},
): ViewDiffResult {
  const srcMap = new Map(sourceViews.map((v) => [v.table.toLowerCase(), v]));
  const tgtMap = new Map(targetViews.map((v) => [v.table.toLowerCase(), v]));
  const sourceFailed = skippedNameSet(options.sourceFailed);
  const targetFailed = skippedNameSet(options.targetFailed);
  const groups: TableDiffGroup[] = [];
  const skipped: string[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  const keys = Array.from(new Set([...srcMap.keys(), ...tgtMap.keys()])).sort();

  for (const key of keys) {
    const src = srcMap.get(key);
    const tgt = tgtMap.get(key);
    if (sourceFailed.has(key) || targetFailed.has(key)) {
      const label = src?.table ?? tgt?.table ?? key;
      skipped.push(label);
      continue;
    }
    if (src && !tgt) {
      added += 1;
      const created = viewCreateStatements(src);
      const drop = dropViewSql(targetKind, targetDatabase, src.table);
      groups.push({
        table: src.table,
        objectLabel: `视图 ${src.table}`,
        status: "added",
        items: [
          {
            id: `view-add-${src.table}`,
            table: src.table,
            kind: "view_added",
            objectName: src.table,
            summary: `新增视图 ${src.table}（${src.columns.length} 列）`,
            sourceDetail: `${src.columns.length} 列`,
            targetDetail: "不存在",
            isDestructive: false,
            statements: created.statements,
            rollbackStatements: [drop],
            warning: created.warning,
          },
        ],
      });
      continue;
    }
    if (!src && tgt) {
      removed += 1;
      const created = viewCreateStatements(tgt);
      const missingTargetDdl = !tgt.ddl?.trim();
      groups.push({
        table: tgt.table,
        objectLabel: `视图 ${tgt.table}`,
        status: "removed",
        items: [
          {
            id: `view-del-${tgt.table}`,
            table: tgt.table,
            kind: "view_removed",
            objectName: tgt.table,
            summary: `目标库多余视图 ${tgt.table}（删除将移除该视图定义）`,
            sourceDetail: "不存在",
            targetDetail: `${tgt.columns.length} 列`,
            isDestructive: true,
            statements: [dropViewSql(targetKind, targetDatabase, tgt.table)],
            rollbackStatements: created.statements,
            warning: missingTargetDdl
              ? "目标视图缺少定义文本，回滚无法自动重建该视图，请先备份视图定义"
              : created.warning,
          },
        ],
      });
      continue;
    }
    if (!src || !tgt) continue;
    const columnSignature = (view: DbTableStructure) =>
      view.columns
        .map(
          (c) =>
            `${c.name.toLowerCase()}:${c.dataType.trim().toLowerCase()}:${c.nullable ? "n" : "nn"}`,
        )
        .join("|");
    const srcDdl = normalizeDefinition(src.ddl);
    const tgtDdl = normalizeDefinition(tgt.ddl);
    const ddlSame = srcDdl === tgtDdl;
    const columnsSame = columnSignature(src) === columnSignature(tgt);
    if (ddlSame && (srcDdl !== "" || columnsSame)) {
      groups.push({
        table: tgt.table,
        objectLabel: `视图 ${tgt.table}`,
        status: "identical",
        items: [],
      });
      continue;
    }
    modified += 1;
    const hasSrcDdl = Boolean(src.ddl?.trim());
    const hasTgtDdl = Boolean(tgt.ddl?.trim());
    // 只有源与目标双方都具备 DDL（正向可重建、回滚可恢复）时才生成自动 DROP + CREATE；
    // 任一侧缺少定义时绝不先 DROP，避免不可逆删除旧视图。
    const canAutoMigrate = hasSrcDdl && hasTgtDdl;
    const srcCreate = viewCreateStatements(src);
    const tgtCreate = viewCreateStatements(tgt);
    const dropTarget = dropViewSql(targetKind, targetDatabase, tgt.table);
    groups.push({
      table: tgt.table,
      objectLabel: `视图 ${tgt.table}`,
      status: "modified",
      items: [
        {
          id: `view-mod-${tgt.table}`,
          table: tgt.table,
          kind: "view_modified",
          objectName: tgt.table,
          summary: `视图定义变更 ${tgt.table}`,
          sourceDetail: `定义 ${src.ddl?.trim().length ?? 0} 字符 / ${src.columns.length} 列`,
          targetDetail: `定义 ${tgt.ddl?.trim().length ?? 0} 字符 / ${tgt.columns.length} 列`,
          isDestructive: false,
          statements: canAutoMigrate
            ? [dropTarget, ...srcCreate.statements]
            : [
                `-- 视图 ${tgt.table} 定义变更但源/目标缺少定义文本，已跳过自动 DROP/CREATE，请手动处理`,
              ],
          rollbackStatements: canAutoMigrate
            ? [dropTarget, ...tgtCreate.statements]
            : [`-- 视图 ${tgt.table} 回滚需手动恢复（源/目标缺少定义文本）`],
          warning: canAutoMigrate
            ? "视图更新采用 DROP VIEW + CREATE VIEW（各引擎通用），期间依赖该视图的对象可能短暂失效"
            : "源或目标视图缺少定义文本，已跳过 DROP/CREATE（避免不可逆删除），请手动处理",
        },
      ],
    });
  }
  return { groups, added, removed, modified, skipped };
}

export interface ObjectDiffResult {
  groups: TableDiffGroup[];
  added: number;
  removed: number;
  modified: number;
  skipped: string[];
}

function objectKey(object: DbObjectNode): string {
  return `${object.objectType.trim().toUpperCase()}:${object.name.trim().toLowerCase()}`;
}

function objectDropStatements(
  kind: ConnectionKind,
  database: string,
  object: DbObjectNode,
): { statements: string[]; warning?: string } {
  const drop = buildDropNamedObjectSql(
    kind,
    database,
    object.objectType,
    object.name,
    object.parentTable,
  );
  if (drop) return { statements: [drop] };
  if (kind === "postgres" && object.objectType.trim().toUpperCase() === "TRIGGER") {
    return {
      statements: [`-- 触发器 ${object.name} 缺少所属表（parentTable），无法生成 PostgreSQL DROP TRIGGER 语句`],
      warning: "缺少触发器所属表信息，无法生成 PostgreSQL DROP TRIGGER ... ON <表> 语句，请手动处理",
    };
  }
  return {
    statements: [
      `-- 当前引擎（${kind}）不支持自动 DROP ${object.objectType} ${object.name}，请手动处理`,
    ],
    warning: `当前引擎不支持自动删除 ${objectTypeLabel(object.objectType)}，请在目标库手动处理`,
  };
}

function objectCreateStatements(object: DbObjectNode): { statements: string[]; warning?: string } {
  const definition = object.definition?.trim();
  if (definition) return { statements: [ensureSemicolon(definition)] };
  return {
    statements: [`-- ${objectTypeLabel(object.objectType)} ${object.name} 缺少定义文本，请在目标库手动创建`],
    warning: "源/目标对象缺少定义文本，无法自动生成创建语句",
  };
}

/** 对比源/目标例程、触发器、序列、事件对象（按类型 + 名称匹配）。 */
export function computeObjectDiffGroups(
  sourceObjects: DbObjectNode[],
  targetObjects: DbObjectNode[],
  targetKind: ConnectionKind,
  targetDatabase: string,
  options: DiffSkipOptions = {},
): ObjectDiffResult {
  const srcMap = new Map(sourceObjects.map((o) => [objectKey(o), o]));
  const tgtMap = new Map(targetObjects.map((o) => [objectKey(o), o]));
  const sourceFailed = skippedNameSet(options.sourceFailed);
  const targetFailed = skippedNameSet(options.targetFailed);
  const groups: TableDiffGroup[] = [];
  const skipped: string[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  const keys = Array.from(new Set([...srcMap.keys(), ...tgtMap.keys()])).sort();

  for (const key of keys) {
    const src = srcMap.get(key);
    const tgt = tgtMap.get(key);
    const nameLower = (src ?? tgt)?.name.trim().toLowerCase() ?? "";
    if (nameLower && (sourceFailed.has(nameLower) || targetFailed.has(nameLower))) {
      skipped.push((src ?? tgt)?.name ?? key);
      continue;
    }
    if (src && !tgt) {
      added += 1;
      const created = objectCreateStatements(src);
      const dropped = objectDropStatements(targetKind, targetDatabase, src);
      groups.push({
        table: src.name,
        objectLabel: `${objectTypeLabel(src.objectType)} ${src.name}`,
        status: "added",
        items: [
          {
            id: `obj-add-${key}`,
            table: src.name,
            kind: "object_added",
            objectType: src.objectType.trim().toUpperCase(),
            objectName: src.name,
            summary: `新增${objectTypeLabel(src.objectType)} ${src.name}`,
            sourceDetail: src.comment?.trim() || src.objectType,
            targetDetail: "不存在",
            isDestructive: false,
            statements: created.statements,
            rollbackStatements: dropped.statements,
            warning: created.warning,
          },
        ],
      });
      continue;
    }
    if (!src && tgt) {
      removed += 1;
      const dropped = objectDropStatements(targetKind, targetDatabase, tgt);
      const created = objectCreateStatements(tgt);
      groups.push({
        table: tgt.name,
        objectLabel: `${objectTypeLabel(tgt.objectType)} ${tgt.name}`,
        status: "removed",
        items: [
          {
            id: `obj-del-${key}`,
            table: tgt.name,
            kind: "object_removed",
            objectType: tgt.objectType.trim().toUpperCase(),
            objectName: tgt.name,
            summary: `目标库多余${objectTypeLabel(tgt.objectType)} ${tgt.name}（删除将永久移除该对象定义）`,
            sourceDetail: "不存在",
            targetDetail: tgt.comment?.trim() || tgt.objectType,
            isDestructive: true,
            statements: dropped.statements,
            rollbackStatements: created.statements,
            warning: dropped.warning ?? created.warning,
          },
        ],
      });
      continue;
    }
    if (!src || !tgt) continue;
    const srcDef = normalizeDefinition(src.definition);
    const tgtDef = normalizeDefinition(tgt.definition);
    const changed =
      srcDef || tgtDef
        ? srcDef !== tgtDef
        : (src.comment ?? "").trim() !== (tgt.comment ?? "").trim() ||
          (src.parentTable ?? "").trim() !== (tgt.parentTable ?? "").trim();
    if (!changed) {
      groups.push({
        table: tgt.name,
        objectLabel: `${objectTypeLabel(tgt.objectType)} ${tgt.name}`,
        status: "identical",
        items: [],
      });
      continue;
    }
    modified += 1;
    const dropped = objectDropStatements(targetKind, targetDatabase, tgt);
    const hasSrcDef = Boolean(src.definition?.trim());
    const hasTgtDef = Boolean(tgt.definition?.trim());
    // 正向/回滚均需双方定义文本齐全且 DROP 语法可用，才生成自动 DROP + CREATE
    const canRebuild = hasSrcDef && hasTgtDef && !dropped.warning;
    const srcCreate = objectCreateStatements(src);
    const tgtCreate = objectCreateStatements(tgt);
    groups.push({
      table: tgt.name,
      objectLabel: `${objectTypeLabel(tgt.objectType)} ${tgt.name}`,
      status: "modified",
      items: [
        {
          id: `obj-mod-${key}`,
          table: tgt.name,
          kind: "object_modified",
          objectType: tgt.objectType.trim().toUpperCase(),
          objectName: tgt.name,
          summary: `${objectTypeLabel(tgt.objectType)}定义变更 ${tgt.name}`,
          sourceDetail: `定义 ${src.definition?.trim().length ?? 0} 字符`,
          targetDetail: `定义 ${tgt.definition?.trim().length ?? 0} 字符`,
          isDestructive: false,
          statements: canRebuild
            ? [...dropped.statements, ...srcCreate.statements]
            : [
                `-- ${objectTypeLabel(tgt.objectType)} ${tgt.name} 定义变更但源/目标缺少定义文本或 DROP 语法不可用，已跳过自动迁移，请手动处理`,
              ],
          rollbackStatements: canRebuild
            ? [...dropped.statements, ...tgtCreate.statements]
            : [`-- ${objectTypeLabel(tgt.objectType)} ${tgt.name} 回滚需手动恢复（缺少定义文本）`],
          warning: canRebuild
            ? "对象更新采用 DROP + CREATE（各引擎通用），请确认无并发依赖"
            : (dropped.warning ?? "源或目标对象缺少定义文本，已跳过自动 DROP/CREATE，请手动处理"),
        },
      ],
    });
  }
  return { groups, added, removed, modified, skipped };
}
