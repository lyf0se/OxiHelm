import { X } from "lucide-react";
import type { TableViewerTab } from "./helpers";
import type { ColumnFilterState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/**
 * 表查看器当前页列值筛选状态条与弹出筛选器。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TableColumnFilterProps {
  setColFiltersByTab: Dispatch<SetStateAction<Record<string, Record<string, string[]>>>>;
  activeColFilter: ColumnFilterState | null;
  setActiveColFilter: Dispatch<SetStateAction<ColumnFilterState | null>>;
  tab: TableViewerTab;
  tabColFilters: Record<string, string[]>;
  activeColFilterEntries: [string, string[]][];
  cellToFilterToken: (val: unknown) => string;
  indexedRows: { row: unknown[]; rIdx: number }[];
}

export function TableColumnFilter({
  setColFiltersByTab,
  activeColFilter,
  setActiveColFilter,
  tab,
  tabColFilters,
  activeColFilterEntries,
  cellToFilterToken,
  indexedRows,
}: TableColumnFilterProps) {
  return (
    <div className="shrink-0 space-y-2 border-b border-slate-800 bg-elevated/30 px-4 py-2 text-xs">
      {activeColFilterEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-2xs text-slate-500">
            当前页列筛选（命中 {indexedRows.length} / {tab.result?.rows.length ?? 0} 行）：
          </span>
          {activeColFilterEntries.map(([colName, vals]) => (
            <span
              key={colName}
              className="inline-flex items-center gap-1 rounded-full border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-2xs text-accent"
            >
              <span>
                {colName}: {vals.length} 项
              </span>
              <button
                type="button"
                aria-label={`清除 ${colName} 列筛选`}
                onClick={() =>
                  setColFiltersByTab((prev) => {
                    const cur = { ...(prev[tab.id] ?? {}) };
                    delete cur[colName];
                    return { ...prev, [tab.id]: cur };
                  })
                }
                className="rounded-full p-0.5 hover:bg-panel/60"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
          <button
            type="button"
            onClick={() => {
              setColFiltersByTab((prev) => {
                const next = { ...prev };
                delete next[tab.id];
                return next;
              });
              setActiveColFilter(null);
            }}
            className="ml-1 text-2xs text-slate-400 underline-offset-2 hover:text-slate-100 hover:underline"
          >
            清除全部
          </button>
        </div>
      )}

      {activeColFilter && activeColFilter.tabId === tab.id && (() => {
        const counts = new Map<string, number>();
        for (const r of tab.result?.rows ?? []) {
          const tok = cellToFilterToken(r[activeColFilter.colIndex]);
          counts.set(tok, (counts.get(tok) ?? 0) + 1);
        }
        const searchLower = activeColFilter.search.trim().toLowerCase();
        const distinct = Array.from(counts.entries())
          .sort((a, b) => b[1] - a[1])
          .filter(([tok]) => {
            if (!searchLower) return true;
            const label = tok === "__NULL__" ? "null" : tok.toLowerCase();
            return label.includes(searchLower);
          })
          .slice(0, 60);
        const selectedSet = new Set(tabColFilters[activeColFilter.colName] ?? []);
        const toggleVal = (tok: string) => {
          setColFiltersByTab((prev) => {
            const curTab = { ...(prev[tab.id] ?? {}) };
            const curVals = curTab[activeColFilter.colName] ?? [];
            const nextVals = curVals.includes(tok)
              ? curVals.filter((v) => v !== tok)
              : [...curVals, tok];
            if (nextVals.length === 0) {
              delete curTab[activeColFilter.colName];
            } else {
              curTab[activeColFilter.colName] = nextVals;
            }
            return { ...prev, [tab.id]: curTab };
          });
        };
        return (
          <div className="rounded-xl border border-slate-700 bg-surface p-2.5 shadow-md">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-mono text-2xs font-semibold text-slate-200">
                筛选列：{activeColFilter.colName}
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={activeColFilter.search}
                  onChange={(e) =>
                    setActiveColFilter((prev) =>
                      prev ? { ...prev, search: e.target.value } : prev,
                    )
                  }
                  placeholder="搜索候选值..."
                  className="w-40 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-100 outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => setActiveColFilter(null)}
                  className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
              {distinct.map(([tok, cnt]) => {
                const checked = selectedSet.has(tok);
                return (
                  <button
                    key={tok}
                    type="button"
                    onClick={() => toggleVal(tok)}
                    className={`inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border px-2 py-0.5 font-mono text-2xs transition ${
                      checked
                        ? "border-accent bg-accent-soft font-semibold text-accent"
                        : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated"
                    }`}
                  >
                    <span className="truncate">
                      {tok === "__NULL__" ? "NULL" : tok || '""'}
                    </span>
                    <span className="shrink-0 text-2xs opacity-65">({cnt})</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
