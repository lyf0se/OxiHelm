import { Download, Table2 } from "lucide-react";
import { exportResultCsv, exportResultJson, formatCellValue, inferColumnType } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type { DbQueryResult } from "../../types/oxihelm";

/**
 * 查询结果区：执行摘要、结果表格与 CSV/JSON 导出。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface SqlResultPanelProps {
  dbPrefs: DbPreferences;
  queryResult: DbQueryResult | null;
}

export function SqlResultPanel({ dbPrefs, queryResult }: SqlResultPanelProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {queryResult ? (
        <>
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-elevated/40 px-4 py-1.5 text-2xs text-slate-400">
            <span className="inline-flex items-center gap-2">
              <Table2 className="h-3.5 w-3.5 text-accent" />
              <span>
                {queryResult.message} · 耗时 {queryResult.elapsedMs} ms
                {queryResult.affectedRows > 0
                  ? ` · 影响 ${queryResult.affectedRows} 行`
                  : ""}
              </span>
            </span>
            {queryResult.columns.length > 0 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => exportResultCsv(queryResult, "oxihelm_query")}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  CSV
                </button>
                <button
                  type="button"
                  onClick={() => exportResultJson(queryResult, "oxihelm_query")}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  JSON
                </button>
              </div>
            )}
          </div>

          {queryResult.columns.length === 0 ? (
            <div className="p-4">
              <div className="overflow-hidden rounded-xl border border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 bg-elevated/60 text-slate-500">
                    <tr>
                      <th className="px-4 py-2 font-medium">执行状态</th>
                      <th className="px-4 py-2 font-medium">影响行数</th>
                      <th className="px-4 py-2 font-medium">耗时</th>
                      <th className="px-4 py-2 font-medium">返回信息</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="bg-panel">
                      <td className="px-4 py-3">
                        <span className="rounded-full border border-accent-border bg-accent-soft px-2.5 py-0.5 text-2xs font-semibold text-accent">
                          执行成功
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono font-semibold text-slate-100">
                        {queryResult.affectedRows}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-400">
                        {queryResult.elapsedMs} ms
                      </td>
                      <td className="px-4 py-3 text-slate-200">
                        {queryResult.message}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-auto">
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-elevated/85 text-2xs text-slate-200">
                  <tr>
                    <th className="w-10 border-b border-r border-slate-800 px-2.5 py-2 text-center text-slate-500">
                      #
                    </th>
                    {queryResult.columns.map((col, colIdx) => {
                      const colType = inferColumnType(queryResult.rows, colIdx);
                      return (
                        <th
                          key={col}
                          title={`${col} (${colType})`}
                          className="whitespace-nowrap border-b border-r border-slate-800 px-3 py-2 font-semibold"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <span>{col}</span>
                            {dbPrefs.showColumnTypes && (
                              <span className="rounded bg-panel px-1 py-0.5 text-[9px] font-normal text-slate-500">
                                {colType}
                              </span>
                            )}
                          </span>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {queryResult.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      className="border-b border-slate-800/70 transition hover:bg-accent-soft/35"
                    >
                      <td className="border-r border-slate-800/70 bg-elevated/30 px-2 py-1.5 text-center text-2xs text-slate-500">
                        {rIdx + 1}
                      </td>
                      {row.map((cell, cIdx) => {
                        const isNull = cell === null || cell === undefined;
                        return (
                          <td
                            key={cIdx}
                            className="max-w-xs truncate whitespace-nowrap border-r border-slate-800/70 px-3 py-1.5"
                            title={isNull ? "NULL" : formatCellValue(cell)}
                          >
                            {isNull ? (
                              <span className="rounded bg-elevated px-1.5 py-0.5 text-2xs italic text-slate-500">
                                NULL
                              </span>
                            ) : (
                              <span className="text-slate-100">
                                {formatCellValue(cell)}
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
          执行查询后，结果将显示在这里（上限 500 行）
        </div>
      )}
    </div>
  );
}
