import { ChevronLeft, ChevronRight, Copy } from "lucide-react";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/**
 * 表查看器底部状态与分页栏（当前 SQL、复制、翻页与每页行数）。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TablePaginationBarProps {
  setJumpPageInput: Dispatch<SetStateAction<Record<string, string>>>;
  updateTableTab: (
    conn: ConnectionSummary,
    tabId: string,
    updater: (tab: TableViewerTab) => TableViewerTab,
  ) => void;
  runTableQuery: (conn: ConnectionSummary, snapshot: TableViewerTab) => Promise<void>;
  handleCopyText: (text: string, label: string) => Promise<void>;
  conn: ConnectionSummary;
  tab: TableViewerTab;
  rowStart: number;
  rowEnd: number;
  hasMore: boolean;
  jumpVal: string;
}

export function TablePaginationBar({
  setJumpPageInput,
  updateTableTab,
  runTableQuery,
  handleCopyText,
  conn,
  tab,
  rowStart,
  rowEnd,
  hasMore,
  jumpVal,
}: TablePaginationBarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-elevated/30 px-4 py-1.5 text-2xs text-slate-500">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0">
          {tab.result
            ? `共 ${tab.result.rows.length} 行 · ${rowStart}-${rowEnd} · ${tab.result.elapsedMs} ms`
            : "准备就绪"}
        </span>
        <span className="truncate font-mono text-2xs text-slate-400" title={tab.lastSql}>
          {tab.lastSql}
        </span>
        <button
          type="button"
          title="复制当前 SQL"
          onClick={() => void handleCopyText(tab.lastSql, "当前 SQL")}
          className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-panel hover:text-slate-100"
        >
          <Copy className="h-3 w-3" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          aria-label="上一页"
          disabled={tab.page <= 1 || tab.loading}
          onClick={() => {
            const next = { ...tab, page: Math.max(1, tab.page - 1) };
            updateTableTab(conn, tab.id, () => next);
            void runTableQuery(conn, next);
          }}
          className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-6 rounded border border-slate-700 bg-panel px-2 py-0.5 text-center font-mono text-2xs font-semibold text-slate-100">
          {tab.page}
        </span>
        <button
          type="button"
          aria-label="下一页"
          disabled={!hasMore || tab.loading}
          onClick={() => {
            const next = { ...tab, page: tab.page + 1 };
            updateTableTab(conn, tab.id, () => next);
            void runTableQuery(conn, next);
          }}
          className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
        <select
          aria-label="每页条数"
          value={tab.pageSize}
          onChange={(e) => {
            const size = Number(e.target.value);
            const next = { ...tab, page: 1, pageSize: size };
            updateTableTab(conn, tab.id, () => next);
            void runTableQuery(conn, next);
          }}
          className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-2xs text-slate-200 outline-none focus:border-accent"
        >
          {[50, 100, 200, 500].map((size) => (
            <option key={size} value={size}>
              {size} / 页
            </option>
          ))}
        </select>
        <span className="ml-1">跳至</span>
        <input
          type="number"
          min={1}
          aria-label="跳转页码"
          value={jumpVal}
          onChange={(e) =>
            setJumpPageInput((prev) => ({ ...prev, [tab.id]: e.target.value }))
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const target = Math.max(1, Number(jumpVal) || 1);
              const next = { ...tab, page: target };
              updateTableTab(conn, tab.id, () => next);
              void runTableQuery(conn, next);
            }
          }}
          className="w-12 rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-center font-mono text-2xs text-slate-100 outline-none focus:border-accent"
        />
      </div>
    </div>
  );
}
