import { RotateCcw, Trash2 } from "lucide-react";
import type { DesignerColumnDraft } from "./ddlBuilder";

export interface TableDesignerColumnsTabProps {
  columns: DesignerColumnDraft[];
  mode: "create" | "alter";
  onUpdate: (id: string, patch: Partial<DesignerColumnDraft>) => void;
  onRemoveOrToggle: (col: DesignerColumnDraft) => void;
}

/** 表设计器「字段」页签：列定义编辑表格（自 TableDesignerModal 拆出守住 600 行门禁）。 */
export function TableDesignerColumnsTab({
  columns,
  mode,
  onUpdate,
  onRemoveOrToggle,
}: TableDesignerColumnsTabProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-slate-800">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="bg-elevated/80 text-2xs text-slate-300">
          <tr>
            <th className="border-b border-r border-slate-800 px-2.5 py-2">字段名</th>
            <th className="border-b border-r border-slate-800 px-2.5 py-2">数据类型</th>
            <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">主键</th>
            <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">可空</th>
            <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">自增</th>
            <th className="border-b border-r border-slate-800 px-2.5 py-2">默认值</th>
            <th className="border-b border-r border-slate-800 px-2.5 py-2">注释</th>
            <th className="w-12 border-b border-slate-800 px-2 py-2 text-center">操作</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((col, idx) => (
            <tr
              key={col.id}
              className={`border-b border-slate-800/70 ${
                col.deleted
                  ? "bg-red-500/10 opacity-60 line-through"
                  : !col.originalName && mode === "alter"
                    ? "bg-emerald-500/5"
                    : ""
              }`}
            >
              <td className="border-r border-slate-800/70 p-1.5">
                <input
                  type="text"
                  aria-label={`字段 ${idx + 1} 名称`}
                  disabled={col.deleted}
                  value={col.name}
                  onChange={(e) => onUpdate(col.id, { name: e.target.value })}
                  placeholder="column_name"
                  className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5">
                <input
                  type="text"
                  list="oxihelm-sql-types"
                  aria-label={`字段 ${idx + 1} 类型`}
                  disabled={col.deleted}
                  value={col.dataType}
                  onChange={(e) => onUpdate(col.id, { dataType: e.target.value })}
                  placeholder="VARCHAR(255)"
                  className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-accent outline-none focus:border-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5 text-center">
                <input
                  type="checkbox"
                  aria-label={`字段 ${idx + 1} 主键`}
                  disabled={col.deleted || mode === "alter"}
                  checked={col.isPrimaryKey}
                  onChange={(e) =>
                    onUpdate(col.id, {
                      isPrimaryKey: e.target.checked,
                      nullable: e.target.checked ? false : col.nullable,
                    })
                  }
                  className="h-3.5 w-3.5 accent-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5 text-center">
                <input
                  type="checkbox"
                  aria-label={`字段 ${idx + 1} 可空`}
                  disabled={col.deleted || col.isPrimaryKey}
                  checked={col.nullable}
                  onChange={(e) => onUpdate(col.id, { nullable: e.target.checked })}
                  className="h-3.5 w-3.5 accent-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5 text-center">
                <input
                  type="checkbox"
                  aria-label={`字段 ${idx + 1} 自增`}
                  disabled={col.deleted || mode === "alter"}
                  checked={col.autoIncrement}
                  onChange={(e) => onUpdate(col.id, { autoIncrement: e.target.checked })}
                  className="h-3.5 w-3.5 accent-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5">
                <input
                  type="text"
                  aria-label={`字段 ${idx + 1} 默认值`}
                  disabled={col.deleted}
                  value={col.defaultValue}
                  onChange={(e) => onUpdate(col.id, { defaultValue: e.target.value })}
                  placeholder="如 0 / CURRENT_TIMESTAMP"
                  className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent"
                />
              </td>
              <td className="border-r border-slate-800/70 p-1.5">
                <input
                  type="text"
                  aria-label={`字段 ${idx + 1} 注释`}
                  disabled={col.deleted}
                  value={col.comment}
                  onChange={(e) => onUpdate(col.id, { comment: e.target.value })}
                  placeholder="字段说明"
                  className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent"
                />
              </td>
              <td className="p-1.5 text-center">
                <button
                  type="button"
                  title={col.deleted ? "撤销删除" : "删除字段"}
                  onClick={() => onRemoveOrToggle(col)}
                  className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                >
                  {col.deleted ? (
                    <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
