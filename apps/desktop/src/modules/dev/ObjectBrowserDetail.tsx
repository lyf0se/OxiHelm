import { Copy, Table2 } from "lucide-react";
import { OBJECT_TYPE_BADGE_CLASS, OBJECT_TYPE_LABELS } from "./objectBrowser";
import type { BrowserObjectItem } from "./objectBrowser";

export interface ObjectBrowserDetailProps {
  activeItem: BrowserObjectItem | null;
  onOpenTable?: (name: string) => void;
  onCopyDefinition: (item: BrowserObjectItem) => void;
}

function isOpenable(item: BrowserObjectItem): boolean {
  return item.objectType === "TABLE" || item.objectType === "VIEW";
}

/** 对象浏览器右侧详情面板：对象元信息、字段 / 索引 / 外键与 DDL 定义预览。 */
export function ObjectBrowserDetail({
  activeItem,
  onOpenTable,
  onCopyDefinition,
}: ObjectBrowserDetailProps) {
  return (
    <aside className="w-80 shrink-0 overflow-auto border-l border-slate-800 bg-panel/30">
      {activeItem ? (
        <div className="space-y-4 p-4">
          <div className="flex items-start gap-2">
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${OBJECT_TYPE_BADGE_CLASS[activeItem.objectType]}`}
            >
              {OBJECT_TYPE_LABELS[activeItem.objectType]}
            </span>
            <div className="min-w-0 flex-1">
              <div className="break-all font-mono text-sm font-semibold text-slate-100">
                {activeItem.name}
              </div>
              <div className="mt-0.5 text-2xs text-slate-500">{activeItem.objectType}</div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 text-2xs">
            <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-2">
              <div className="text-slate-500">预估行数</div>
              <div className="mt-0.5 font-mono text-slate-200">
                {activeItem.rowEstimate ?? "—"}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-2">
              <div className="text-slate-500">字段数</div>
              <div className="mt-0.5 font-mono text-slate-200">
                {activeItem.columns?.length ?? "—"}
              </div>
            </div>
          </div>

          <div className="text-xs">
            <div className="text-slate-500">注释</div>
            <div className="mt-1 text-slate-300">{activeItem.comment?.trim() || "暂无注释"}</div>
          </div>

          {isOpenable(activeItem) && onOpenTable && (
            <button
              type="button"
              onClick={() => onOpenTable(activeItem.name)}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent/50 bg-accent-soft px-3 py-1.5 text-2xs font-medium text-accent transition-colors hover:border-accent"
            >
              <Table2 className="h-3.5 w-3.5" />
              打开表 / 视图
            </button>
          )}

          {activeItem.columns && activeItem.columns.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-2xs font-semibold text-slate-400">
                字段 ({activeItem.columns.length})
              </h4>
              <div className="overflow-hidden rounded-lg border border-slate-800">
                <table className="w-full text-left text-2xs">
                  <thead className="bg-elevated/60 text-slate-500">
                    <tr>
                      <th className="px-2 py-1 font-medium">名称</th>
                      <th className="px-2 py-1 font-medium">类型</th>
                      <th className="px-2 py-1 font-medium">约束</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800 text-slate-300">
                    {activeItem.columns.map((column) => (
                      <tr key={column.name}>
                        <td className="px-2 py-1 font-mono">{column.name}</td>
                        <td className="px-2 py-1 font-mono text-slate-400">{column.dataType}</td>
                        <td className="px-2 py-1 text-slate-500">
                          {column.isPrimaryKey ? "PK" : column.nullable ? "NULL" : "NOT NULL"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {activeItem.indexes && activeItem.indexes.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-2xs font-semibold text-slate-400">
                索引 ({activeItem.indexes.length})
              </h4>
              <ul className="space-y-1">
                {activeItem.indexes.map((index) => (
                  <li
                    key={index.name}
                    className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-2xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-slate-200">{index.name}</span>
                      <span className="shrink-0 text-slate-500">
                        {index.isPrimary ? "PRIMARY" : index.isUnique ? "UNIQUE" : "INDEX"}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-slate-500">
                      {index.columns.join(", ")}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {activeItem.foreignKeys && activeItem.foreignKeys.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-2xs font-semibold text-slate-400">
                外键 ({activeItem.foreignKeys.length})
              </h4>
              <ul className="space-y-1">
                {activeItem.foreignKeys.map((fk) => (
                  <li
                    key={fk.name}
                    className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 font-mono text-2xs text-slate-300"
                  >
                    <div className="truncate">{fk.name}</div>
                    <div className="mt-0.5 text-slate-500">
                      {fk.columns.join(", ")} → {fk.referencedTable}({fk.referencedColumns.join(", ")})
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-2xs font-semibold text-slate-400">DDL / 定义摘要</h4>
              {activeItem.ddl?.trim() && (
                <button
                  type="button"
                  onClick={() => onCopyDefinition(activeItem)}
                  className="flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 transition-colors hover:border-accent/60 hover:text-accent"
                >
                  <Copy className="h-3 w-3" />
                  复制定义
                </button>
              )}
            </div>
            {activeItem.ddl?.trim() ? (
              <pre className="max-h-64 overflow-auto rounded-lg border border-slate-800 bg-panel p-2.5 font-mono text-2xs leading-relaxed text-slate-200 whitespace-pre-wrap">
                <code>{activeItem.ddl}</code>
              </pre>
            ) : (
              <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-6 text-center text-2xs text-slate-500">
                暂无定义文本
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="flex h-full items-center justify-center px-6 text-center text-xs text-slate-500">
          单击左侧对象查看详情
        </div>
      )}
    </aside>
  );
}
