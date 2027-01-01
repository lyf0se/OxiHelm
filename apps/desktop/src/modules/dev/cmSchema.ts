import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import type { ConnectionKind, DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";
import type { DevTab } from "./helpers";

/** 构造 CodeMirror SQL 字段补全项：detail 保留原生类型，info 补充主键/非空/默认值与注释。 */
function columnCompletion(col: DbColumnMeta): Completion {
  const lines: string[] = [`类型: ${col.dataType || "未知"}`];
  const flags: string[] = [];
  if (col.isPrimaryKey) flags.push("主键 PK");
  if (col.nullable === false) flags.push("NOT NULL");
  if (flags.length > 0) lines.push(flags.join(" · "));
  if (col.defaultValue) lines.push(`默认值: ${col.defaultValue}`);
  if (col.extra) lines.push(`附加: ${col.extra}`);
  if (col.comment) lines.push(`注释: ${col.comment}`);
  return {
    label: col.name,
    type: "property",
    detail: col.dataType || undefined,
    info: lines.join("\n"),
  };
}

/**
 * 合并已打开表结构与全库批量列目录，保证任意表输入表名加点后都可补全字段。
 *
 * 口径与 `sqlIdentifierAt.resolveTableRefFromSchema` 一致：
 * - `schema.table` / `db.table` 限定键精确到所属库/schema，不合并其它库的同名表列；
 * - 顶层无限定键只提升当前活跃库（`activeDatabase` 为空时提升全部）的表，同名表不会互相覆盖；
 * - 已打开标签页的表结构优先于批量列目录，并合并批量目录中新增的字段。
 */
export function buildCmSchema(
  schema: DbSchemaTree | null,
  tabs: DevTab[],
  activeDatabase: string,
  bulkColumnsByDb: Record<string, Record<string, DbColumnMeta[]>>,
  kind?: ConnectionKind,
): SQLNamespace {
  const openedColumns = new Map<string, Completion[]>();
  for (const tab of tabs) {
    if (tab.kind === "table" && tab.structure?.columns.length) {
      openedColumns.set(
        `${tab.database}.${tab.tableName}`,
        tab.structure.columns.map(columnCompletion),
      );
    }
  }

  const bulkColumns = new Map<string, Completion[]>();
  for (const [dbName, columnsByTable] of Object.entries(bulkColumnsByDb)) {
    for (const [tableName, columns] of Object.entries(columnsByTable ?? {})) {
      if (!columns?.length) continue;
      bulkColumns.set(`${dbName}.${tableName}`, columns.map(columnCompletion));
    }
  }

  const mergeColumns = (preferred: Completion[], fallback: Completion[]): Completion[] => {
    if (!preferred.length) return fallback;
    const labels = new Set(preferred.map((c) => c.label));
    return [...preferred, ...fallback.filter((c) => !labels.has(c.label))];
  };

  const ns: Record<string, SQLNamespace> = {};
  if (schema) {
    for (const db of schema.databases) {
      const dbTables: Record<string, SQLNamespace> = {};
      for (const tbl of db.tables) {
        const qualified = `${db.name}.${tbl.name}`;
        const cols = mergeColumns(
          openedColumns.get(qualified) ?? [],
          bulkColumns.get(qualified) ?? [],
        );
        dbTables[tbl.name] = cols;
        // PostgreSQL / SQL Server 的表节点可能以 `schema.table` 命名（默认 schema 为裸表名）：
        // 同时写入 schema 命名空间，使 `sales.orders.` / `public.orders.` / `dbo.orders.` 限定补全与
        // Ctrl+Click 解析口径一致。
        if (kind === "postgres" || kind === "sqlserver") {
          const dot = tbl.name.indexOf(".");
          const defaultSchema = kind === "sqlserver" ? "dbo" : "public";
          const schemaName = dot > 0 ? tbl.name.slice(0, dot) : defaultSchema;
          const tableName = dot > 0 ? tbl.name.slice(dot + 1) : tbl.name;
          if (schemaName && tableName) {
            const existing = ns[schemaName];
            const schemaNs: Record<string, SQLNamespace> = existing && !Array.isArray(existing)
              ? { ...(existing as Record<string, SQLNamespace>) }
              : {};
            schemaNs[tableName] = cols;
            ns[schemaName] = schemaNs;
          }
        }
        // 仅把当前活跃库/schema 的表提升到顶层，便于未写前缀时补全；避免跨库同名表互相覆盖
        if (!activeDatabase || db.name === activeDatabase) {
          ns[tbl.name] = cols;
        }
      }
      ns[db.name] = dbTables;
    }
  }
  return ns;
}
