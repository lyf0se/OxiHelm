import { Copy, KeyRound, Link2, Pencil, RefreshCw, Zap } from "lucide-react";
import type { DbObjectNode } from "../../types/oxihelm";
import type { TableViewerTab } from "./helpers";

/**
 * 表查看器的表结构（字段 / 索引 / 外键 / 触发器）与 DDL 视图。
 */
export interface TableStructureViewProps {
  handleCopyText: (text: string, label: string) => Promise<void>;
  tab: TableViewerTab;
  onEditStructure?: () => void;
  /** 当前表关联的触发器（来自对象树元数据） */
  triggers?: DbObjectNode[];
}

export function TableStructureView({
  handleCopyText,
  tab,
  onEditStructure,
  triggers = [],
}: TableStructureViewProps) {
  const indexes = tab.structure?.indexes ?? [];
  const foreignKeys = tab.structure?.foreignKeys ?? [];

  return (
    <>
      {tab.viewMode === "structure" && (
        <div className="flex-1 space-y-5 overflow-auto p-4">
          {tab.loadingStructure ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
              <RefreshCw className="h-4 w-4 animate-spin text-accent" />
              <span>正在读取表结构...</span>
            </div>
          ) : tab.structure && tab.structure.columns.length > 0 ? (
            <>
              {/* 1. 字段结构 */}
              <section>
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-200">
                  <span>字段列表（{tab.structure.columns.length}）</span>
                  {!tab.isView && onEditStructure && (
                    <button
                      type="button"
                      onClick={onEditStructure}
                      className="inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent-soft px-2.5 py-1 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑表结构</span>
                    </button>
                  )}
                </div>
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
                        <tr
                          key={col.name}
                          className="border-b border-slate-800/70 hover:bg-elevated/35"
                        >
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
              </section>

              {/* 2. 索引元数据 */}
              <section aria-label="索引列表">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <KeyRound className="h-3.5 w-3.5 text-amber-400" />
                  <span>索引（{indexes.length}）</span>
                </div>
                {indexes.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-800 px-3.5 py-2.5 text-2xs text-slate-500">
                    该表暂无显式索引信息
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-slate-800">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-elevated/80 text-2xs text-slate-300">
                        <tr>
                          <th className="border-b border-r border-slate-800 px-3 py-2">索引名</th>
                          <th className="border-b border-r border-slate-800 px-3 py-2">索引列</th>
                          <th className="border-b border-r border-slate-800 px-3 py-2 text-center">
                            属性
                          </th>
                          <th className="border-b border-slate-800 px-3 py-2">方法</th>
                        </tr>
                      </thead>
                      <tbody className="font-mono">
                        {indexes.map((idxMeta) => (
                          <tr
                            key={idxMeta.name}
                            className="border-b border-slate-800/70 hover:bg-elevated/35"
                          >
                            <td className="border-r border-slate-800/70 px-3 py-2 font-semibold text-slate-100">
                              {idxMeta.name}
                            </td>
                            <td className="border-r border-slate-800/70 px-3 py-2 text-accent">
                              {idxMeta.columns.join(", ") || "-"}
                            </td>
                            <td className="border-r border-slate-800/70 px-3 py-2 text-center font-sans text-2xs">
                              {idxMeta.isPrimary ? (
                                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-400">
                                  PRIMARY
                                </span>
                              ) : idxMeta.isUnique ? (
                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-400">
                                  UNIQUE
                                </span>
                              ) : (
                                <span className="text-slate-400">INDEX</span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-slate-400">
                              {idxMeta.indexType ?? "-"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 3. 外键约束 */}
              <section aria-label="外键约束列表">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Link2 className="h-3.5 w-3.5 text-sky-400" />
                  <span>外键约束（{foreignKeys.length}）</span>
                </div>
                {foreignKeys.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-800 px-3.5 py-2.5 text-2xs text-slate-500">
                    该表未定义外键约束
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-slate-800">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-elevated/80 text-2xs text-slate-300">
                        <tr>
                          <th className="border-b border-r border-slate-800 px-3 py-2">约束名</th>
                          <th className="border-b border-r border-slate-800 px-3 py-2">本表列</th>
                          <th className="border-b border-r border-slate-800 px-3 py-2">引用目标</th>
                          <th className="border-b border-r border-slate-800 px-3 py-2">ON UPDATE</th>
                          <th className="border-b border-slate-800 px-3 py-2">ON DELETE</th>
                        </tr>
                      </thead>
                      <tbody className="font-mono">
                        {foreignKeys.map((fk) => (
                          <tr
                            key={fk.name}
                            className="border-b border-slate-800/70 hover:bg-elevated/35"
                          >
                            <td className="border-r border-slate-800/70 px-3 py-2 font-semibold text-slate-100">
                              {fk.name}
                            </td>
                            <td className="border-r border-slate-800/70 px-3 py-2 text-accent">
                              {fk.columns.join(", ")}
                            </td>
                            <td className="border-r border-slate-800/70 px-3 py-2 text-sky-300">
                              {fk.referencedTable}
                              {fk.referencedColumns.length > 0
                                ? `(${fk.referencedColumns.join(", ")})`
                                : ""}
                            </td>
                            <td className="border-r border-slate-800/70 px-3 py-2 text-slate-400">
                              {fk.onUpdate ?? "-"}
                            </td>
                            <td className="px-3 py-2 text-slate-400">{fk.onDelete ?? "-"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 4. 关联触发器 */}
              <section aria-label="触发器列表">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Zap className="h-3.5 w-3.5 text-amber-400" />
                  <span>触发器（{triggers.length}）</span>
                </div>
                {triggers.length === 0 ? (
                  <div className="rounded-lg border border-slate-800 bg-panel px-3 py-2 text-2xs text-slate-500">
                    该表未定义触发器
                  </div>
                ) : (
                  <div className="space-y-2">
                    {triggers.map((trg) => (
                      <div
                        key={trg.name}
                        className="rounded-lg border border-slate-800 bg-panel px-3 py-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs text-amber-300">{trg.name}</span>
                          {trg.definition && (
                            <button
                              type="button"
                              onClick={() => void handleCopyText(trg.definition ?? "", "触发器定义")}
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                            >
                              <Copy className="h-3 w-3" />
                              复制定义
                            </button>
                          )}
                        </div>
                        {trg.definition && (
                          <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-code px-2 py-1.5 font-mono text-2xs text-slate-400">
                            {trg.definition}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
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
