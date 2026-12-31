import { useEffect } from "react";
import { Code2, Copy, FileCode2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { OBJECT_TYPE_LABELS } from "./SchemaTree";
import type { ConnectionSummary, DbObjectNode } from "../../types/oxihelm";

export interface DbObjectDefinitionModalProps {
  conn: ConnectionSummary;
  database: string;
  object: DbObjectNode;
  onCopyText: (text: string, label: string) => Promise<void>;
  onClose: () => void;
}

/**
 * 数据库对象只读定义弹窗：展示类型徽标、对象名称、注释与等宽定义代码块，支持一键复制。
 */
export function DbObjectDefinitionModal({
  conn,
  database,
  object,
  onCopyText,
  onClose,
}: DbObjectDefinitionModalProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const typeLabel = OBJECT_TYPE_LABELS[object.objectType.toUpperCase()] ?? object.objectType;
  const definition = object.definition?.trim() ? object.definition : null;

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="对象定义"
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <Code2 className="h-4 w-4 shrink-0 text-accent" />
            <h3 className="shrink-0 text-sm font-semibold text-slate-100">对象定义</h3>
            <span className="rounded bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent">
              {typeLabel}
            </span>
            <span className="truncate font-mono text-sm font-medium text-slate-100">
              {object.name}
            </span>
            <span className="shrink-0 rounded bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {conn.name} / {database}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭对象定义"
            title="关闭"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-baseline gap-2 text-xs">
            <span className="text-slate-500">注释</span>
            <span className="text-slate-300">{object.comment?.trim() || "暂无注释"}</span>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-800 bg-panel">
            <div className="flex items-center justify-between border-b border-slate-800 bg-elevated/40 px-3 py-2">
              <div className="flex items-center gap-1.5 text-2xs text-slate-400">
                <FileCode2 className="h-3.5 w-3.5 text-accent" />
                <span>只读定义</span>
                <span className="font-mono text-slate-500">{object.objectType}</span>
              </div>
              {definition && (
                <button
                  type="button"
                  onClick={() => void onCopyText(definition, `「${object.name}」定义`)}
                  className="flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-300 transition hover:border-accent/60 hover:text-accent"
                >
                  <Copy className="h-3 w-3" />
                  <span>复制定义</span>
                </button>
              )}
            </div>
            {definition ? (
              <pre className="max-h-[56vh] overflow-auto p-3 font-mono text-xs leading-relaxed text-slate-200 whitespace-pre-wrap">
                <code>{definition}</code>
              </pre>
            ) : (
              <div className="px-3 py-10 text-center text-xs text-slate-500">
                该对象暂无可展示的定义文本
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
