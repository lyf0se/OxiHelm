import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbSchemaTree,
  DbTableStructure,
} from "../../types/oxihelm";
import { ObjectBrowserModal } from "./ObjectBrowserModal";

/** 单次对象浏览器最多预加载结构的表/视图数量上限。 */
export const MAX_OBJECT_STRUCTURES = 200;
/** 结构预加载并发度。 */
const STRUCTURE_LOAD_CONCURRENCY = 8;

/** 收集需要预加载结构的表/视图名（去重并限制上限）。 */
export function collectStructureTargets(node: DbDatabaseNode): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const table of node.tables ?? []) {
    if (!table.name || seen.has(table.name)) continue;
    seen.add(table.name);
    names.push(table.name);
    if (names.length >= MAX_OBJECT_STRUCTURES) break;
  }
  return names;
}

/** 并发受限地懒加载表/视图结构；单表失败（权限受限/视图不支持）不影响其余对象展示。 */
export async function loadObjectStructures(
  connectionId: string,
  database: string,
  tables: string[],
): Promise<DbTableStructure[]> {
  const results: DbTableStructure[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < tables.length) {
      const name = tables[cursor];
      cursor += 1;
      try {
        results.push(await oxiBridge.dbTableStructure(connectionId, database || null, name));
      } catch {
        // 单表结构读取失败时跳过该对象，避免阻断整个浏览器
      }
    }
  };
  const workers = Math.min(STRUCTURE_LOAD_CONCURRENCY, tables.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

export interface ObjectBrowserLoaderProps {
  connection: ConnectionSummary;
  database: string;
  schema?: DbDatabaseNode;
  onClose: () => void;
  onCopyText?: (text: string, label: string) => Promise<void>;
  onOpenTable?: (tableName: string) => void;
}

/**
 * 对象浏览器懒加载壳：先确保当前库节点（缺失时按需拉取 schema 树），
 * 再按需并发加载表/视图结构并注入 `structures`，保证右侧详情可展示字段/索引/外键/DDL。
 */
export function ObjectBrowserLoader({
  connection,
  database,
  schema,
  onClose,
  onCopyText,
  onOpenTable,
}: ObjectBrowserLoaderProps) {
  const effectiveDb =
    database.trim() ||
    (connection.database ?? "").trim() ||
    (connection.kind === "sqlite" ? "main" : "");
  const [node, setNode] = useState<DbDatabaseNode | null>(schema ?? null);
  const [structures, setStructures] = useState<DbTableStructure[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const disposedRef = useRef(false);

  const loadAll = useCallback(async () => {
    disposedRef.current = false;
    setLoading(true);
    setError(null);
    try {
      let dbNode: DbDatabaseNode | null = schema ?? null;
      if (!dbNode) {
        const tree: DbSchemaTree = await oxiBridge.dbSchemaTree(connection.id);
        dbNode =
          tree.databases.find((d) => d.name === effectiveDb) ??
          tree.databases.find((d) => d.name === (connection.database ?? "")) ??
          tree.databases[0] ??
          { name: effectiveDb || "main", tables: [] };
      }
      const targets = collectStructureTargets(dbNode);
      const loaded =
        targets.length > 0
          ? await loadObjectStructures(connection.id, effectiveDb || dbNode.name, targets)
          : [];
      if (disposedRef.current) return;
      setNode(dbNode);
      setStructures(loaded);
    } catch (err) {
      if (!disposedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!disposedRef.current) setLoading(false);
    }
  }, [connection.id, connection.database, effectiveDb, schema]);

  useEffect(() => {
    void loadAll();
    return () => {
      disposedRef.current = true;
    };
  }, [loadAll]);

  if (loading || error || !node) {
    return (
      <ModalBackdrop
        onClose={onClose}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="对象浏览器加载中"
          className="flex flex-col items-center gap-3 rounded-2xl border border-slate-700/90 bg-surface px-6 py-5 text-xs text-slate-300 shadow-2xl"
        >
          {error ? (
            <>
              <span className="text-red-300">读取对象结构与 DDL 失败：{error}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-3 py-1.5 hover:bg-elevated"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重试
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 hover:bg-elevated"
                >
                  关闭
                </button>
              </div>
            </>
          ) : (
            <span className="inline-flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              正在加载对象字段、索引与 DDL 定义...
            </span>
          )}
        </div>
      </ModalBackdrop>
    );
  }

  return (
    <ObjectBrowserModal
      connName={connection.name}
      database={effectiveDb || node.name}
      schema={node}
      structures={structures}
      onClose={onClose}
      onCopyText={onCopyText}
      onOpenTable={onOpenTable}
    />
  );
}
