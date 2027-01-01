import { useEffect, useRef, useState } from "react";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";

export type BulkColumnsByDb = Record<string, Record<string, DbColumnMeta[]>>;

/**
 * 按当前连接与已加载数据库懒加载全库列目录（失败静默降级，不阻断补全）。
 *
 * 建表/改表/删表/刷新对象树后 `currentSchema` 会被替换为新对象，
 * 此时失效该连接的列目录缓存并重新拉取，避免编辑器补全停留在旧列集合。
 */
export function useBulkColumns(
  connection: ConnectionSummary | null,
  activeDatabase: string,
  loadedDbs: Record<string, boolean>,
  currentSchema: DbSchemaTree | null,
): BulkColumnsByDb {
  const [bulkColumnsByDb, setBulkColumnsByDb] = useState<BulkColumnsByDb>({});
  const inFlightRef = useRef<Map<string, number>>(new Map());
  const generationRef = useRef<Record<string, number>>({});
  const schemaMarkRef = useRef<{ connId: string; schema: DbSchemaTree | null } | null>(null);

  // 对象树对象身份变化即视为结构版本变更（DDL 成功后 DevWorkbench 会重新拉取并替换 currentSchema）。
  useEffect(() => {
    if (!connection) return;
    const connId = connection.id;
    const mark = schemaMarkRef.current;
    if (mark && mark.connId === connId && mark.schema === currentSchema) return;
    schemaMarkRef.current = { connId, schema: currentSchema };
    generationRef.current[connId] = (generationRef.current[connId] ?? 0) + 1;
    const prefix = `${connId}::`;
    for (const key of Array.from(inFlightRef.current.keys())) {
      if (key.startsWith(prefix)) inFlightRef.current.delete(key);
    }
    setBulkColumnsByDb((prev) => {
      const keys = Object.keys(prev);
      if (!keys.some((k) => k.startsWith(prefix))) return prev;
      const next: BulkColumnsByDb = {};
      for (const key of keys) {
        if (!key.startsWith(prefix)) next[key] = prev[key];
      }
      return next;
    });
  }, [connection, currentSchema]);

  useEffect(() => {
    if (!connection || !activeDatabase || connection.kind === "redis") return;
    const connId = connection.id;
    const dbKey = `${connId}::${activeDatabase}`;
    if (!loadedDbs[dbKey]) return;
    if (!currentSchema?.databases.some((db) => db.name === activeDatabase)) return;
    if (bulkColumnsByDb[dbKey]) return;
    const generation = generationRef.current[connId] ?? 0;
    if (inFlightRef.current.get(dbKey) === generation) return;
    inFlightRef.current.set(dbKey, generation);
    void Promise.resolve()
      .then(() => oxiBridge.dbTableColumnsBulk(connId, activeDatabase))
      .then((res) => {
        if ((generationRef.current[connId] ?? 0) !== generation) return;
        setBulkColumnsByDb((prev) =>
          prev[dbKey] ? prev : { ...prev, [dbKey]: res.columnsByTable ?? {} },
        );
      })
      .catch(() => {
        // 列目录获取失败不影响已打开表结构的补全
      })
      .finally(() => {
        if (inFlightRef.current.get(dbKey) === generation) inFlightRef.current.delete(dbKey);
      });
  }, [connection, activeDatabase, loadedDbs, currentSchema, bulkColumnsByDb]);

  return bulkColumnsByDb;
}
