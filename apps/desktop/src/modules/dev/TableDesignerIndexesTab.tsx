import { RotateCcw, Trash2 } from "lucide-react";
import type { DesignerIndexDraft, DdlDialect } from "./ddlBuilder";

export interface TableDesignerIndexesTabProps {
  dialect: DdlDialect | null;
  indexes: DesignerIndexDraft[];
  activeColNames: string[];
  onUpdate: (id: string, patch: Partial<DesignerIndexDraft>) => void;
  onRemoveOrToggle: (idx: DesignerIndexDraft) => void;
}

/** 表设计器「索引」页签：索引名称/唯一/列 + INCLUDE 包含列与 WHERE 过滤条件（方言门控）。 */
export function TableDesignerIndexesTab({
  dialect,
  indexes,
  activeColNames,
  onUpdate,
  onRemoveOrToggle,
}: TableDesignerIndexesTabProps) {
  const supportsInclude = dialect === "postgres" || dialect === "sqlserver";
  const supportsFilter =
    dialect === "postgres" || dialect === "sqlite" || dialect === "sqlserver";
  if (indexes.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
        暂无普通或唯一索引，点击右上角「添加索引」即可创建。
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {indexes.map((idxItem, i) => (
        <div
          key={idxItem.id}
          className={`space-y-2 rounded-xl border border-slate-800 bg-panel/70 p-2.5 text-xs ${
            idxItem.deleted ? "opacity-55 line-through" : ""
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label={`索引 ${i + 1} 名称`}
              disabled={idxItem.deleted}
              value={idxItem.name}
              onChange={(e) => onUpdate(idxItem.id, { name: e.target.value })}
              placeholder="idx_name"
              className="w-44 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
            <label className="inline-flex cursor-pointer items-center gap-1 text-2xs text-slate-300">
              <input
                type="checkbox"
                disabled={idxItem.deleted}
                checked={idxItem.isUnique}
                onChange={(e) => onUpdate(idxItem.id, { isUnique: e.target.checked })}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span>UNIQUE</span>
            </label>
            <div className="flex flex-1 flex-wrap items-center gap-1">
              {activeColNames.map((colName) => {
                const checked = idxItem.columns.includes(colName);
                return (
                  <button
                    key={colName}
                    type="button"
                    disabled={idxItem.deleted}
                    onClick={() => {
                      const nextCols = checked
                        ? idxItem.columns.filter((c) => c !== colName)
                        : [...idxItem.columns, colName];
                      onUpdate(idxItem.id, { columns: nextCols });
                    }}
                    className={`rounded-md border px-2 py-0.5 font-mono text-2xs transition ${
                      checked
                        ? "border-accent bg-accent-soft font-semibold text-accent"
                        : "border-slate-700 bg-surface text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {colName}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              title={idxItem.deleted ? "撤销删除" : "删除索引"}
              onClick={() => onRemoveOrToggle(idxItem)}
              className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
            >
              {idxItem.deleted ? (
                <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
          {(supportsInclude || supportsFilter) && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/70 pt-2">
              {supportsInclude && (
                <label className="flex min-w-48 flex-1 items-center gap-1.5 text-2xs text-slate-400">
                  <span className="shrink-0">INCLUDE 包含列</span>
                  <input
                    type="text"
                    aria-label={`索引 ${i + 1} INCLUDE 包含列`}
                    disabled={idxItem.deleted}
                    value={(idxItem.includeColumns ?? []).join(", ")}
                    onChange={(e) =>
                      onUpdate(idxItem.id, {
                        includeColumns: e.target.value
                          .split(",")
                          .map((c) => c.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder="逗号分隔，如 created_at, updated_at"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
                  />
                </label>
              )}
              {supportsFilter && (
                <label className="flex min-w-56 flex-[2] items-center gap-1.5 text-2xs text-slate-400">
                  <span className="shrink-0">WHERE 过滤</span>
                  <input
                    type="text"
                    aria-label={`索引 ${i + 1} WHERE 过滤条件`}
                    disabled={idxItem.deleted}
                    value={idxItem.filter ?? ""}
                    onChange={(e) => onUpdate(idxItem.id, { filter: e.target.value })}
                    placeholder="部分索引谓词，如 status = 'pending'"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
                  />
                </label>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
