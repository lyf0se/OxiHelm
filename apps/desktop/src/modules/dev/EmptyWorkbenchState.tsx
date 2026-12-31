import { Database, FileSpreadsheet, Plus } from "lucide-react";
import { ConnectionBrandIcon } from "../../components/SoftwareBrandIcon";
import { Button, EmptyState } from "../../components/ui";
import type { ConnectionKind, ConnectionSummary } from "../../types/oxihelm";

/**
 * 未选中开发连接时的空状态舞台：首连接快捷打开、新建连接与本地文件即拖即查入口。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface EmptyWorkbenchStateProps {
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  firstDbConn: ConnectionSummary | null;
  openConnection: (conn: ConnectionSummary) => Promise<void>;
  onPickLocalFile?: () => Promise<void>;
}

export function EmptyWorkbenchState({
  onOpenNewConnection,
  firstDbConn,
  openConnection,
  onPickLocalFile,
}: EmptyWorkbenchStateProps) {
  return (
    <div className="oxi-velvet-stage flex flex-1 flex-col items-center justify-center overflow-y-auto p-8">
      <EmptyState
        icon={<Database className="h-6 w-6 text-accent" />}
        title="数据库工作台"
        description={
          firstDbConn
            ? "双击左侧连接打开数据库，浏览库表结构、行内编辑与执行 SQL 查询"
            : "支持 MySQL、PostgreSQL、SQLite、Redis 与 MongoDB，写操作均经本地风控复核"
        }
        action={
          !firstDbConn ? (
            <Button
              variant="primary"
              size="md"
              icon={<Plus className="h-4 w-4" />}
              onClick={() => onOpenNewConnection("mysql")}
            >
              新建连接
            </Button>
          ) : undefined
        }
      >
        {firstDbConn ? (
          <div className="oxi-shadow-sm mx-auto flex w-full max-w-sm items-center justify-between gap-3 rounded-xl border border-slate-800 bg-surface p-3.5 text-left">
            <div className="flex min-w-0 items-center gap-3">
              <ConnectionBrandIcon
                kind={firstDbConn.kind}
                size="md"
                accentColor={firstDbConn.color}
              />
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-slate-100">
                  {firstDbConn.name}
                </div>
                <div className="truncate font-mono text-xs text-slate-500">
                  {firstDbConn.host}
                  {firstDbConn.port > 0 ? `:${firstDbConn.port}` : ""}
                </div>
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={() => void openConnection(firstDbConn)}>
              打开 →
            </Button>
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {(
              [
                { kind: "mysql", title: "连接 MySQL" },
                { kind: "postgres", title: "连接 PostgreSQL" },
                { kind: "sqlite", title: "连接 SQLite" },
                { kind: "redis", title: "连接 Redis" },
              ] as const
            ).map((item) => (
              <button
                key={item.kind}
                type="button"
                onClick={() => onOpenNewConnection(item.kind)}
                className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-slate-800/90 bg-panel/85 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors duration-150 hover:border-accent-border hover:bg-accent-soft/45 hover:text-slate-100"
              >
                <ConnectionBrandIcon kind={item.kind} size="sm" />
                <span>{item.title}</span>
              </button>
            ))}
          </div>
        )}
        {onPickLocalFile && (
          <div className="mt-4 flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => void onPickLocalFile()}
              className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-dashed border-slate-700 bg-panel/75 px-4 py-2 text-xs font-medium text-slate-300 transition hover:border-accent/60 hover:bg-accent-soft/30 hover:text-accent"
            >
              <FileSpreadsheet className="h-4 w-4 text-emerald-400" />
              <span>拖入或选择本地 CSV / JSON / Parquet / SQLite 文件即查</span>
            </button>
          </div>
        )}
      </EmptyState>
    </div>
  );
}
