import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Copy, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { buildDropTriggerSql, supportsTriggerDrop } from "./triggerUi";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { DbTriggerMeta } from "../../types/dbTriggers";

export interface TableDesignerTriggersTabProps {
  mode: "create" | "alter";
  conn: ConnectionSummary;
  database: string;
  table: string;
  onCopyText: (text: string, label: string) => Promise<void>;
  onExecuteDdl: (
    conn: ConnectionSummary,
    database: string,
    statements: string[],
    targetTable: string,
  ) => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 表设计器「触发器」页签：展示指定表的触发器（名称 / 时机 / 事件 / 定义 DDL），
 * 支持复制定义与经统一风控确认后执行 DROP TRIGGER；切换表或刷新可重新加载。
 */
export function TableDesignerTriggersTab({
  mode,
  conn,
  database,
  table,
  onCopyText,
  onExecuteDdl,
}: TableDesignerTriggersTabProps) {
  const [triggers, setTriggers] = useState<DbTriggerMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const readOnly = isReadOnlyConnection(conn);
  const canLoad = mode === "alter" && Boolean(table.trim());

  const load = useCallback(async () => {
    if (!canLoad) {
      setTriggers([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await oxiBridge.dbListTriggers(conn.id, database || null, table.trim());
      setTriggers(Array.isArray(list) ? list : []);
    } catch (e) {
      setTriggers([]);
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [canLoad, conn.id, database, table]);

  useEffect(() => {
    void load();
  }, [load]);

  if (mode === "create") {
    return (
      <div className="rounded-xl border border-dashed border-slate-800 py-10 text-center text-xs text-slate-500">
        新建表模式暂无可管理的触发器；建表完成后在「编辑表结构」的触发器页签查看与管理。
      </div>
    );
  }

  const handleDrop = async (trigger: DbTriggerMeta) => {
    const sql = buildDropTriggerSql(conn.kind, database, table, trigger.name);
    if (!sql || readOnly) return;
    setBusyName(trigger.name);
    setError(null);
    try {
      await onExecuteDdl(conn, database, [sql], table);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-elevated/30 px-3 py-2 text-2xs text-slate-400">
        <span>
          表 <span className="font-mono text-slate-200">{table || "-"}</span> 上共{" "}
          <span className="font-semibold text-accent">{triggers.length}</span> 个触发器
          {conn.kind === "sqlite" && "（SQLite 触发器删除需谨慎，重建表会一并移除）"}
        </span>
        <button
          type="button"
          disabled={loading || !canLoad}
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          刷新
        </button>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-2xs text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && triggers.length === 0 ? (
        <div className="flex h-24 items-center justify-center gap-2 text-xs text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          正在读取触发器元数据...
        </div>
      ) : triggers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
          {canLoad ? "该表暂无触发器" : "请先填写表名"}
        </div>
      ) : (
        triggers.map((trigger) => {
          const dropSupported = supportsTriggerDrop(conn.kind);
          return (
            <div key={trigger.name} className="rounded-xl border border-slate-800 bg-panel/70 p-3 text-xs">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-slate-100">{trigger.name}</span>
                {trigger.timing && (
                  <span className="rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 font-mono text-2xs text-sky-300">
                    {trigger.timing}
                  </span>
                )}
                {trigger.event && (
                  <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-2xs text-amber-300">
                    {trigger.event}
                  </span>
                )}
                <span className="font-mono text-2xs text-slate-500">{trigger.table}</span>
                <div className="ml-auto flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void onCopyText(trigger.definition, "触发器定义")}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-surface px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                  >
                    <Copy className="h-3 w-3" />
                    复制定义
                  </button>
                  {dropSupported && (
                    <button
                      type="button"
                      disabled={busyName !== null || readOnly}
                      title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                      onClick={() => void handleDrop(trigger)}
                      className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-2xs text-red-300 hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {busyName === trigger.name ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      删除触发器
                    </button>
                  )}
                </div>
              </div>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800 bg-code/85 p-2 font-mono text-2xs leading-relaxed text-slate-300">
                {trigger.definition || "（无定义文本）"}
              </pre>
            </div>
          );
        })
      )}
      {triggers.length > 0 && (
        <p className="text-2xs text-slate-500">
          删除触发器会经服务端风控确认（L2 需输入连接名口令）；确认完成后如列表未更新请点击「刷新」。
        </p>
      )}
    </div>
  );
}
