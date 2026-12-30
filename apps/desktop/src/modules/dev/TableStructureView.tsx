import { Copy, RefreshCw } from "lucide-react";
import type { TableViewerTab } from "./helpers";

/**
 * 表查看器的表结构与 DDL 视图。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TableStructureViewProps {
  handleCopyText: (text: string, label: string) => Promise<void>;
  tab: TableViewerTab;
}

export function TableStructureView({ handleCopyText, tab }: TableStructureViewProps) {
  return (
    <>
      {tab.viewMode === "structure" && (
        <div className="flex-1 overflow-auto p-4">
          {tab.loadingStructure ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
              <RefreshCw className="h-4 w-4 animate-spin text-accent" />
              <span>正在读取表结构...</span>
            </div>
          ) : tab.structure && tab.structure.columns.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-slate-800">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-elevated/80 text-2xs text-slate-300">
                  <tr>
                    <th className="w-10 border-b border-r border-slate-800 px-2.5 py-2 text-center">
                      #
                    </th>
                    <th className="border-b border-r border-slate-800 px-3 py-2">字段名</th>
                    <th className="border-b border-r border-slate-800 px-3 py-2">数据类型</th>
                    <th className="border-b border-r border-slate-800 px-3 py-2 text-center">
                      主键
                    </th>
                    <th className="border-b border-r border-slate-800 px-3 py-2 text-center">
                      允许 NULL
                    </th>
                    <th className="border-b border-r border-slate-800 px-3 py-2">默认值</th>
                    <th className="border-b border-r border-slate-800 px-3 py-2">附加属性</th>
                    <th className="border-b border-slate-800 px-3 py-2">注释</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {tab.structure.columns.map((col, idx) => (
                    <tr key={col.name} className="border-b border-slate-800/70 hover:bg-elevated/35">
                      <td className="border-r border-slate-800/70 px-2.5 py-2 text-center text-2xs text-slate-500">
                        {idx + 1}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 font-semibold text-slate-100">
                        {col.name}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 text-accent">
                        {col.dataType}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 text-center">
                        {col.isPrimaryKey ? (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-sans text-2xs font-semibold text-amber-400">
                            PK
                          </span>
                        ) : (
                          <span className="text-slate-600">-</span>
                        )}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 text-center font-sans text-2xs text-slate-300">
                        {col.nullable ? "是" : "否"}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 text-slate-300">
                        {col.defaultValue ?? <span className="text-slate-600">NULL</span>}
                      </td>
                      <td className="border-r border-slate-800/70 px-3 py-2 text-slate-400">
                        {col.extra ?? "-"}
                      </td>
                      <td className="px-3 py-2 font-sans text-slate-400">
                        {col.comment ?? "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-500">
              暂未获取到字段结构信息
            </div>
          )}
        </div>
      )}

      {tab.viewMode === "ddl" && (
        <div className="flex flex-1 flex-col overflow-hidden p-4">
          {tab.loadingStructure ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
              <RefreshCw className="h-4 w-4 animate-spin text-accent" />
              <span>正在读取 DDL 定义...</span>
            </div>
          ) : tab.structure?.ddl ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-code">
              <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-3.5 py-2 text-xs text-slate-400">
                <span className="font-mono">
                  {tab.database}.{tab.tableName} DDL
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(tab.structure!.ddl!, "建表 DDL")}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-200 hover:bg-elevated"
                >
                  <Copy className="h-3 w-3" />
                  <span>复制 DDL</span>
                </button>
              </div>
              <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-100">
                {tab.structure.ddl}
              </pre>
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-500">
              当前表或数据库引擎未返回 DDL 定义
            </div>
          )}
        </div>
      )}
    </>
  );
}
