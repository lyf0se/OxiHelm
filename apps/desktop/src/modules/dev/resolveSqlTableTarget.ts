import type { DbSchemaTree } from "../../types/oxihelm";

/** Ctrl/Cmd+Click 跳表结构时解析出的真实对象目标（区分表/视图，避免视图被按 TABLE 打开而开放写入口）。 */
export interface ResolvedSqlTableTarget {
  database: string;
  tableName: string;
  tableType: string;
}

/**
 * 将 SQL 中命中的 `[schema|db.]table` 映射回对象树中的真实表/视图节点：
 * - 同名库节点直接包含裸表名（MySQL / MariaDB / ClickHouse / SQL Server / SQLite）；
 * - PostgreSQL / SQL Server 当前库节点内表名可能为 `schema.table`（public/dbo 为裸表名）；
 * - 未限定时优先当前活跃库，再回退其它库的裸表名；
 * - 无法命中时按 TABLE 回退到给定库/表名（保持旧行为）。
 */
export function resolveSqlTableTarget(
  schema: DbSchemaTree | null,
  defaultDatabase: string,
  database: string | null,
  table: string,
): ResolvedSqlTableTarget {
  const databases = schema?.databases ?? [];
  const prefer = (dbName: string): string => (dbName.trim() ? dbName : defaultDatabase);
  if (database) {
    const dbNode = databases.find((d) => d.name === database);
    const direct = dbNode?.tables.find((t) => t.name === table);
    if (direct) {
      return { database: dbNode?.name ?? database, tableName: direct.name, tableType: direct.tableType };
    }
    for (const node of databases) {
      const qualified = node.tables.find((t) => t.name === `${database}.${table}`);
      if (qualified) {
        return { database: node.name, tableName: qualified.name, tableType: qualified.tableType };
      }
    }
    // PostgreSQL `public.orders` / SQL Server `dbo.orders`：树中表名为裸 `orders`，位于当前/默认库节点
    if (database.toLowerCase() === "public" || database.toLowerCase() === "dbo") {
      const defaultNode = databases.find((d) => d.name === defaultDatabase);
      const bare = defaultNode?.tables.find((t) => t.name === table);
      if (bare && defaultNode) {
        return { database: defaultNode.name, tableName: bare.name, tableType: bare.tableType };
      }
    }
    return { database: database, tableName: table, tableType: "TABLE" };
  }
  const preferred = databases.find((d) => d.name === defaultDatabase);
  const ordered = preferred ? [preferred, ...databases.filter((d) => d !== preferred)] : databases;
  for (const node of ordered) {
    const bare = node.tables.find((t) => t.name === table);
    if (bare) {
      return { database: node.name, tableName: bare.name, tableType: bare.tableType };
    }
  }
  return { database: prefer(defaultDatabase), tableName: table, tableType: "TABLE" };
}
