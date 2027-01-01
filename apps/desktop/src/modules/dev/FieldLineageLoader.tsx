import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { loadSqlHistory } from "../../lib/sqlHistory";
import type { DbFieldLineageResult } from "../../types/dbLineage";
import type { ConnectionSummary } from "../../types/oxihelm";
import { FieldLineageModal } from "./FieldLineageModal";

export interface FieldLineageLoaderProps {
  connection: ConnectionSummary;
  database: string;
  focusTable?: string;
  onClose: () => void;
  onJumpToTable?: (tableName: string) => void;
}

/** 读取当前连接 / 库的本地 SQL 查询历史（按库过滤，最多 200 条）。 */
export function collectLineageHistorySql(connectionId: string, database: string): string[] {
  const db = database.trim();
  return loadSqlHistory(connectionId)
    .filter((entry) => !db || !entry.database || entry.database === db)
    .slice(0, 200)
    .map((entry) => entry.sql);
}

/**
 * 字段血缘懒加载壳：调用内核 `db_field_lineage`（Rust sqlparser AST），
 * 一次返回「确定外键 / 视图 AST / 历史推测 / 同名推测」四档证据图。
 */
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
  const [graph, setGraph] = useState<DbFieldLineageResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const disposedRef = useRef(false);

  const loadAll = useCallback(async () => {
    disposedRef.current = false;
    setLoading(true);
    setError(null);
    try {
      const historySql = collectLineageHistorySql(connection.id, effectiveDb);
      const result = await oxiBridge.dbFieldLineage({
        connectionId: connection.id,
        database: effectiveDb || null,
        historySql,
      });
      if (!disposedRef.current) setGraph(result);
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
          正在解析外键 / 视图 AST 与本地查询历史血缘...
        </div>
      </div>
    );
  }

  if (error || !graph) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-700 bg-panel px-6 py-5 text-xs text-slate-300">
          <span>读取字段血缘失败：{error ?? "内核未返回结果"}</span>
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
      graph={graph}
      focusTable={focusTable}
      onClose={onClose}
      onJumpToTable={onJumpToTable}
    />
  );
}
