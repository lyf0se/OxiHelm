import { History, Search, Trash2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { clearSqlHistory, deleteSqlHistoryItem } from "../../lib/sqlHistory";
import type { SqlHistoryEntry } from "../../lib/sqlHistory";
import type { DevTab } from "./helpers";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/**
 * SQL 查询历史弹窗：关键字搜索、回填编辑器、新建标签与逐条删除。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface SqlHistoryModalProps {
  setSqlHistoryOpen: Dispatch<SetStateAction<boolean>>;
  sqlHistoryQuery: string;
  setSqlHistoryQuery: Dispatch<SetStateAction<string>>;
  sqlHistoryList: SqlHistoryEntry[];
  setSqlHistoryList: Dispatch<SetStateAction<SqlHistoryEntry[]>>;
  connection: ConnectionSummary;
  activeTab: DevTab | null;
  updateActiveSql: (nextSql: string) => void;
  handleNewQueryTab: (prefillSql?: string) => void;
}

export function SqlHistoryModal({
  setSqlHistoryOpen,
  sqlHistoryQuery,
  setSqlHistoryQuery,
  sqlHistoryList,
  setSqlHistoryList,
  connection,
  activeTab,
  updateActiveSql,
  handleNewQueryTab,
}: SqlHistoryModalProps) {
  return (
    <ModalBackdrop
      onClose={() => setSqlHistoryOpen(false)}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="SQL 查询历史"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82vh] w-full max-w-[700px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-bold text-slate-100">
              SQL 查询历史 · {connection.name}
            </h3>
            <span className="rounded-full bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {sqlHistoryList.length} 条
            </span>
          </div>
          <div className="flex items-center gap-2">
            {sqlHistoryList.length > 0 && (
              <button
                type="button"
                onClick={() => setSqlHistoryList(clearSqlHistory(connection.id))}
                className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-2xs font-medium text-red-400 hover:bg-red-500/20"
              >
                清空历史
              </button>
            )}
            <button
              type="button"
              aria-label="关闭查询历史"
              onClick={() => setSqlHistoryOpen(false)}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="border-b border-slate-800 bg-elevated/25 px-5 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={sqlHistoryQuery}
              onChange={(e) => setSqlHistoryQuery(e.target.value)}
              placeholder="按 SQL 关键字或库名搜索历史记录..."
              className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-8 pr-3 text-xs text-slate-100 outline-none focus:border-accent"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-5 py-3">
          {(() => {
            const q = sqlHistoryQuery.trim().toLowerCase();
            const filtered = q
              ? sqlHistoryList.filter(
                  (item) =>
                    item.sql.toLowerCase().includes(q) ||
                    item.database.toLowerCase().includes(q),
                )
              : sqlHistoryList;
            if (filtered.length === 0) {
              return (
                <div className="py-12 text-center text-xs text-slate-500">
                  {q ? "没有匹配的 SQL 历史记录" : "当前连接暂无执行历史"}
                </div>
              );
            }
            return filtered.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-slate-800 bg-panel p-3 text-xs"
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-2xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded px-1.5 py-0.5 text-2xs font-semibold ${
                        item.ok
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-red-500/15 text-red-400"
                      }`}
                    >
                      {item.ok ? "成功" : "失败"}
                    </span>
                    {item.database && (
                      <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-400">
                        {item.database}
                      </span>
                    )}
                    <span className="font-mono text-slate-500">{item.elapsedMs} ms</span>
                    {item.ok && (
                      <span className="text-slate-500">
                        {item.rowCount > 0
                          ? `${item.rowCount} 行`
                          : `影响 ${item.affectedRows} 行`}
                      </span>
                    )}
                    <span className="text-slate-500">
                      {new Date(item.executedAt).toLocaleString()}
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        if (activeTab?.kind === "query") {
                          updateActiveSql(item.sql);
                        } else {
                          handleNewQueryTab(item.sql);
                        }
                        setSqlHistoryOpen(false);
                      }}
                      className="rounded-md border border-accent-border bg-accent-soft px-2 py-0.5 text-2xs font-medium text-accent hover:brightness-95"
                    >
                      填入编辑器
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleNewQueryTab(item.sql);
                        setSqlHistoryOpen(false);
                      }}
                      className="rounded-md border border-slate-700 bg-surface px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                    >
                      新标签
                    </button>
                    <button
                      type="button"
                      aria-label="删除历史项"
                      onClick={() =>
                        setSqlHistoryList(deleteSqlHistoryItem(connection.id, item.id))
                      }
                      className="rounded p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-elevated/40 p-2 font-mono text-2xs text-slate-200">
                  {item.sql}
                </pre>
                {item.errorMsg && (
                  <div className="mt-1 text-2xs text-red-400">{item.errorMsg}</div>
                )}
              </div>
            ));
          })()}
        </div>
      </div>
    </ModalBackdrop>
  );
}
