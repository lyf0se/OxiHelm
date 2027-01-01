import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, GitBranch, Search, Table2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import type { DbTableStructure } from "../../types/oxihelm";
import {
  LINEAGE_CONFIDENCE_ORDER,
  buildFieldLineage,
  buildTableImpact,
  type FieldLineageGraph,
  type LineageConfidence,
  type TableImpactEntry,
} from "./fieldLineage";

export interface FieldLineageModalProps {
  connName: string;
  database: string;
  /** 前端兜底推导用表结构（未提供 `graph` 时使用）。 */
  tables?: DbTableStructure[];
  /** 后端 `db_field_lineage` 返回的完整四档证据血缘图（优先使用）。 */
  graph?: FieldLineageGraph;
  focusTable?: string;
  onClose: () => void;
  onJumpToTable?: (tableName: string) => void;
}

type ConfidenceFilter = "all" | LineageConfidence;

function keyOf(value: string): string {
  return value.trim().toLowerCase();
}

const CONFIDENCE_META: Record<LineageConfidence, { badge: string; className: string; filter: string }> = {
  foreignKey: {
    badge: "确定 · 外键",
    className: "bg-emerald-500/15 text-emerald-400",
    filter: "仅确定外键",
  },
  viewAst: {
    badge: "视图 · AST",
    className: "bg-sky-500/15 text-sky-300",
    filter: "仅视图 AST",
  },
  historyHint: {
    badge: "历史 · 推测",
    className: "bg-violet-500/15 text-violet-300",
    filter: "仅历史推测",
  },
  sameName: {
    badge: "可能 · 同名",
    className: "bg-amber-500/15 text-amber-400",
    filter: "仅同名推测",
  },
};

function ConfidenceBadge({ confidence }: { confidence: LineageConfidence }) {
  const meta = CONFIDENCE_META[confidence] ?? CONFIDENCE_META.sameName;
  return (
    <span className={`rounded px-1.5 py-0.5 text-2xs font-semibold ${meta.className}`}>
      {meta.badge}
    </span>
  );
}

function ImpactList({
  title,
  hint,
  entries,
  onJumpToTable,
  emptyText,
}: {
  title: string;
  hint: string;
  entries: TableImpactEntry[];
  onJumpToTable?: (tableName: string) => void;
  emptyText: string;
}) {
  return (
    <section aria-label={title}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-semibold text-slate-200">{title}</h4>
        <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-400">
          {entries.length}
        </span>
        <span className="text-2xs text-slate-500">{hint}</span>
      </div>
      {entries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-800 px-3 py-2 text-2xs text-slate-500">
          {emptyText}
        </div>
      ) : (
        <div className="space-y-1.5">
          {entries.map((entry) => (
            <div
              key={`${keyOf(entry.table)}:${entry.depth}`}
              className="rounded-lg border border-slate-800 bg-panel/60 px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label={`跳转表 ${entry.table}`}
                  onClick={() => onJumpToTable?.(entry.table)}
                  className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-sky-300 hover:text-accent hover:underline"
                >
                  <Table2 className="h-3 w-3" />
                  {entry.table}
                </button>
                <span
                  className={`rounded px-1.5 py-0.5 text-2xs ${
                    entry.transitive
                      ? "bg-violet-500/15 text-violet-300"
                      : "bg-sky-500/15 text-sky-300"
                  }`}
                >
                  {entry.transitive ? `传递 ${entry.depth} 层` : "直接"}
                </span>
                <ConfidenceBadge confidence={entry.confidence} />
                <span className="ml-auto font-mono text-2xs text-slate-500">
                  {entry.path.join(" → ")}
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-2xs text-slate-500" title={entry.relations[0]?.evidence}>
                {entry.relations[0]?.evidence ?? "-"}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * 字段血缘与表依赖影响分析弹窗（只读）：
 * - 顶部搜索/筛选表，左侧表清单，右侧展示上游依赖、下游影响与字段级血缘关系；
 * - 点击表名触发 onJumpToTable 跳转表数据；Esc 或点击遮罩关闭。
 */
export function FieldLineageModal({
  connName,
  database,
  tables = [],
  graph: providedGraph,
  focusTable,
  onClose,
  onJumpToTable,
}: FieldLineageModalProps) {
  const [search, setSearch] = useState("");
  const [confidenceFilter, setConfidenceFilter] = useState<ConfidenceFilter>("all");
  const graph = useMemo(
    () => providedGraph ?? buildFieldLineage(tables),
    [providedGraph, tables],
  );
  const [selectedTable, setSelectedTable] = useState<string>(() => {
    const focusKey = focusTable ? keyOf(focusTable) : "";
    const matched = focusKey
      ? graph.nodes.find((n) => keyOf(n.table) === focusKey)
      : undefined;
    return matched?.table ?? graph.nodes[0]?.table ?? "";
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!focusTable) return;
    const matched = graph.nodes.find((n) => keyOf(n.table) === keyOf(focusTable));
    if (matched) setSelectedTable(matched.table);
  }, [focusTable, graph.nodes]);

  const filteredNodes = useMemo(() => {
    const kw = search.trim().toLowerCase();
    if (!kw) return graph.nodes;
    return graph.nodes.filter((n) => n.table.toLowerCase().includes(kw));
  }, [graph.nodes, search]);

  const filteredRelations = useMemo(
    () =>
      confidenceFilter === "all"
        ? graph.relations
        : graph.relations.filter((r) => r.confidence === confidenceFilter),
    [graph.relations, confidenceFilter],
  );

  const selectedKey = keyOf(selectedTable);
  const selectedNode = graph.nodes.find((n) => keyOf(n.table) === selectedKey);
  const impact = useMemo(
    () => buildTableImpact(selectedTable, filteredRelations),
    [selectedTable, filteredRelations],
  );
  const fieldRelations = useMemo(
    () =>
      filteredRelations.filter(
        (r) => keyOf(r.sourceTable) === selectedKey || keyOf(r.targetTable) === selectedKey,
      ),
    [filteredRelations, selectedKey],
  );

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="字段血缘与表依赖影响分析"
        className="flex h-[88vh] w-[94vw] max-w-[1400px] flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        {/* 顶栏：搜索与筛选 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <GitBranch className="h-4 w-4 shrink-0 text-accent" />
            <h3 className="shrink-0 text-sm font-semibold text-slate-100">
              字段血缘 / 表依赖影响分析
            </h3>
            <span className="truncate rounded bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {connName} / {database}
            </span>
            <span className="rounded bg-accent-soft px-2 py-0.5 font-mono text-2xs text-accent">
              {graph.nodes.length} 表 · {graph.relations.length} 关系
            </span>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                aria-label="搜索表名"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索表名..."
                className="w-44 rounded-lg border border-slate-700 bg-panel py-1 pl-6 pr-2 text-2xs text-slate-200 outline-none focus:border-accent"
              />
            </div>
            <button
              type="button"
              aria-label="关闭字段血缘弹窗"
              title="关闭"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* 左侧表清单 */}
          <aside className="w-52 shrink-0 overflow-y-auto border-r border-slate-800 bg-panel/40 p-2.5">
            <div className="mb-2 px-1 text-2xs font-semibold text-slate-400">
              数据表（{filteredNodes.length}）
            </div>
            {filteredNodes.length === 0 ? (
              <div className="px-1 py-2 text-2xs text-slate-500">无匹配数据表</div>
            ) : (
              <div className="space-y-1">
                {filteredNodes.map((node) => {
                  const active = keyOf(node.table) === selectedKey;
                  return (
                    <button
                      key={keyOf(node.table)}
                      type="button"
                      aria-label={`选择表 ${node.table}`}
                      onClick={() => setSelectedTable(node.table)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs ${
                        active
                          ? "bg-accent-soft text-accent"
                          : "text-slate-300 hover:bg-elevated hover:text-slate-100"
                      }`}
                    >
                      <span className="truncate font-mono">
                        {node.table}
                        {node.kind === "view" ? " · 视图" : ""}
                      </span>
                      <span className="shrink-0 text-2xs text-slate-500">
                        {node.columns.length} 列
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </aside>

          {/* 右侧依赖关系详情 */}
          <main className="min-w-0 flex-1 space-y-5 overflow-y-auto p-5">
            {!selectedNode ? (
              <div className="flex h-full items-center justify-center text-xs text-slate-500">
                暂无可分析的数据表结构
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Table2 className="h-4 w-4 text-accent" />
                    <h4 className="font-mono text-sm font-semibold text-slate-100">
                      {selectedNode.table}
                    </h4>
                    <span className="rounded bg-elevated px-1.5 py-0.5 text-2xs text-slate-400">
                      {selectedNode.columns.length} 字段
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(["all", ...LINEAGE_CONFIDENCE_ORDER] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={confidenceFilter === mode}
                        onClick={() => setConfidenceFilter(mode)}
                        className={`rounded-md border px-2 py-1 text-2xs ${
                          confidenceFilter === mode
                            ? "border-accent/50 bg-accent-soft font-semibold text-accent"
                            : "border-slate-700 bg-panel text-slate-400 hover:bg-elevated"
                        }`}
                      >
                        {mode === "all" ? "全部关系" : CONFIDENCE_META[mode].filter}
                      </button>
                    ))}
                    {onJumpToTable && (
                      <button
                        type="button"
                        aria-label={`跳转到 ${selectedNode.table} 表数据`}
                        onClick={() => onJumpToTable(selectedNode.table)}
                        className="rounded-md border border-accent/45 bg-accent-soft px-2 py-1 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg"
                      >
                        跳转到表数据
                      </button>
                    )}
                  </div>
                </div>

                {impact.hasCycle && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>检测到循环引用，影响传播已按表去重并终止递归。</span>
                  </div>
                )}

                <div className="grid gap-4 lg:grid-cols-2">
                  <ImpactList
                    title="上游依赖"
                    hint="本表引用了谁"
                    entries={impact.upstream}
                    onJumpToTable={onJumpToTable}
                    emptyText="本表未依赖其他表"
                  />
                  <ImpactList
                    title="下游影响"
                    hint="谁引用了本表（含传递依赖）"
                    entries={impact.downstream}
                    onJumpToTable={onJumpToTable}
                    emptyText="暂无表引用本表，修改或删除影响面较小"
                  />
                </div>

                <section aria-label="字段血缘关系">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <h4 className="text-xs font-semibold text-slate-200">字段血缘关系</h4>
                    <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-400">
                      {fieldRelations.length}
                    </span>
                    <span className="text-2xs text-slate-500">
                      来源列 → 目标列 · 证据按置信度区分：确定外键 / 视图 AST / 历史推测 / 同名推测
                    </span>
                  </div>
                  {fieldRelations.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-800 px-3.5 py-3 text-2xs text-slate-500">
                      当前筛选条件下暂无字段血缘关系
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-xl border border-slate-800">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead className="bg-elevated/80 text-2xs text-slate-300">
                          <tr>
                            <th className="border-b border-r border-slate-800 px-3 py-2">
                              来源列
                            </th>
                            <th className="w-6 border-b border-r border-slate-800" />
                            <th className="border-b border-r border-slate-800 px-3 py-2">
                              目标列
                            </th>
                            <th className="border-b border-r border-slate-800 px-3 py-2">类型</th>
                            <th className="border-b border-r border-slate-800 px-3 py-2">置信度</th>
                            <th className="border-b border-slate-800 px-3 py-2">证据来源</th>
                          </tr>
                        </thead>
                        <tbody className="font-mono">
                          {fieldRelations.map((rel) => (
                            <tr
                              key={rel.id}
                              className="border-b border-slate-800/70 hover:bg-elevated/35"
                            >
                              <td className="border-r border-slate-800/70 px-3 py-2">
                                <button
                                  type="button"
                                  aria-label={`查看 ${rel.sourceTable} 表数据`}
                                  onClick={() => onJumpToTable?.(rel.sourceTable)}
                                  title={`跳转到 ${rel.sourceTable} 表数据`}
                                  className="font-semibold text-slate-100 hover:text-accent hover:underline"
                                >
                                  {`${rel.sourceTable}.${rel.sourceColumn}`}
                                </button>
                              </td>
                              <td className="border-r border-slate-800/70 text-center text-slate-500">
                                <ArrowRight className="mx-auto h-3 w-3" />
                              </td>
                              <td className="border-r border-slate-800/70 px-3 py-2">
                                <button
                                  type="button"
                                  aria-label={`查看 ${rel.targetTable} 表数据`}
                                  onClick={() => onJumpToTable?.(rel.targetTable)}
                                  title={`跳转到 ${rel.targetTable} 表数据`}
                                  className="font-semibold text-sky-300 hover:text-accent hover:underline"
                                >
                                  {`${rel.targetTable}.${rel.targetColumn}`}
                                </button>
                              </td>
                              <td className="border-r border-slate-800/70 px-3 py-2 text-2xs text-accent">
                                {rel.sourceDataType || "?"} → {rel.targetDataType || "?"}
                              </td>
                              <td className="border-r border-slate-800/70 px-3 py-2 font-sans">
                                <ConfidenceBadge confidence={rel.confidence} />
                              </td>
                              <td
                                className="px-3 py-2 font-sans text-2xs text-slate-400"
                                title={rel.evidence}
                              >
                                {rel.evidence}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            )}
          </main>
        </div>
      </div>
    </ModalBackdrop>
  );
}
