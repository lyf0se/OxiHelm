import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { DatabaseDocNotes } from "./databaseDocNotes";

export interface DatabaseDocNoteTarget {
  /** 复合备注键（`table:<name>` / `view:<name>` / `<TYPE>:<name>`），避免同名对象串备注。 */
  key: string;
  /** 列表展示标签（表名 / `视图 xxx` / `触发器 xxx`）。 */
  label: string;
}

export interface DatabaseDocsNotesPanelProps {
  /** 可编辑备注对象清单（表 / 视图 / 例程 / 触发器 / 序列 / 事件）。 */
  targets: DatabaseDocNoteTarget[];
  notes: DatabaseDocNotes;
  onChange: (noteKey: string, note: string) => void;
  onClose: () => void;
}

/** 数据库文档备注编辑侧栏：选择对象 → 编辑备注 → 保存/清空，实时并入导出内容。 */
export function DatabaseDocsNotesPanel({
  targets,
  notes,
  onChange,
  onClose,
}: DatabaseDocsNotesPanelProps) {
  const [selected, setSelected] = useState<string>(() => {
    const withNote = targets.find((target) => notes[target.key]);
    return withNote?.key ?? targets[0]?.key ?? "";
  });
  const [draft, setDraft] = useState<string>(() => (selected ? notes[selected] ?? "" : ""));

  useEffect(() => {
    setDraft(selected ? notes[selected] ?? "" : "");
  }, [selected, notes]);

  const dirty = selected ? draft.trim() !== (notes[selected] ?? "") : false;

  return (
    <aside
      aria-label="文档备注编辑"
      className="flex w-72 shrink-0 flex-col border-l border-slate-800 bg-panel/40"
    >
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2">
        <span className="text-xs font-semibold text-slate-200">备注编辑</span>
        <button
          type="button"
          aria-label="关闭备注编辑"
          onClick={onClose}
          className="rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {targets.length === 0 ? (
        <div className="p-3 text-2xs text-slate-500">当前库暂无可备注对象</div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="max-h-48 shrink-0 overflow-auto border-b border-slate-800 p-1.5">
            {targets.map((target) => (
              <button
                key={target.key}
                type="button"
                aria-label={`编辑 ${target.label} 备注`}
                aria-pressed={selected === target.key}
                onClick={() => setSelected(target.key)}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-2xs ${
                  selected === target.key
                    ? "bg-accent-soft text-accent"
                    : "text-slate-300 hover:bg-elevated"
                }`}
              >
                <span className="truncate">{target.label}</span>
                {notes[target.key] ? (
                  <span className="shrink-0 text-2xs text-emerald-400">有</span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
            <label className="text-2xs text-slate-400" htmlFor="database-doc-note-input">
              对象备注（支持多行，将并入 Markdown / HTML / DBML 导出）
            </label>
            <textarea
              id="database-doc-note-input"
              aria-label="对象备注内容"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={5}
              className="min-h-24 w-full resize-y rounded-lg border border-slate-700 bg-panel px-2 py-1.5 text-xs text-slate-200 focus:border-accent focus:outline-none"
              placeholder="例如：订单主表，按 user_id 关联用户"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!selected || !dirty}
                onClick={() => selected && onChange(selected, draft)}
                className="rounded-lg bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
              >
                保存备注
              </button>
              <button
                type="button"
                disabled={!selected || !notes[selected]}
                onClick={() => selected && onChange(selected, "")}
                className="rounded-lg border border-slate-700 px-2.5 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-40"
              >
                清空备注
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
