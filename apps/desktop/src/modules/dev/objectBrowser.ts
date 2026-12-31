import type {
  DbColumnMeta,
  DbDatabaseNode,
  DbForeignKeyMeta,
  DbIndexMeta,
  DbTableStructure,
} from "../../types/oxihelm";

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
