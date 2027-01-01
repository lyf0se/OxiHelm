import { useMemo, useState } from "react";
import { buildMongoAggregateTable } from "./mongoAggregateTable";

/** MongoDB 聚合结果视图：默认表格（列并集、缺失 NULL、横向滚动），可切换回 JSON 原文。 */
export interface MongoAggregateResultViewProps {
  documents: unknown[];
}

export function MongoAggregateResultView({ documents }: MongoAggregateResultViewProps) {
  const [viewMode, setViewMode] = useState<"table" | "json">("table");
  const model = useMemo(() => buildMongoAggregateTable(documents), [documents]);

  return (
    <div className="mt-2 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-2xs text-slate-400">返回 {documents.length} 条聚合结果：</p>
        <div
          role="tablist"
          aria-label="聚合结果视图切换"
          className="inline-flex rounded-md border border-slate-800 bg-elevated/60 p-0.5 text-2xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "table"}
            onClick={() => setViewMode("table")}
            className={`rounded px-2 py-0.5 font-medium transition ${
              viewMode === "table"
                ? "bg-panel font-semibold text-accent shadow-2xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            表格
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "json"}
            onClick={() => setViewMode("json")}
            className={`rounded px-2 py-0.5 font-medium transition ${
              viewMode === "json"
                ? "bg-panel font-semibold text-accent shadow-2xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            JSON
          </button>
        </div>
      </div>
      {viewMode === "table" ? (
        <div className="max-h-80 overflow-auto rounded-lg border border-slate-800 bg-code">
          <table className="w-full border-collapse text-left font-mono text-2xs">
            <thead className="sticky top-0 z-10 bg-elevated text-slate-300">
              <tr>
                <th className="border-b border-r border-slate-800 px-2 py-1 text-center text-slate-500">
                  #
                </th>
                {model.columns.map((col) => (
                  <th
                    key={col}
                    title={col}
                    className="whitespace-nowrap border-b border-r border-slate-800 px-2.5 py-1 font-semibold"
                  >
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {model.rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="hover:bg-elevated/40">
                  <td className="border-b border-r border-slate-800 px-2 py-1 text-center text-slate-500">
                    {rowIdx + 1}
                  </td>
                  {row.map((cell, colIdx) => (
                    <td
                      key={colIdx}
                      title={cell.text}
                      className={`max-w-[260px] truncate whitespace-nowrap border-b border-r border-slate-800/70 px-2.5 py-1 ${
                        cell.isNull ? "italic text-slate-500" : "text-slate-100"
                      }`}
                    >
                      {cell.text}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="max-h-64 space-y-1.5 overflow-auto">
          {documents.map((doc, idx) => (
            <pre
              key={idx}
              className="overflow-auto rounded-lg border border-slate-800 bg-code px-2.5 py-1.5 font-mono text-2xs text-slate-200"
            >
              {JSON.stringify(doc)}
            </pre>
          ))}
        </div>
      )}
    </div>
  );
}
