import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";
import type { DesignerForeignKeyDraft } from "./ddlBuilder";

const FK_REFERENTIAL_ACTIONS = ["", "NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"];
const SQLITE_FK_WARNING = "SQLite 不支持直接修改外键，请重建表";

export interface TableDesignerForeignKeysTabProps {
  foreignKeys: DesignerForeignKeyDraft[];
  fkColOptions: string[];
  sqliteAlterFkDisabled: boolean;
  onUpdate: (id: string, patch: Partial<DesignerForeignKeyDraft>) => void;
  onRemoveOrToggle: (fk: DesignerForeignKeyDraft) => void;
}

/** 表设计器「外键」页签：约束名/目标表/目标列/本表列与级联动作编辑。 */
export function TableDesignerForeignKeysTab({
  foreignKeys,
  fkColOptions,
  sqliteAlterFkDisabled,
  onUpdate,
  onRemoveOrToggle,
}: TableDesignerForeignKeysTabProps) {
  if (foreignKeys.length === 0) {
    return (
      <div className="space-y-2">
        {sqliteAlterFkDisabled && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-2xs text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{SQLITE_FK_WARNING}，外键编辑已禁用。</span>
          </div>
        )}
        <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
          暂无外键约束，点击右上角「添加外键」即可创建。
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {sqliteAlterFkDisabled && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-2xs text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{SQLITE_FK_WARNING}，外键编辑已禁用。</span>
        </div>
      )}
      {foreignKeys.map((fk, i) => {
        const disabled = fk.deleted || sqliteAlterFkDisabled;
        return (
          <div
            key={fk.id}
            className={`space-y-2 rounded-xl border border-slate-800 bg-panel/70 p-3 text-xs ${
              fk.deleted ? "opacity-55 line-through" : ""
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                <span>约束名</span>
                <input
                  type="text"
                  aria-label={`外键 ${i + 1} 约束名`}
                  disabled={disabled}
                  value={fk.name}
                  onChange={(e) => onUpdate(fk.id, { name: e.target.value })}
                  placeholder="fk_orders_user"
                  className="w-44 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </label>
              <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                <span>目标表</span>
                <input
                  type="text"
                  aria-label={`外键 ${i + 1} 目标表`}
                  disabled={disabled}
                  value={fk.referencedTable}
                  onChange={(e) => onUpdate(fk.id, { referencedTable: e.target.value })}
                  placeholder="users"
                  className="w-40 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-sky-300 outline-none focus:border-accent"
                />
              </label>
              <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                <span>目标列</span>
                <input
                  type="text"
                  aria-label={`外键 ${i + 1} 目标列`}
                  disabled={disabled}
                  value={fk.referencedColumns.join(", ")}
                  onChange={(e) =>
                    onUpdate(fk.id, {
                      referencedColumns: e.target.value
                        .split(",")
                        .map((c) => c.trim())
                        .filter(Boolean),
                    })
                  }
                  placeholder="id（逗号分隔，可留空引用主键）"
                  className="w-52 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-sky-300 outline-none focus:border-accent"
                />
              </label>
              <button
                type="button"
                title={fk.deleted ? "撤销删除" : "删除外键"}
                disabled={sqliteAlterFkDisabled}
                onClick={() => onRemoveOrToggle(fk)}
                className="ml-auto rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400 disabled:opacity-40"
              >
                {fk.deleted ? (
                  <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-2xs text-slate-400">
              <span>本表列</span>
              <div className="flex flex-1 flex-wrap items-center gap-1">
                {fkColOptions.map((colName) => {
                  const checked = fk.columns.includes(colName);
                  return (
                    <button
                      key={colName}
                      type="button"
                      disabled={disabled}
                      aria-label={`外键 ${i + 1} 列 ${colName}`}
                      onClick={() => {
                        const nextCols = checked
                          ? fk.columns.filter((c) => c !== colName)
                          : [...fk.columns, colName];
                        onUpdate(fk.id, { columns: nextCols });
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
              <select
                aria-label={`外键 ${i + 1} ON DELETE`}
                disabled={disabled}
                value={fk.onDelete}
                onChange={(e) => onUpdate(fk.id, { onDelete: e.target.value })}
                className="rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
              >
                {FK_REFERENTIAL_ACTIONS.map((action) => (
                  <option key={action || "none"} value={action}>
                    {action ? `ON DELETE ${action}` : "ON DELETE（默认）"}
                  </option>
                ))}
              </select>
              <select
                aria-label={`外键 ${i + 1} ON UPDATE`}
                disabled={disabled}
                value={fk.onUpdate}
                onChange={(e) => onUpdate(fk.id, { onUpdate: e.target.value })}
                className="rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
              >
                {FK_REFERENTIAL_ACTIONS.map((action) => (
                  <option key={action || "none"} value={action}>
                    {action ? `ON UPDATE ${action}` : "ON UPDATE（默认）"}
                  </option>
                ))}
              </select>
            </div>
          </div>
        );
      })}
    </div>
  );
}
