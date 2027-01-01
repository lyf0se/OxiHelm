import { useState } from "react";
import { Filter, Search, X } from "lucide-react";
import type { SchemaTreePrefs } from "./schemaTreePrefs";

/** 对象树顶部工具条：树内搜索、隐藏系统库开关与表名过滤规则。 */
export interface SchemaTreeToolbarProps {
  query: string;
  onQueryChange: (query: string) => void;
  prefs: SchemaTreePrefs;
  onUpdatePrefs: (patch: Partial<SchemaTreePrefs>) => void;
}

export function SchemaTreeToolbar({
  query,
  onQueryChange,
  prefs,
  onUpdatePrefs,
}: SchemaTreeToolbarProps) {
  const [filterOpen, setFilterOpen] = useState(false);
  const activeRuleCount =
    (prefs.includePatterns.trim() ? 1 : 0) + (prefs.excludePatterns.trim() ? 1 : 0);

  return (
    <div className="mb-1 space-y-1 px-1">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
        <input
          type="text"
          aria-label="搜索对象树"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="搜索库 / 表 / 视图 / 对象..."
          className="w-full rounded-md border border-slate-700 bg-panel py-1 pl-7 pr-6 text-2xs text-slate-100 outline-none placeholder:text-slate-500 focus:border-accent"
        />
        {query && (
          <button
            type="button"
            aria-label="清空对象树搜索"
            onClick={() => onQueryChange("")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-elevated hover:text-slate-200"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      <div className="flex items-center justify-between gap-1 text-2xs text-slate-400">
        <label className="inline-flex cursor-pointer select-none items-center gap-1">
          <input
            type="checkbox"
            aria-label="隐藏系统库"
            checked={prefs.hideSystemDbs}
            onChange={(e) => onUpdatePrefs({ hideSystemDbs: e.target.checked })}
            className="h-3 w-3 accent-[var(--color-accent)]"
          />
          <span>隐藏系统库</span>
        </label>
        <button
          type="button"
          aria-label="表名过滤规则"
          aria-expanded={filterOpen}
          onClick={() => setFilterOpen((open) => !open)}
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition ${
            filterOpen || activeRuleCount > 0
              ? "bg-accent-soft text-accent"
              : "text-slate-400 hover:bg-elevated hover:text-slate-200"
          }`}
        >
          <Filter className="h-3 w-3" />
          <span>过滤规则{activeRuleCount > 0 ? ` (${activeRuleCount})` : ""}</span>
        </button>
      </div>
      {filterOpen && (
        <div className="space-y-1 rounded-md border border-slate-800 bg-panel/70 p-1.5">
          <input
            type="text"
            aria-label="包含表名规则"
            value={prefs.includePatterns}
            onChange={(e) => onUpdatePrefs({ includePatterns: e.target.value })}
            placeholder="仅显示：user_*, order_*"
            className="w-full rounded border border-slate-700 bg-panel px-1.5 py-0.5 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
          />
          <input
            type="text"
            aria-label="排除表名规则"
            value={prefs.excludePatterns}
            onChange={(e) => onUpdatePrefs({ excludePatterns: e.target.value })}
            placeholder="隐藏：*_bak, tmp_*"
            className="w-full rounded border border-slate-700 bg-panel px-1.5 py-0.5 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
          />
          <div className="text-2xs text-slate-500">支持 * 与 ? 通配，逗号或换行分隔；排除优先。</div>
        </div>
      )}
    </div>
  );
}
