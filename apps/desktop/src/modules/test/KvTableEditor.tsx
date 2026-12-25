import { X } from "lucide-react";
import type { HttpHeader } from "../../types/oxihelm";

export interface KvTableEditorProps {
  rows: HttpHeader[];
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  onChange: (next: HttpHeader[]) => void;
}

/**
 * 规范化带表头 KV 表格编辑器（供 API Params、Headers 与 Form 参数复用）。
 */
export function KvTableEditor({
  rows,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  onChange,
}: KvTableEditorProps) {
  return (
    <div className="space-y-2">
      <div className="overflow-hidden rounded-lg border border-slate-800 bg-panel">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="border-b border-slate-800 bg-elevated/70 text-2xs text-slate-400">
            <tr>
              <th className="w-9 px-2.5 py-1.5 text-center font-medium">启用</th>
              <th className="w-2/5 border-l border-slate-800 px-2.5 py-1.5 font-medium">键</th>
              <th className="border-l border-slate-800 px-2.5 py-1.5 font-medium">值</th>
              <th className="w-9 border-l border-slate-800 px-1 py-1.5" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {rows.map((row, idx) => (
              <tr key={idx} className="hover:bg-elevated/35">
                <td className="px-2 py-1 text-center">
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    onChange={(e) =>
                      onChange(
                        rows.map((r, i) => (i === idx ? { ...r, enabled: e.target.checked } : r)),
                      )
                    }
                    className="accent-accent"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1.5 py-1">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) =>
                      onChange(rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                    }
                    placeholder={keyPlaceholder}
                    className="w-full bg-transparent px-1.5 py-1 font-mono text-xs text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:bg-code"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1.5 py-1">
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      onChange(
                        rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                      )
                    }
                    placeholder={valuePlaceholder}
                    className="w-full bg-transparent px-1.5 py-1 font-mono text-xs text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:bg-code"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1 py-1 text-center">
                  <button
                    type="button"
                    aria-label="删除行"
                    onClick={() => onChange(rows.filter((_, i) => i !== idx))}
                    className="cursor-pointer rounded p-1 text-slate-500 transition-colors hover:bg-elevated hover:text-red-400"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        onClick={() => onChange([...rows, { key: "", value: "", enabled: true }])}
        className="cursor-pointer rounded-md border border-slate-800 bg-panel px-2.5 py-1 text-2xs font-medium text-slate-400 transition-colors hover:border-accent-border hover:text-accent"
      >
        {addLabel}
      </button>
    </div>
  );
}
