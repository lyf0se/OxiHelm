import { quoteTableIdent } from "../devSqlMutation";
import { buildDropNamedObjectSql } from "./schemaDiffSql";
import type { TableDiffGroup } from "./schemaDiffEngine";
import type { ConnectionKind, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

/** 视图与例程/触发器/序列/事件对象的 Schema Diff（纯函数，供 schemaDiffEngine 调用）。 */

function ensureSemicolon(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

function normalizeDefinition(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().replace(/;+$/, "").toLowerCase();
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
  return buildDropNamedObjectSql(kind, database, "VIEW", name) ?? `DROP VIEW ${quoteTableIdent(kind, database, name)};`;
}

function viewCreateStatements(view: DbTableStructure): { statements: string[]; warning?: string } {
  const ddl = view.ddl?.trim();
  if (ddl) return { statements: [ensureSemicolon(ddl)] };
  return {
    statements: [`-- 视图 ${view.table} 缺少定义文本，无法自动生成建视图 SQL，请在目标库手动创建`],
    warning: "源/目标视图缺少 DDL 定义，需手动核对视图创建语句",
  };
}

export interface ViewDiffResult {
  groups: TableDiffGroup[];
  added: number;
  removed: number;
  modified: number;
}

/** 对比源/目标视图定义（新增 / 删除 / 定义变更需 DROP + CREATE）。 */
export function computeViewDiffGroups(
  sourceViews: DbTableStructure[],
  targetViews: DbTableStructure[],
  targetKind: ConnectionKind,
  targetDatabase: string,
): ViewDiffResult {
  const srcMap = new Map(sourceViews.map((v) => [v.table.toLowerCase(), v]));
  const tgtMap = new Map(targetViews.map((v) => [v.table.toLowerCase(), v]));
  const groups: TableDiffGroup[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  const keys = Array.from(new Set([...srcMap.keys(), ...tgtMap.keys()])).sort();

  for (const key of keys) {
    const src = srcMap.get(key);
    const tgt = tgtMap.get(key);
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
      const dropped = viewCreateStatements(tgt);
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
            rollbackStatements: dropped.statements,
            warning: dropped.warning,
          },
        ],
      });
      continue;
    }
    if (!src || !tgt) continue;
    const columnSignature = (view: DbTableStructure) =>
      view.columns
        .map((c) => `${c.name.toLowerCase()}:${c.dataType.trim().toLowerCase()}:${c.nullable ? "n" : "nn"}`)
        .join("|");
    const srcDdl = normalizeDefinition(src.ddl);
    const tgtDdl = normalizeDefinition(tgt.ddl);
    const ddlSame = srcDdl === tgtDdl;
    const columnsSame = columnSignature(src) === columnSignature(tgt);
    if (ddlSame && (srcDdl !== "" || columnsSame)) {
      groups.push({ table: tgt.table, objectLabel: `视图 ${tgt.table}`, status: "identical", items: [] });
      continue;
    }
    modified += 1;
    const srcCreate = viewCreateStatements(src);
    const tgtCreate = viewCreateStatements(tgt);
    // 仅在双方都有 DDL（可重建）时才生成 DROP + CREATE；缺少定义时绝不先 DROP 导致视图丢失
    const canRebuildForward = Boolean(src.ddl?.trim());
    const canRebuildBackward = Boolean(tgt.ddl?.trim());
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
          statements: canRebuildForward
            ? [dropTarget, ...srcCreate.statements]
            : srcCreate.statements,
          rollbackStatements: canRebuildBackward
            ? [dropTarget, ...tgtCreate.statements]
            : tgtCreate.statements,
          warning: canRebuildForward
            ? "视图更新采用 DROP VIEW + CREATE VIEW（各引擎通用），期间依赖该视图的对象可能短暂失效"
            : "源视图缺少定义文本，已跳过 DROP（避免不可重建导致视图丢失），请手动更新视图",
        },
      ],
    });
  }
  return { groups, added, removed, modified };
}

export interface ObjectDiffResult {
  groups: TableDiffGroup[];
  added: number;
  removed: number;
  modified: number;
}

function objectKey(object: DbObjectNode): string {
  return `${object.objectType.trim().toUpperCase()}:${object.name.trim().toLowerCase()}`;
}

function objectDropStatements(
  kind: ConnectionKind,
  database: string,
  object: DbObjectNode,
): { statements: string[]; warning?: string } {
  const drop = buildDropNamedObjectSql(kind, database, object.objectType, object.name);
  if (drop) return { statements: [drop] };
  return {
    statements: [`-- 当前引擎（${kind}）不支持自动 DROP ${object.objectType} ${object.name}，请手动处理`],
    warning: `当前引擎不支持自动删除 ${objectTypeLabel(object.objectType)}，请在目标库手动处理`,
  };
}

function objectCreateStatements(object: DbObjectNode): { statements: string[]; warning?: string } {
  const definition = object.definition?.trim();
  if (definition) return { statements: [ensureSemicolon(definition)] };
  return {
    statements: [`-- ${objectTypeLabel(object.objectType)} ${object.name} 缺少定义文本，请在目标库手动创建`],
    warning: "源对象缺少定义文本，无法自动生成创建语句（Oracle 对象元数据仅含名称/类型）",
  };
}

/** 对比源/目标例程、触发器、序列、事件对象（按类型 + 名称匹配）。 */
export function computeObjectDiffGroups(
  sourceObjects: DbObjectNode[],
  targetObjects: DbObjectNode[],
  targetKind: ConnectionKind,
  targetDatabase: string,
): ObjectDiffResult {
  const srcMap = new Map(sourceObjects.map((o) => [objectKey(o), o]));
  const tgtMap = new Map(targetObjects.map((o) => [objectKey(o), o]));
  const groups: TableDiffGroup[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  const keys = Array.from(new Set([...srcMap.keys(), ...tgtMap.keys()])).sort();

  for (const key of keys) {
    const src = srcMap.get(key);
    const tgt = tgtMap.get(key);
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
            objectName: tgt.name,
            summary: `目标库多余${objectTypeLabel(tgt.objectType)} ${tgt.name}（删除将永久移除该对象定义）`,
            sourceDetail: "不存在",
            targetDetail: tgt.comment?.trim() || tgt.objectType,
            isDestructive: true,
            statements: dropped.statements,
            rollbackStatements: created.statements,
            warning: dropped.warning,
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
    const srcCreate = objectCreateStatements(src);
    const tgtCreate = objectCreateStatements(tgt);
    const canRebuild = Boolean(src.definition?.trim()) && !dropped.warning;
    groups.push({
      table: tgt.name,
      objectLabel: `${objectTypeLabel(tgt.objectType)} ${tgt.name}`,
      status: "modified",
      items: [
        {
          id: `obj-mod-${key}`,
          table: tgt.name,
          kind: "object_modified",
          objectName: tgt.name,
          summary: `${objectTypeLabel(tgt.objectType)}定义变更 ${tgt.name}`,
          sourceDetail: `定义 ${src.definition?.trim().length ?? 0} 字符`,
          targetDetail: `定义 ${tgt.definition?.trim().length ?? 0} 字符`,
          isDestructive: false,
          statements: canRebuild ? [...dropped.statements, ...srcCreate.statements] : srcCreate.statements,
          rollbackStatements: canRebuild ? [...dropped.statements, ...tgtCreate.statements] : tgtCreate.statements,
          warning: canRebuild
            ? "对象更新采用 DROP + CREATE（各引擎通用），请确认无并发依赖"
            : (srcCreate.warning ?? dropped.warning),
        },
      ],
    });
  }
  return { groups, added, removed, modified };
}
