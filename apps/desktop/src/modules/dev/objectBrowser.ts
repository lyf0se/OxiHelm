import { supportsSqlExecution } from "../../lib/connectionCapabilities";
import type {
  ConnectionKind,
  DbColumnMeta,
  DbDatabaseNode,
  DbForeignKeyMeta,
  DbIndexMeta,
  DbTableStructure,
} from "../../types/oxihelm";
import { quoteTableIdent } from "../devSqlMutation";

/** 对象浏览器支持的类型；OTHER 用于兼容驱动返回的未知类型。 */
export const BROWSER_OBJECT_TYPES = [
  "TABLE",
  "VIEW",
  "FUNCTION",
  "PROCEDURE",
  "TRIGGER",
  "SEQUENCE",
  "EVENT",
  "OTHER",
] as const;

export type BrowserObjectType = (typeof BROWSER_OBJECT_TYPES)[number];

/** 类型筛选值：ROUTINE 合并函数与存储过程。 */
export type ObjectTypeFilter = "ALL" | "ROUTINE" | Exclude<BrowserObjectType, "OTHER">;

export type ObjectSortBy = "name" | "rows";
export type ObjectSortDirection = "asc" | "desc";
export type ObjectViewMode = "list" | "grid";

export const OBJECT_TYPE_LABELS: Record<BrowserObjectType, string> = {
  TABLE: "表",
  VIEW: "视图",
  FUNCTION: "函数",
  PROCEDURE: "存储过程",
  TRIGGER: "触发器",
  SEQUENCE: "序列",
  EVENT: "事件",
  OTHER: "其他",
};

/** 对象类型徽标样式（对象浏览器列表与详情共用）。 */
export const OBJECT_TYPE_BADGE_CLASS: Record<BrowserObjectType, string> = {
  TABLE: "bg-sky-500/15 text-sky-300",
  VIEW: "bg-violet-500/15 text-violet-300",
  FUNCTION: "bg-emerald-500/15 text-emerald-300",
  PROCEDURE: "bg-amber-500/15 text-amber-300",
  TRIGGER: "bg-orange-500/15 text-orange-300",
  SEQUENCE: "bg-teal-500/15 text-teal-300",
  EVENT: "bg-pink-500/15 text-pink-300",
  OTHER: "bg-slate-700/60 text-slate-300",
};

export const OBJECT_FILTER_OPTIONS: ReadonlyArray<{
  value: ObjectTypeFilter;
  label: string;
}> = [
  { value: "ALL", label: "全部" },
  { value: "TABLE", label: "表" },
  { value: "VIEW", label: "视图" },
  { value: "ROUTINE", label: "例程" },
  { value: "TRIGGER", label: "触发器" },
  { value: "SEQUENCE", label: "序列" },
  { value: "EVENT", label: "事件" },
];

/** 统一对象条目：表/视图与数据库对象共用同一结构。 */
export interface BrowserObjectItem {
  name: string;
  objectType: BrowserObjectType;
  comment?: string | null;
  /** 触发器所属表（PostgreSQL `DROP TRIGGER ... ON <表>` 必需）。 */
  parentTable?: string | null;
  rowEstimate?: number | null;
  columns?: DbColumnMeta[];
  indexes?: DbIndexMeta[];
  foreignKeys?: DbForeignKeyMeta[];
  ddl?: string | null;
}

export interface ObjectFilterOptions {
  type?: ObjectTypeFilter;
  keyword?: string;
  sortBy?: ObjectSortBy;
  sortDirection?: ObjectSortDirection;
}

export interface ObjectSummary {
  total: number;
  byType: Record<BrowserObjectType, number>;
  routines: number;
}

/** 对象唯一标识：类型 + 名称，避免同名不同类型冲突。 */
export function objectIdentity(item: Pick<BrowserObjectItem, "name" | "objectType">): string {
  return `${item.objectType}:${item.name}`;
}

function normalizeObjectType(raw: string): BrowserObjectType {
  const upper = raw.trim().toUpperCase();
  return (BROWSER_OBJECT_TYPES as readonly string[]).includes(upper)
    ? (upper as BrowserObjectType)
    : "OTHER";
}

function normalizeTableType(raw: string): BrowserObjectType {
  const upper = raw.trim().toUpperCase();
  if (upper.includes("VIEW")) return "VIEW";
  if (upper.includes("TABLE") || upper === "") return "TABLE";
  return normalizeObjectType(upper);
}

function dedupeItems(items: BrowserObjectItem[]): BrowserObjectItem[] {
  const seen = new Set<string>();
  const result: BrowserObjectItem[] = [];
  for (const item of items) {
    const key = objectIdentity(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * 合并 database.tables 与 database.objects 为统一对象清单，并按需挂载表结构元数据。
 * 纯函数、全程只读。
 */
export function collectObjects(
  database: DbDatabaseNode,
  structures?: DbTableStructure[],
): BrowserObjectItem[] {
  const structureMap = new Map<string, DbTableStructure>();
  for (const structure of structures ?? []) {
    if (structure.database && database.name && structure.database !== database.name) continue;
    structureMap.set(structure.table, structure);
  }

  const byKey = new Map<string, BrowserObjectItem>();
  const upsert = (item: BrowserObjectItem) => {
    const key = objectIdentity(item);
    const previous = byKey.get(key);
    if (!previous) {
      byKey.set(key, item);
      return;
    }
    byKey.set(key, {
      ...previous,
      ...item,
      comment: item.comment?.trim() ? item.comment : previous.comment,
      rowEstimate: item.rowEstimate ?? previous.rowEstimate,
      columns: item.columns ?? previous.columns,
      indexes: item.indexes ?? previous.indexes,
      foreignKeys: item.foreignKeys ?? previous.foreignKeys,
      ddl: item.ddl?.trim() ? item.ddl : previous.ddl,
    });
  };

  for (const table of database.tables ?? []) {
    const structure = structureMap.get(table.name);
    upsert({
      name: table.name,
      objectType: normalizeTableType(table.tableType),
      comment: table.comment ?? null,
      rowEstimate: table.rowEstimate ?? null,
      columns: structure?.columns,
      indexes: structure?.indexes,
      foreignKeys: structure?.foreignKeys,
      ddl: structure?.ddl ?? null,
    });
  }

  for (const object of database.objects ?? []) {
    upsert({
      name: object.name,
      objectType: normalizeObjectType(object.objectType),
      comment: object.comment ?? null,
      parentTable: object.parentTable ?? null,
      ddl: object.definition?.trim() ? object.definition : null,
    });
  }

  return [...byKey.values()];
}

/** 按类型、名称/注释关键字筛选，并按名称或预估行数排序。 */
export function filterObjects(
  items: BrowserObjectItem[],
  options: ObjectFilterOptions = {},
): BrowserObjectItem[] {
  const { type = "ALL", keyword = "", sortBy = "name", sortDirection = "asc" } = options;
  const needle = keyword.trim().toLowerCase();

  const filtered = items.filter((item) => {
    if (type === "ROUTINE") {
      if (item.objectType !== "FUNCTION" && item.objectType !== "PROCEDURE") return false;
    } else if (type !== "ALL" && item.objectType !== type) {
      return false;
    }
    if (needle) {
      const haystack = `${item.name} ${item.comment ?? ""}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });

  const direction = sortDirection === "desc" ? -1 : 1;
  return filtered.sort((a, b) => {
    if (sortBy === "rows") {
      const left = a.rowEstimate ?? null;
      const right = b.rowEstimate ?? null;
      if (left === null && right !== null) return 1;
      if (right === null && left !== null) return -1;
      if (left !== null && right !== null && left !== right) {
        return (left - right) * direction;
      }
    }
    const nameOrder =
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name);
    return sortBy === "name" ? nameOrder * direction : nameOrder;
  });
}

/** 统计各类型对象数量与例程合计。 */
export function buildObjectSummary(items: BrowserObjectItem[]): ObjectSummary {
  const byType = Object.fromEntries(BROWSER_OBJECT_TYPES.map((type) => [type, 0])) as Record<
    BrowserObjectType,
    number
  >;
  for (const item of items) {
    byType[item.objectType] += 1;
  }
  return {
    total: items.length,
    byType,
    routines: byType.FUNCTION + byType.PROCEDURE,
  };
}

/** 生成选中对象名称清单（每行一个，只读复制文本，不执行 SQL）。 */
export function buildBatchCopyText(items: BrowserObjectItem[]): string {
  return dedupeItems(items)
    .map((item) => item.name)
    .join("\n");
}

/** 生成选中对象的 DDL / 定义文本（只读复制文本，不执行 SQL）。 */
export function buildBatchDefinitionText(items: BrowserObjectItem[]): string {
  return dedupeItems(items)
    .map((item) => {
      const definition = item.ddl?.trim();
      return `-- ${item.objectType} ${item.name}\n${definition || "-- 暂无定义"}`;
    })
    .join("\n\n");
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** 生成 Markdown 对象清单（只读导出）。 */
export function buildObjectInventoryMarkdown(
  items: BrowserObjectItem[],
  meta: { connName: string; database: string },
): string {
  const unique = dedupeItems(items);
  const lines = [
    `# 对象清单：${meta.connName} / ${meta.database || "—"}`,
    "",
    `共 ${unique.length} 个对象`,
    "",
    "| 类型 | 名称 | 注释 | 预估行数 | 字段数 |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const item of unique) {
    lines.push(
      `| ${OBJECT_TYPE_LABELS[item.objectType]} | ${escapeMarkdownCell(item.name)} | ${escapeMarkdownCell(item.comment?.trim() || "—")} | ${item.rowEstimate ?? "—"} | ${item.columns?.length ?? "—"} |`,
    );
  }
  return lines.join("\n");
}


/** 批量删除单条可执行语句。 */
export interface BatchDropStatement {
  key: string;
  name: string;
  objectType: BrowserObjectType;
  sql: string;
}

/** 批量删除中被跳过的对象及原因。 */
export interface BatchDropSkipped {
  key: string;
  name: string;
  reason: string;
}

/** 批量删除执行计划（按对象逐个 DROP，单对象失败不中断）。 */
export interface BatchDropPlan {
  statements: BatchDropStatement[];
  skipped: BatchDropSkipped[];
}

const DROP_SUPPORTED_KINDS: Record<string, readonly ConnectionKind[]> = {
  FUNCTION: ["mysql", "mariadb", "postgres", "sqlserver", "oracle"],
  PROCEDURE: ["mysql", "mariadb", "postgres", "sqlserver", "oracle"],
  TRIGGER: ["mysql", "mariadb", "sqlite", "postgres", "sqlserver", "oracle"],
  SEQUENCE: ["mariadb", "postgres", "sqlserver", "oracle"],
  EVENT: ["mysql", "mariadb"],
};

/**
 * 按目标方言生成对象的 DROP 语句；不支持的引擎/对象类型返回 null（显式跳过而非静默执行）。
 * 函数/过程按对象名生成语句，带参数重载时可能需手动补充参数签名（执行失败会记录并继续其余对象）。
 */
export function buildDropObjectSql(
  kind: ConnectionKind,
  database: string,
  item: Pick<BrowserObjectItem, "name" | "objectType"> & { parentTable?: string | null },
): string | null {
  if (!supportsSqlExecution(kind)) return null;
  const quoted = quoteTableIdent(kind, database ?? "", item.name);
  if (item.objectType === "TABLE") return `DROP TABLE ${quoted};`;
  if (item.objectType === "VIEW") return `DROP VIEW ${quoted};`;
  const supported = DROP_SUPPORTED_KINDS[item.objectType];
  if (!supported || !supported.includes(kind)) return null;
  if (item.objectType === "TRIGGER" && kind === "postgres") {
    // PostgreSQL 必须使用 DROP TRIGGER <name> ON <parent_table>，缺少所属表时显式拒绝生成
    const parent = item.parentTable?.trim();
    if (!parent) return null;
    return `DROP TRIGGER ${quoted} ON ${quoteTableIdent(kind, database ?? "", parent)};`;
  }
  return `DROP ${item.objectType} ${quoted};`;
}

/** 为选中对象生成批量删除执行计划（逐个 DROP，保留顺序并标注跳过项）。 */
export function planBatchDrop(
  kind: ConnectionKind,
  database: string,
  items: BrowserObjectItem[],
): BatchDropPlan {
  const statements: BatchDropStatement[] = [];
  const skipped: BatchDropSkipped[] = [];
  for (const item of dedupeItems(items)) {
    const key = objectIdentity(item);
    const sql = buildDropObjectSql(kind, database, item);
    if (sql) {
      statements.push({ key, name: item.name, objectType: item.objectType, sql });
    } else if (kind === "postgres" && item.objectType === "TRIGGER" && !item.parentTable?.trim()) {
      skipped.push({
        key,
        name: item.name,
        reason: "缺少触发器所属表（parentTable），无法生成 PostgreSQL DROP TRIGGER ... ON <表> 语句",
      });
    } else {
      skipped.push({
        key,
        name: item.name,
        reason: `当前引擎（${kind}）不支持通过对象浏览器删除 ${OBJECT_TYPE_LABELS[item.objectType]}，请使用专属 DDL 手动处理`,
      });
    }
  }
  return { statements, skipped };
}

/** 生成批量导出 SQL 文件内容（对象定义按类型注释分组，缺失定义显式标注）。 */
export function buildBatchSqlExport(items: BrowserObjectItem[]): string {
  const unique = dedupeItems(items);
  const header = [
    "-- OxiHelm 对象批量导出",
    `-- 对象数量：${unique.length}`,
    "-- 说明：以下为对象 DDL / 定义原文；执行前请核对目标库与依赖顺序",
  ].join("\n");
  const sections = unique.map((item) => {
    const raw = item.ddl?.trim() ?? "";
    const body = raw
      ? raw.endsWith(";")
        ? raw
        : `${raw};`
      : "-- 暂无 DDL / 定义文本";
    return `-- ${item.objectType} ${item.name}\n${body}`;
  });
  return `${header}\n\n${sections.join("\n\n")}\n`;
}

/** 生成批量导出 SQL 文件的安全默认文件名。 */
export function buildBatchSqlExportFilename(connName: string, database: string): string {
  const safePart = (value: string) =>
    value
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "schema";
  return `oxihelm_objects_${safePart(connName)}_${safePart(database || "default")}.sql`;
}
