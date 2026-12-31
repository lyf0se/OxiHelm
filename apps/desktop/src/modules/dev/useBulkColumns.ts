import { useEffect, useRef, useState } from "react";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";

export type BulkColumnsByDb = Record<string, Record<string, DbColumnMeta[]>>;

/** 按当前连接与已加载数据库懒加载全库列目录（失败静默降级，不阻断补全）。 */
export function useBulkColumns(
  connection: ConnectionSummary | null,
  activeDatabase: string,
  loadedDbs: Record<string, boolean>,
  currentSchema: DbSchemaTree | null,
): BulkColumnsByDb {
  const [bulkColumnsByDb, setBulkColumnsByDb] = useState<BulkColumnsByDb>({});
  const loadingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!connection || !activeDatabase || connection.kind === "redis") return;
    const dbKey = `${connection.id}::${activeDatabase}`;
    if (!loadedDbs[dbKey]) return;
    if (!currentSchema?.databases.some((db) => db.name === activeDatabase)) return;
    if (bulkColumnsByDb[dbKey] || loadingRef.current.has(dbKey)) return;
    loadingRef.current.add(dbKey);
    void Promise.resolve()
      .then(() => oxiBridge.dbTableColumnsBulk(connection.id, activeDatabase))
      .then((res) => {
        setBulkColumnsByDb((prev) =>
          prev[dbKey] ? prev : { ...prev, [dbKey]: res.columnsByTable ?? {} },
        );
      })
      .catch(() => {
        // 列目录获取失败不影响已打开表结构的补全
      })
      .finally(() => {
        loadingRef.current.delete(dbKey);
      });
  }, [connection, activeDatabase, loadedDbs, currentSchema, bulkColumnsByDb]);

  return bulkColumnsByDb;
}
