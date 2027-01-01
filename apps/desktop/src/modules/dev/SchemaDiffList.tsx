import { CheckCircle2 } from "lucide-react";
import type { SchemaDiffItem, TableDiffGroup } from "./schemaDiffEngine";

export interface SchemaDiffListProps {
  visibleGroups: TableDiffGroup[];
  totalChanges: number;
  selectedIds: Set<string>;
  onToggleItem: (id: string) => void;
}

function renderBadge(item: SchemaDiffItem) {
  if (item.kind.endsWith("_added")) {
    return (
      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
        新增
      </span>
    );
  }
  if (item.kind.endsWith("_removed")) {
    return (
      <span className="rounded bg-red-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-red-300">
        删除
      </span>
    );
  }
  return (
    <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
      变更
    </span>
  );
}

/** Schema Diff 差异清单列表（从 SchemaDiffModal 拆分，保持弹窗文件精简）。 */
export function SchemaDiffList({
  visibleGroups,
  totalChanges,
  selectedIds,
  onToggleItem,
}: SchemaDiffListProps) {
  if (totalChanges === 0) {
    return (
      <div className="flex-1 space-y-2.5 overflow-auto p-4">
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.06] p-8 text-xs text-emerald-300">
          <CheckCircle2 className="h-7 w-7" />
          <span className="font-semibold">源库与目标库的表/视图/对象结构完全一致</span>
        </div>
      </div>
    );
  }
  if (visibleGroups.length === 0) {
    return (
      <div className="flex-1 space-y-2.5 overflow-auto p-4">
        <div className="rounded-xl border border-slate-800 p-6 text-center text-xs text-slate-500">
          当前筛选条件下暂无表
        </div>
      </div>
    );
  }
  return (
    <div className="flex-1 space-y-2.5 overflow-auto p-4">
      {visibleGroups.map((g) => (
        <div key={g.table} className="overflow-hidden rounded-xl border border-slate-800 bg-elevated/30">
          <div className="flex items-center justify-between border-b border-slate-800/80 bg-elevated/55 px-3.5 py-2 text-xs">
            <span className="font-mono font-semibold text-slate-100">{g.objectLabel ?? g.table}</span>
            <span className="font-mono text-2xs text-slate-400">
              {g.status === "identical" ? "结构一致" : `${g.items.length} 项变更`}
            </span>
          </div>
          {g.items.length > 0 && (
            <div className="divide-y divide-slate-800/70">
              {g.items.map((item) => (
                <label
                  key={item.id}
                  className={`flex cursor-pointer items-start gap-2.5 px-3.5 py-2 text-2xs transition hover:bg-elevated/60 ${
                    item.isDestructive ? "bg-red-500/[0.04]" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={selectedIds.has(item.id)}
                    onChange={() => onToggleItem(item.id)}
                    className="mt-0.5 accent-accent"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {renderBadge(item)}
                      <span className="font-medium text-slate-100">{item.summary}</span>
                      {item.isDestructive && (
                        <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-red-300">
                          高危变更
                        </span>
                      )}
                    </div>
                    {(item.targetDetail || item.sourceDetail) && (
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                        <span>目标: {item.targetDetail ?? "-"}</span>
                        <span className="text-slate-600">→</span>
                        <span className="text-emerald-300">源基准: {item.sourceDetail ?? "-"}</span>
                      </div>
                    )}
                    {item.warning && <div className="text-amber-300">⚠ {item.warning}</div>}
                  </div>
                </label>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
