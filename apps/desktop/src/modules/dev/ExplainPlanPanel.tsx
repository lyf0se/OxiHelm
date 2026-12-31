import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Gauge,
  GitBranch,
  Layers,
  Loader2,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AiSuggestedAction,
  DbExplainNode,
  DbExplainResult,
  DbTableStructure,
} from "../../types/oxihelm";

/** 单连接下的 EXPLAIN 执行计划与 AI 优化建议状态。 */
export interface ExplainPanelState {
  loading: boolean;
  sourceSql: string;
  result: DbExplainResult | null;
  error: string | null;
  aiLoading: boolean;
  aiReply: string | null;
  aiSuggestions: ExplainSqlSuggestion[];
  aiError: string | null;
  inspectedTables: string[];
}

/** 从 AI 优化回复中提取出的可执行 SQL 建议条目（建索引或查询改写）。 */
export interface ExplainSqlSuggestion {
  title: string;
  sql: string;
}

/** 从 AI 回复文本和结构化 actions 中去重提取 SQL 代码块（优先展示 CREATE INDEX / 改写 SQL）。 */
export function extractSqlSuggestionsFromAiReply(
  replyText: string,
  actions?: AiSuggestedAction[],
): ExplainSqlSuggestion[] {
  const seen = new Set<string>();
  const items: ExplainSqlSuggestion[] = [];

  const pushUnique = (sqlRaw: string, titleHint?: string) => {
    const sql = sqlRaw.trim();
    if (!sql) return;
    const norm = sql.replace(/\s+/g, " ").toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    const upper = sql.toUpperCase();
    const title =
      titleHint?.trim() ||
      (upper.startsWith("CREATE ") || upper.includes("ADD INDEX")
        ? "索引优化语句"
        : upper.startsWith("SELECT ") || upper.startsWith("WITH ")
          ? "改写查询语句"
          : "建议 SQL");
    items.push({ title, sql });
  };

  if (actions) {
    for (const act of actions) {
      if (act.domain === "sql" && act.command.trim()) {
        pushUnique(act.command);
      }
    }
  }

  const fenceRegex = /```(?:sql|mysql|postgres|postgresql|sqlite)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = fenceRegex.exec(replyText);
  while (match !== null) {
    const block = match[1]?.trim() ?? "";
    if (block) {
      pushUnique(block);
    }
    match = fenceRegex.exec(replyText);
  }

  return items;
}

/** 构造发送给 AI 助手的 EXPLAIN + 表索引结构优化提示词。 */
export function buildExplainAiPrompt(params: {
  engine: string;
  sourceSql: string;
  explain: DbExplainResult;
  structures: DbTableStructure[];
}): { prompt: string; extraContext: string } {
  const { engine, sourceSql, explain, structures } = params;

  const warningText =
    explain.warnings.length > 0
      ? explain.warnings.map((w, i) => `${i + 1}. ${w}`).join("\n")
      : "暂无显式静态告警，请从索引覆盖度、回表与排序成本角度进一步审查。";

  const schemaBlocks = structures.map((st) => {
    const cols = st.columns
      .map(
        (c) =>
          `  - ${c.name} ${c.dataType}${c.isPrimaryKey ? " [PK]" : ""}${c.nullable ? "" : " NOT NULL"}`,
      )
      .join("\n");
    const idxs =
      st.indexes && st.indexes.length > 0
        ? st.indexes
            .map(
              (idx) =>
                `  - ${idx.name} (${idx.columns.join(", ")})` +
                `${idx.isPrimary ? " [PRIMARY]" : idx.isUnique ? " [UNIQUE]" : ""}` +
                `${idx.indexType ? ` [${idx.indexType}]` : ""}`,
            )
            .join("\n")
        : "  - （无二级索引或未读取到索引元数据）";
    return `表 \`${st.database}.${st.table}\`\n字段:\n${cols}\n现有索引:\n${idxs}`;
  });

  const rawClipped =
    explain.rawPlan.length > 4500
      ? `${explain.rawPlan.slice(0, 4500)}\n...（已截断，完整计划见上文）`
      : explain.rawPlan;

  const prompt = [
    `请作为资深 ${engine.toUpperCase()} DBA 诊断以下 SQL 的 EXPLAIN 执行计划，并给出具体可落地的优化方案：`,
    "1. 指出核心性能瓶颈（全表扫描、索引失效、回表、文件排序、临时表等）；",
    "2. 结合现有索引，给出最合理的建索引 DDL（使用 ```sql 代码块）；",
    "3. 如 SQL 写法本身导致无法走索引（如函数包裹列、隐式转换、SELECT * 等），给出改写后的 SQL（使用 ```sql 代码块）。",
    "",
    "【原始 SQL】",
    "```sql",
    sourceSql.trim(),
    "```",
    "",
    `【系统检测到的告警】\n${warningText}`,
    "",
    `【执行计划原始输出 (${explain.executedSql})】`,
    "```json",
    rawClipped,
    "```",
  ].join("\n");

  const extraContext =
    schemaBlocks.length > 0
      ? `涉及表字段与现有索引结构：\n\n${schemaBlocks.join("\n\n")}`
      : `涉及表：${explain.involvedTables.join(", ") || "未解析"}`;

  return { prompt, extraContext };
}

function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return n.toLocaleString("zh-CN");
}

function formatCost(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return n >= 1000 ? n.toLocaleString("zh-CN", { maximumFractionDigits: 1 }) : n.toFixed(2);
}

interface ExplainTreeCardProps {
  node: DbExplainNode;
  depth: number;
  collapsedIds: Record<string, boolean>;
  onToggleCollapse: (id: string) => void;
}

function ExplainTreeCard({
  node,
  depth,
  collapsedIds,
  onToggleCollapse,
}: ExplainTreeCardProps) {
  const hasChildren = node.children.length > 0;
  const collapsed = Boolean(collapsedIds[node.id]);
  const isDanger = node.isFullTableScan || node.isHighRows;
  const hasSoftWarning = !isDanger && node.warnings.length > 0;

  const cardTone = isDanger
    ? "border-red-500/50 bg-red-500/[0.07]"
    : hasSoftWarning
      ? "border-amber-500/45 bg-amber-500/[0.06]"
      : node.indexName
        ? "border-emerald-500/30 bg-panel"
        : "border-slate-800 bg-panel";

  const opTone = node.isFullTableScan
    ? "border-red-500/50 bg-red-500/20 text-red-300"
    : node.isHighRows
      ? "border-red-500/40 bg-red-500/15 text-red-300"
      : node.indexName
        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
        : "border-slate-700 bg-elevated text-slate-200";

  return (
    <div className={depth > 0 ? "relative ml-5 mt-2 pl-3.5" : "mt-2 first:mt-0"}>
      {depth > 0 && (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-2 bottom-2 left-0 w-px bg-slate-700/80"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-5 h-px w-3.5 bg-slate-700/80"
          />
        </>
      )}

      <div className={`rounded-xl border p-3 transition ${cardTone}`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {hasChildren ? (
              <button
                type="button"
                aria-label={collapsed ? `展开 ${node.title}` : `收起 ${node.title}`}
                onClick={() => onToggleCollapse(node.id)}
                className="mt-0.5 rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                {collapsed ? (
                  <ChevronRight className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            ) : (
              <GitBranch className="mt-1 h-3.5 w-3.5 shrink-0 text-slate-500" />
            )}

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${opTone}`}
                >
                  {node.operation}
                </span>
                <span className="truncate text-xs font-semibold text-slate-100">
                  {node.title}
                </span>
                {node.isFullTableScan && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-red-500/50 bg-red-500/20 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                    <AlertTriangle className="h-2.5 w-2.5" />
                    全表扫描
                  </span>
                )}
                {node.isHighRows && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-red-500/45 bg-red-500/15 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                    <AlertTriangle className="h-2.5 w-2.5" />
                    高估行数
                  </span>
                )}
              </div>

              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-slate-400">
                {node.tableName && (
                  <span className="inline-flex items-center gap-1 font-mono">
                    <Database className="h-3 w-3 text-slate-500" />
                    <span>表：</span>
                    <strong className="font-semibold text-slate-200">{node.tableName}</strong>
                  </span>
                )}
                {node.indexName ? (
                  <span className="inline-flex items-center gap-1 font-mono text-emerald-300">
                    <span>命中索引：</span>
                    <strong>{node.indexName}</strong>
                  </span>
                ) : node.tableName && node.isFullTableScan ? (
                  <span className="font-mono text-red-400">未命中索引</span>
                ) : null}
                {node.filteredPct !== null && node.filteredPct !== undefined && (
                  <span className="font-mono">过滤率 {node.filteredPct.toFixed(1)}%</span>
                )}
                {node.possibleKeys.length > 0 && (
                  <span className="font-mono text-slate-500">
                    候选索引：{node.possibleKeys.join(", ")}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 右侧估算指标徽章 */}
          <div className="flex shrink-0 items-center gap-2 font-mono text-2xs">
            {node.estimatedRows !== null && node.estimatedRows !== undefined && (
              <div
                className={`rounded-lg border px-2 py-1 text-right ${
                  node.isHighRows
                    ? "border-red-500/50 bg-red-500/15 text-red-300"
                    : "border-slate-800 bg-elevated/70 text-slate-300"
                }`}
              >
                <div className="text-[9px] uppercase text-slate-500">估算行数</div>
                <div className="font-bold">{formatNumber(node.estimatedRows)}</div>
              </div>
            )}
            {node.estimatedCost !== null && node.estimatedCost !== undefined && (
              <div className="rounded-lg border border-slate-800 bg-elevated/70 px-2 py-1 text-right text-slate-300">
                <div className="text-[9px] uppercase text-slate-500">估算代价</div>
                <div className="font-bold">{formatCost(node.estimatedCost)}</div>
              </div>
            )}
          </div>
        </div>

        {/* 过滤条件与附加标签 */}
        {node.filterCondition && (
          <div className="mt-2 rounded-lg border border-slate-800/80 bg-code/70 px-2.5 py-1.5 font-mono text-2xs text-slate-300">
            <span className="mr-1.5 text-slate-500">条件:</span>
            <span className="break-all">{node.filterCondition}</span>
          </div>
        )}

        {node.extra.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {node.extra.map((tag, idx) => {
              const isWarnTag =
                tag.includes("filesort") ||
                tag.includes("temporary") ||
                tag.includes("TEMP B-TREE") ||
                tag.includes("AUTOMATIC");
              const isGoodTag = tag.includes("覆盖索引") || tag.includes("Using index");
              return (
                <span
                  key={`${node.id}-ex-${idx}`}
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                    isWarnTag
                      ? "border-amber-500/45 bg-amber-500/15 text-amber-300"
                      : isGoodTag
                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-700/80 bg-elevated text-slate-400"
                  }`}
                >
                  {tag}
                </span>
              );
            })}
          </div>
        )}

        {node.warnings.length > 0 && (
          <div className="mt-2 space-y-1">
            {node.warnings.map((w, idx) => (
              <div
                key={`${node.id}-w-${idx}`}
                className="flex items-start gap-1.5 text-2xs text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-red-400" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <ExplainTreeCard
              key={child.id}
              node={child}
              depth={depth + 1}
              collapsedIds={collapsedIds}
              onToggleCollapse={onToggleCollapse}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface ExplainPlanPanelProps {
  state: ExplainPanelState;
  onRequestAiOptimize: () => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
  onApplySqlToEditor: (sql: string) => void;
  onOpenSqlInNewTab: (sql: string) => void;
  onClose?: () => void;
}

/**
 * EXPLAIN 执行计划可视化与 AI 索引优化建议面板。
 */
export function ExplainPlanPanel({
  state,
  onRequestAiOptimize,
  onCopyText,
  onApplySqlToEditor,
  onOpenSqlInNewTab,
  onClose,
}: ExplainPlanPanelProps) {
  const [viewMode, setViewMode] = useState<"tree" | "raw">("tree");
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [aiExpanded, setAiExpanded] = useState(true);

  const result = state.result;
  const nodeCount = useMemo(() => {
    const count = (nodes: DbExplainNode[]): number =>
      nodes.reduce((sum, n) => sum + 1 + count(n.children), 0);
    return result ? count(result.nodes) : 0;
  }, [result]);

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  if (state.loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-slate-400">
        <Loader2 className="h-5 w-5 animate-spin text-accent" />
        <span>正在分析 SQL 执行计划（EXPLAIN）...</span>
      </div>
    );
  }

  if (state.error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="inline-flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
          <span className="max-w-xl break-words text-left">{state.error}</span>
        </div>
      </div>
    );
  }

  if (!result) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-slate-500">
        点击工具栏「执行计划」即可可视化查看当前查询的 EXPLAIN 树并获取 AI 索引建议
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部诊断摘要栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/45 px-4 py-2 text-2xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono font-semibold uppercase text-accent">
            <Gauge className="h-3 w-3" />
            {result.engine}
          </span>

          {result.hasFullTableScan ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-red-500/50 bg-red-500/15 px-2.5 py-0.5 font-semibold text-red-300">
              <AlertTriangle className="h-3 w-3" />
              检测到全表扫描
            </span>
          ) : result.hasHighRows ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/50 bg-amber-500/15 px-2.5 py-0.5 font-semibold text-amber-300">
              <AlertTriangle className="h-3 w-3" />
              估算行数偏高
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              未见全表扫描
            </span>
          )}

          <span className="font-mono text-slate-400">
            节点 {nodeCount} · 耗时 {result.elapsedMs} ms
          </span>
          {result.estimatedRows !== null && result.estimatedRows !== undefined && (
            <span
              className={`font-mono ${
                result.hasHighRows ? "font-semibold text-red-300" : "text-slate-400"
              }`}
            >
              最大估算行 {formatNumber(result.estimatedRows)}
            </span>
          )}
          {result.totalCost !== null && result.totalCost !== undefined && (
            <span className="font-mono text-slate-400">
              总代价 {formatCost(result.totalCost)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-700 bg-panel">
            <button
              type="button"
              onClick={() => setViewMode("tree")}
              className={`inline-flex items-center gap-1 px-2 py-1 text-2xs font-medium ${
                viewMode === "tree"
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Layers className="h-3 w-3" />
              可视化树
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`inline-flex items-center gap-1 border-l border-slate-700 px-2 py-1 text-2xs font-medium ${
                viewMode === "raw"
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Code2 className="h-3 w-3" />
              原始输出
            </button>
          </div>

          <button
            type="button"
            disabled={state.aiLoading}
            onClick={() => {
              setAiExpanded(true);
              void onRequestAiOptimize();
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent-soft px-2.5 py-1 text-2xs font-semibold text-accent transition hover:bg-accent hover:text-accent-fg disabled:opacity-50"
          >
            {state.aiLoading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Sparkles className="h-3 w-3" />
            )}
            <span>{state.aiLoading ? "AI 分析中..." : "AI 优化建议"}</span>
          </button>

          <button
            type="button"
            title="复制原始 EXPLAIN 输出"
            onClick={() => void onCopyText(result.rawPlan, "EXPLAIN 原始输出")}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated"
          >
            <Copy className="h-3 w-3" />
            复制
          </button>

          {onClose && (
            <button
              type="button"
              title="关闭执行计划"
              onClick={onClose}
              className="rounded-md p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 主滚动区域 */}
      <div className="flex-1 space-y-3 overflow-auto p-4">
        {/* AI 优化建议结果卡片 */}
        {(state.aiLoading || state.aiReply || state.aiError) && (
          <div className="rounded-xl border border-accent/40 bg-accent-soft/20 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setAiExpanded((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent"
              >
                {aiExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <Sparkles className="h-3.5 w-3.5" />
                <span>AI 索引与查询优化建议</span>
                {state.inspectedTables.length > 0 && (
                  <span className="rounded bg-panel/80 px-1.5 py-0.5 font-mono text-[10px] font-normal text-slate-400">
                    已附带表结构：{state.inspectedTables.join(", ")}
                  </span>
                )}
              </button>
              {state.aiReply && (
                <button
                  type="button"
                  onClick={() => void onCopyText(state.aiReply ?? "", "AI 优化建议")}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                >
                  <Copy className="h-3 w-3" />
                  复制全文
                </button>
              )}
            </div>

            {aiExpanded && (
              <div className="mt-2.5 space-y-3">
                {state.aiLoading && (
                  <div className="flex items-center gap-2 text-xs text-slate-300">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                    <span>正在读取涉及表的索引元数据并请求 AI 诊断...</span>
                  </div>
                )}

                {state.aiError && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                    AI 优化分析失败：{state.aiError}
                  </div>
                )}

                {state.aiSuggestions.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-2xs font-semibold text-slate-300">
                      可操作 SQL 建议（执行前均会经过本地风控弹窗确认）：
                    </div>
                    {state.aiSuggestions.map((item, idx) => (
                      <div
                        key={`sug-${idx}`}
                        className="rounded-lg border border-slate-800 bg-code/85 p-2.5"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="text-2xs font-semibold text-accent">
                            {item.title} #{idx + 1}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void onCopyText(item.sql, item.title)}
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                            >
                              <Copy className="h-3 w-3" />
                              复制
                            </button>
                            <button
                              type="button"
                              onClick={() => onApplySqlToEditor(item.sql)}
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-200 hover:bg-elevated"
                            >
                              填入当前编辑器
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenSqlInNewTab(item.sql)}
                              className="inline-flex items-center gap-1 rounded border border-accent/45 bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg"
                            >
                              <Plus className="h-3 w-3" />
                              新标签打开
                            </button>
                          </div>
                        </div>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-2xs text-slate-100">
                          {item.sql}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}

                {state.aiReply && (
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-panel/80 p-3 font-sans text-xs leading-relaxed text-slate-200">
                    {state.aiReply}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        {/* 汇总告警卡片 */}
        {result.warnings.length > 0 && (
          <div className="rounded-xl border border-red-500/35 bg-red-500/[0.06] px-3.5 py-2.5">
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-red-300">
              <AlertTriangle className="h-3.5 w-3.5 text-red-400" />
              <span>发现 {result.warnings.length} 项性能风险</span>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-2xs text-red-200/90">
              {result.warnings.map((w, idx) => (
                <li key={`sum-w-${idx}`}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {/* 树视图或原始 JSON/文本输出 */}
        {viewMode === "tree" ? (
          <div>
            {result.nodes.length === 0 ? (
              <div className="rounded-xl border border-slate-800 p-4 text-center text-xs text-slate-500">
                执行计划未包含可渲染节点，请切换到「原始输出」查看。
              </div>
            ) : (
              result.nodes.map((node) => (
                <ExplainTreeCard
                  key={node.id}
                  node={node}
                  depth={0}
                  collapsedIds={collapsedIds}
                  onToggleCollapse={toggleCollapse}
                />
              ))
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-slate-800 bg-code p-3.5">
            <div className="mb-2 font-mono text-2xs text-slate-400">
              执行语句：{result.executedSql}
            </div>
            <pre className="overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-slate-200">
              {result.rawPlan}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
