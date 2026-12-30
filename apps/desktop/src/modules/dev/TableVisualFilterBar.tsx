import { Filter, Plus, Play, Trash2, X } from "lucide-react";
import {
  VISUAL_FILTER_OPERATORS,
  buildVisualWhereClause,
  operatorNeedsValue,
} from "./gridFormatters";
import type {
  VisualFilterCombinator,
  VisualFilterOperator,
  VisualFilterRule,
} from "./gridFormatters";
import type { ConnectionKind, DbColumnMeta } from "../../types/oxihelm";

/**
 * 表查看器顶部可折叠可视化条件筛选构建器。
 *
 * 将「列名 + 运算符 + 值」多规则组合实时编译为方言安全的 WHERE 子句，一键下发服务端查询。
 */
export interface TableVisualFilterBarProps {
  kind: ConnectionKind;
  columns: string[];
  colMetaMap: Map<string, DbColumnMeta>;
  rules: VisualFilterRule[];
  combinator: VisualFilterCombinator;
  loading: boolean;
  onChangeRules: (next: VisualFilterRule[]) => void;
  onChangeCombinator: (next: VisualFilterCombinator) => void;
  onApplyWhere: (whereClause: string) => void;
  onClose: () => void;
}

export function TableVisualFilterBar({
  kind,
  columns,
  colMetaMap,
  rules,
  combinator,
  loading,
  onChangeRules,
  onChangeCombinator,
  onApplyWhere,
  onClose,
}: TableVisualFilterBarProps) {
  const previewWhere = buildVisualWhereClause(kind, rules, combinator, colMetaMap);
  const firstColumn = columns[0] ?? "";

  const handleAddRule = () => {
    const nextRule: VisualFilterRule = {
      id: `vf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      column: firstColumn,
      operator: "eq",
      value: "",
      enabled: true,
    };
    onChangeRules([...rules, nextRule]);
  };

  const handleUpdateRule = (id: string, patch: Partial<VisualFilterRule>) => {
    onChangeRules(rules.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const handleRemoveRule = (id: string) => {
    onChangeRules(rules.filter((r) => r.id !== id));
  };

  return (
    <div
      aria-label="可视化条件筛选构建器"
      className="flex shrink-0 flex-col gap-2 border-b border-slate-800 bg-surface/70 px-4 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Filter className="h-3.5 w-3.5 text-accent" />
          <span className="font-semibold text-slate-200">可视化条件筛选</span>
          <div className="inline-flex overflow-hidden rounded-md border border-slate-700 bg-panel text-2xs">
            {(["AND", "OR"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => onChangeCombinator(mode)}
                className={`px-2 py-0.5 font-mono font-semibold transition ${
                  combinator === mode
                    ? "bg-accent text-accent-fg"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                }`}
              >
                {mode === "AND" ? "AND（全部满足）" : "OR（满足任一）"}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={columns.length === 0}
            onClick={handleAddRule}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            <span>添加条件</span>
          </button>
          {rules.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onChangeRules([]);
                onApplyWhere("");
              }}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              清空
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => onApplyWhere(previewWhere)}
            className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            <Play className="h-3 w-3 fill-current" />
            <span>应用到查询</span>
          </button>
          <button
            type="button"
            title="收起条件构建器"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {rules.length === 0 ? (
        <div className="flex items-center justify-between rounded-lg border border-dashed border-slate-800 bg-panel/60 px-3 py-2 text-2xs text-slate-400">
          <span>尚未添加筛选规则，点击「添加条件」即可可视化组合服务端 WHERE 查询。</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rules.map((rule, idx) => {
            const opSpec = VISUAL_FILTER_OPERATORS.find((o) => o.id === rule.operator);
            const needsVal = operatorNeedsValue(rule.operator);
            return (
              <div key={rule.id} className="flex flex-wrap items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  aria-label={`启用条件 ${idx + 1}`}
                  onChange={(e) => handleUpdateRule(rule.id, { enabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-accent"
                />
                <span className="w-8 shrink-0 font-mono text-2xs text-slate-500">
                  {idx === 0 ? "WHERE" : combinator}
                </span>
                <select
                  aria-label={`条件 ${idx + 1} 字段`}
                  value={rule.column}
                  onChange={(e) => handleUpdateRule(rule.id, { column: e.target.value })}
                  className="min-w-[130px] rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                >
                  {columns.map((col) => (
                    <option key={col} value={col}>
                      {col}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`条件 ${idx + 1} 运算符`}
                  value={rule.operator}
                  onChange={(e) =>
                    handleUpdateRule(rule.id, {
                      operator: e.target.value as VisualFilterOperator,
                    })
                  }
                  className="min-w-[120px] rounded-md border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-100 outline-none focus:border-accent"
                >
                  {VISUAL_FILTER_OPERATORS.map((op) => (
                    <option key={op.id} value={op.id}>
                      {op.label}
                    </option>
                  ))}
                </select>
                {needsVal && (
                  <input
                    type="text"
                    aria-label={`条件 ${idx + 1} 值`}
                    value={rule.value}
                    onChange={(e) => handleUpdateRule(rule.id, { value: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onApplyWhere(previewWhere);
                      }
                    }}
                    placeholder={opSpec?.placeholder ?? "输入筛选值"}
                    className="min-w-[160px] flex-1 rounded-md border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                )}
                <button
                  type="button"
                  title="移除此条件"
                  onClick={() => handleRemoveRule(rule.id)}
                  className="rounded-md p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {previewWhere && (
        <div className="flex items-center gap-2 rounded-md border border-slate-800/80 bg-code px-2.5 py-1 font-mono text-2xs text-slate-300">
          <span className="shrink-0 font-semibold text-accent">WHERE</span>
          <span className="truncate" title={previewWhere}>
            {previewWhere}
          </span>
        </div>
      )}
    </div>
  );
}
