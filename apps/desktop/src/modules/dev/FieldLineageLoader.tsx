import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";
import { FieldLineageModal } from "./FieldLineageModal";

export interface FieldLineageLoaderProps {
  connection: ConnectionSummary;
  database: string;
  focusTable?: string;
  onClose: () => void;
  onJumpToTable?: (tableName: string) => void;
}

/** 按当前库表清单懒加载表结构，再交给只读字段血缘面板展示。 */
export function FieldLineageLoader({
  connection,
  database,
  focusTable,
  onClose,
  onJumpToTable,
}: FieldLineageLoaderProps) {
  const effectiveDb =
    database.trim() ||
    connection.database ||
    (connection.kind === "sqlite" ? "main" : "");
  const [structures, setStructures] = useState<DbTableStructure[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const disposedRef = useRef(false);

  const loadAll = useCallback(async () => {
    disposedRef.current = false;
    setLoading(true);
    setError(null);
    try {
      const nodes = await oxiBridge.dbListDatabaseTables(connection.id, effectiveDb);
      const collected: DbTableStructure[] = [];
      for (const node of nodes) {
        try {
          const structure = await oxiBridge.dbTableStructure(
            connection.id,
            effectiveDb || null,
            node.name,
          );
          collected.push(structure);
        } catch {
          // 单表元数据读取失败不影响其余血缘分析
        }
      }
      if (!disposedRef.current) setStructures(collected);
    } catch (err) {
      if (!disposedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!disposedRef.current) setLoading(false);
    }
  }, [connection.id, effectiveDb]);

  useEffect(() => {
    void loadAll();
    return () => {
      disposedRef.current = true;
    };
  }, [loadAll]);

  if (loading) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-panel px-5 py-4 text-xs text-slate-300">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          正在读取表结构与依赖关系...
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-700 bg-panel px-6 py-5 text-xs text-slate-300">
          <span>读取字段血缘失败：{error}</span>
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
        </div>
      </div>
    );
  }

  return (
    <FieldLineageModal
      connName={connection.name}
      database={effectiveDb}
      tables={structures}
      focusTable={focusTable}
      onClose={onClose}
      onJumpToTable={onJumpToTable}
    />
  );
}
