import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import type { DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";
import type { DevTab } from "./helpers";

/** 构造 CodeMirror SQL 字段补全项，附带数据库原生类型与注释提示。 */
function columnCompletion(col: DbColumnMeta): Completion {
  return {
    label: col.name,
    type: "property",
    detail: col.dataType || undefined,
    ...(col.comment ? { info: col.comment } : {}),
  };
}

/** 合并已打开表结构与全库批量列目录，保证任意表输入表名加点后都可补全字段。 */
export function buildCmSchema(
  schema: DbSchemaTree | null,
  tabs: DevTab[],
  activeDatabase: string,
  bulkColumnsByDb: Record<string, Record<string, DbColumnMeta[]>>,
): SQLNamespace {
  const openedColumns = new Map<string, Completion[]>();
  for (const tab of tabs) {
    if (tab.kind === "table" && tab.structure?.columns.length) {
      const cols = tab.structure.columns.map(columnCompletion);
      openedColumns.set(`${tab.database}.${tab.tableName}`, cols);
      openedColumns.set(tab.tableName, cols);
    }
  }

  const bulkColumns = new Map<string, Completion[]>();
  for (const [dbName, columnsByTable] of Object.entries(bulkColumnsByDb)) {
    for (const [tableName, columns] of Object.entries(columnsByTable ?? {})) {
      if (!columns?.length) continue;
      const cols = columns.map(columnCompletion);
      bulkColumns.set(`${dbName}.${tableName}`, cols);
      bulkColumns.set(tableName, cols);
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
          openedColumns.get(qualified) ?? openedColumns.get(tbl.name) ?? [],
          bulkColumns.get(qualified) ?? bulkColumns.get(tbl.name) ?? [],
        );
        dbTables[tbl.name] = cols;
        // 同时把当前活跃库的表提升到顶层，便于未写库前缀时直接补全表与字段
        if (!activeDatabase || db.name === activeDatabase) {
          ns[tbl.name] = cols;
        }
      }
      ns[db.name] = dbTables;
    }
  }
  return ns;
}
