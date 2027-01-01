import type { DbDataPreviewResult } from "../../types/oxihelm";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPreviewCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return JSON.stringify(val);
}

/** 数据导入第一步的文件解析结果摘要与预览表格（从 DataImportModal 抽出的子组件）。 */
export function DataImportPreviewTable({ preview }: { preview: DbDataPreviewResult }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-2xs text-slate-400">
        <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
          格式: {preview.format.toUpperCase()}
        </span>
        <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
          编码: {preview.encoding}
        </span>
        <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
          大小: {formatByteSize(preview.fileSizeBytes)}
        </span>
        <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
          列数: {preview.columns.length}
        </span>
        {typeof preview.estimatedTotalRows === "number" && (
          <span className="rounded bg-accent-soft px-2 py-0.5 font-mono font-semibold text-accent">
            预计总行数: {preview.estimatedTotalRows.toLocaleString()}
          </span>
        )}
      </div>

      <div className="max-h-64 overflow-auto rounded-xl border border-slate-800 bg-panel">
        <table className="w-full border-collapse text-left font-mono text-2xs">
          <thead className="sticky top-0 bg-elevated text-slate-300">
            <tr>
              <th className="border-b border-slate-800 px-2.5 py-1.5 text-slate-500">#</th>
              {preview.columns.map((col) => (
                <th key={col.name} className="border-b border-slate-800 px-2.5 py-1.5 whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-slate-100">{col.name}</span>
                    <span className="rounded bg-surface px-1 py-0.2 text-[10px] font-normal text-accent">
                      {col.inferredType}
                    </span>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {preview.rows.slice(0, 10).map((row, rIdx) => (
              <tr key={rIdx} className="hover:bg-elevated/40">
                <td className="px-2.5 py-1 text-slate-500">{rIdx + 1}</td>
                {preview.columns.map((col, cIdx) => {
                  const raw = row[cIdx];
                  const text = formatPreviewCell(raw);
                  return (
                    <td
                      key={col.name}
                      className={`max-w-[200px] truncate px-2.5 py-1 ${
                        raw === null || raw === undefined ? "italic text-slate-500" : "text-slate-200"
                      }`}
                      title={text}
                    >
                      {text}
                    </td>
                  );
                })}
              </tr>
            ))}
            {preview.rows.length === 0 && (
              <tr>
                <td colSpan={preview.columns.length + 1} className="px-3 py-6 text-center text-slate-500">
                  文件中未解析到数据行
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
