import { ArrowLeftRight, GitCompare, Loader2, ShieldAlert } from "lucide-react";
import type { ConnectionSummary } from "../../types/oxihelm";

export interface SchemaDiffConnectionBarProps {
  sqlConns: ConnectionSummary[];
  sourceConnId: string;
  sourceDb: string;
  targetConnId: string;
  targetDb: string;
  targetConn: ConnectionSummary;
  dbsByConn: Record<string, string[]>;
  loadingDbsFor: Record<string, boolean>;
  comparing: boolean;
  onSourceConnChange: (connId: string) => void;
  onSourceDbChange: (db: string) => void;
  onTargetConnChange: (connId: string) => void;
  onTargetDbChange: (db: string) => void;
  onSwap: () => void;
  onCompare: () => void;
}

const SELECT_CLASS =
  "flex-1 rounded-lg border border-slate-700 bg-panel px-2 py-1.5 font-mono text-2xs text-slate-200 outline-none focus:border-accent";
const DB_SELECT_CLASS =
  "w-36 rounded-lg border border-slate-700 bg-panel px-2 py-1.5 font-mono text-2xs text-slate-200 outline-none focus:border-accent";

/** Schema Diff 源库 / 目标库选择条（从 SchemaDiffModal 拆分，保持弹窗文件精简）。 */
export function SchemaDiffConnectionBar({
  sqlConns,
  sourceConnId,
  sourceDb,
  targetConnId,
  targetDb,
  targetConn,
  dbsByConn,
  loadingDbsFor,
  comparing,
  onSourceConnChange,
  onSourceDbChange,
  onTargetConnChange,
  onTargetDbChange,
  onSwap,
  onCompare,
}: SchemaDiffConnectionBarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-end gap-2.5 border-b border-slate-800 bg-surface/55 px-4 py-3 text-2xs">
      <div className="min-w-[200px] flex-1 space-y-1">
        <div className="font-semibold text-emerald-400">源库（基准期望结构）</div>
        <div className="flex gap-1.5">
          <select
            aria-label="源数据库连接"
            value={sourceConnId}
            onChange={(e) => onSourceConnChange(e.target.value)}
            className={SELECT_CLASS}
          >
            {sqlConns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.kind})
              </option>
            ))}
          </select>
          <select
            aria-label="源数据库名"
            value={sourceDb}
            disabled={loadingDbsFor[sourceConnId]}
            onChange={(e) => onSourceDbChange(e.target.value)}
            className={DB_SELECT_CLASS}
          >
            {(dbsByConn[sourceConnId] ?? (sourceDb ? [sourceDb] : [])).map((db) => (
              <option key={db} value={db}>
                {db}
              </option>
            ))}
          </select>
        </div>
      </div>

      <button
        type="button"
        title="互换源库与目标库"
        onClick={onSwap}
        className="mb-0.5 rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-300 hover:bg-elevated hover:text-accent"
      >
        <ArrowLeftRight className="h-4 w-4" />
      </button>

      <div className="min-w-[200px] flex-1 space-y-1">
        <div className="flex items-center gap-1.5 font-semibold text-amber-400">
          <span>目标库（待生成迁移脚本）</span>
          {targetConn.env === "prod" && (
            <span className="inline-flex items-center gap-0.5 rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] text-red-300">
              <ShieldAlert className="h-3 w-3" />
              PROD
            </span>
          )}
        </div>
        <div className="flex gap-1.5">
          <select
            aria-label="目标数据库连接"
            value={targetConnId}
            onChange={(e) => onTargetConnChange(e.target.value)}
            className={SELECT_CLASS}
          >
            {sqlConns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.kind})
              </option>
            ))}
          </select>
          <select
            aria-label="目标数据库名"
            value={targetDb}
            disabled={loadingDbsFor[targetConnId]}
            onChange={(e) => onTargetDbChange(e.target.value)}
            className={DB_SELECT_CLASS}
          >
            {(dbsByConn[targetConnId] ?? (targetDb ? [targetDb] : [])).map((db) => (
              <option key={db} value={db}>
                {db}
              </option>
            ))}
          </select>
        </div>
      </div>

      <button
        type="button"
        disabled={comparing || loadingDbsFor[sourceConnId] || loadingDbsFor[targetConnId]}
        onClick={onCompare}
        className="mb-0.5 inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
      >
        {comparing || loadingDbsFor[sourceConnId] || loadingDbsFor[targetConnId] ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <GitCompare className="h-3.5 w-3.5" />
        )}
        <span>
          {comparing
            ? "对比中..."
            : loadingDbsFor[sourceConnId] || loadingDbsFor[targetConnId]
              ? "加载库中..."
              : "开始对比"}
        </span>
      </button>
    </div>
  );
}
