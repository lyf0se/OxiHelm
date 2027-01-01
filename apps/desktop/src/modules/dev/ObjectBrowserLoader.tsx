import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbSchemaTree,
  DbTableStructure,
  RiskAssessment,
  RiskAssessInput,
} from "../../types/oxihelm";
import { ObjectBrowserModal } from "./ObjectBrowserModal";

/** 结构预加载并发度（不设数量上限，全部对象都会尝试加载）。 */
const STRUCTURE_LOAD_CONCURRENCY = 8;

export interface StructureLoadFailure {
  name: string;
  error: string;
}

/** 收集需要预加载结构的表/视图名（去重，不限数量）。 */
export function collectStructureTargets(node: DbDatabaseNode): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const table of node.tables ?? []) {
    if (!table.name || seen.has(table.name)) continue;
    seen.add(table.name);
    names.push(table.name);
  }
  return names;
}

/** 并发受限地懒加载表/视图结构；返回成功结构与失败明细（失败项显式上报，不静默吞错）。 */
export async function loadObjectStructures(
  connectionId: string,
  database: string,
  tables: string[],
): Promise<{ structures: DbTableStructure[]; failures: StructureLoadFailure[] }> {
  const structures: DbTableStructure[] = [];
  const failures: StructureLoadFailure[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < tables.length) {
      const name = tables[cursor];
      cursor += 1;
      try {
        structures.push(await oxiBridge.dbTableStructure(connectionId, database || null, name));
      } catch (err) {
        failures.push({ name, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };
  const workers = Math.min(STRUCTURE_LOAD_CONCURRENCY, tables.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const order = new Map(tables.map((name, idx) => [name, idx]));
  structures.sort((a, b) => (order.get(a.table) ?? 0) - (order.get(b.table) ?? 0));
  failures.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  return { structures, failures };
}

export interface ObjectBrowserLoaderProps {
  connection: ConnectionSummary;
  database: string;
  schema?: DbDatabaseNode;
  onClose: () => void;
  onCopyText?: (text: string, label: string) => Promise<void>;
  onOpenTable?: (tableName: string) => void;
  /** 批量删除所选对象时复用的风控确认回调。 */
  onRequestRisk?: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (phrase?: string) => Promise<void>,
  ) => void;
}

/**
 * 对象浏览器懒加载壳：
 * 1. 当前库节点缺失时拉取 schema 树；
 * 2. 目标库节点为空（PostgreSQL 非当前库 / 超过自动展开上限的库由后端返回空节点）时，
 *    按需调用 `dbListDatabaseObjects` 拉取该库表/视图与例程对象；
 * 3. 并发加载全部表/视图结构并注入 `structures`，失败项显式上报。
 */
export function ObjectBrowserLoader({
  connection,
  database,
  schema,
  onClose,
  onCopyText,
  onOpenTable,
  onRequestRisk,
}: ObjectBrowserLoaderProps) {
  const requestedDb =
    database.trim() ||
    (connection.database ?? "").trim() ||
    (connection.kind === "sqlite" ? "main" : "");
  const initialNode =
    schema && (!requestedDb || schema.name === requestedDb) ? schema : null;
  const [node, setNode] = useState<DbDatabaseNode | null>(initialNode);
  const [structures, setStructures] = useState<DbTableStructure[]>([]);
  const [failures, setFailures] = useState<StructureLoadFailure[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadAll = useCallback(async () => {
    // 每次请求独占序号：旧请求完成后发现序号已过期即丢弃结果，避免覆盖新库数据
    const seq = ++requestSeqRef.current;
    const isStale = () => requestSeqRef.current !== seq;
    setLoading(true);
    setError(null);
    try {
      let dbNode: DbDatabaseNode | null =
        schema && (!requestedDb || schema.name === requestedDb) ? schema : null;
      if (!dbNode) {
        const tree: DbSchemaTree = await oxiBridge.dbSchemaTree(connection.id);
        if (isStale()) return;
        const exact = requestedDb
          ? tree.databases.find((d) => d.name === requestedDb)
          : tree.databases[0];
        // 目标库不在 schema 树中时不得回退到无关库节点：以目标库名占位，待按库补载
        dbNode = exact ?? { name: requestedDb, tables: [] };
      }
      let dbName = requestedDb || dbNode.name;
      if ((dbNode.tables ?? []).length === 0 && (dbNode.objects ?? []).length === 0) {
        const hydrated = await oxiBridge.dbListDatabaseObjects(connection.id, dbName);
        if (isStale()) return;
        const hydratedName = (hydrated.name ?? "").trim();
        // 以补载结果更新节点名，保证后续结构 database 与节点 name 一致、不被 collectObjects 过滤掉
        dbNode = {
          ...dbNode,
          name: hydratedName || dbNode.name || dbName,
          tables: hydrated.tables ?? [],
          objects: hydrated.objects ?? [],
        };
        dbName = dbNode.name;
      }
      const resolvedDb = dbNode.name || dbName;
      const targets = collectStructureTargets(dbNode);
      const loaded =
        targets.length > 0
          ? await loadObjectStructures(connection.id, resolvedDb, targets)
          : { structures: [], failures: [] };
      if (isStale()) return;
      setNode(dbNode);
      setStructures(loaded.structures);
      setFailures(loaded.failures);
    } catch (err) {
      if (!isStale()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, [connection.id, connection.database, connection.kind, requestedDb, schema]);

  useEffect(() => {
    void loadAll();
    return () => {
      requestSeqRef.current += 1;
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
      database={node.name || requestedDb}
      schema={node}
      structures={structures}
      structureErrors={failures}
      onClose={onClose}
      onCopyText={onCopyText}
      onOpenTable={onOpenTable}
      connection={connection}
      onRequestRisk={onRequestRisk}
    />
  );
}
