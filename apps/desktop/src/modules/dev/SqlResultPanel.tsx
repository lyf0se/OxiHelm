import { AlertTriangle, Download, Gauge, Table2 } from "lucide-react";
import { ExplainPlanPanel } from "./ExplainPlanPanel";
import type { ExplainPanelState } from "./ExplainPlanPanel";
import { exportResultJson, formatCellValue, inferColumnType } from "./helpers";
import { exportTableCsv, exportTableMarkdown, exportTableTsv } from "./gridExport";
import { oxiBridge } from "../../lib/bridge";
import { MultiResultAndTxPanel } from "./MultiResultAndTxPanel";
import { ResultCompareLauncher } from "./ResultCompareLauncher";
import { useMultiResultWorkspaceOpen } from "./multiResultWorkspace";
import { multiResultToEntries, summarizeSqlText } from "./nativeMultiResults";
import { useEffect, useRef, useState } from "react";
import type { DbMultiQueryResult } from "../../types/multiQuery";
import type { DbPreferences } from "../../lib/theme";
import type {
  ConnectionKind,
  DbQueryResult,
  EnvironmentTag,
} from "../../types/oxihelm";

/** 虚拟滚动固定行高（px）。 */
const VIRTUAL_ROW_HEIGHT = 34;
/** 可视区上下缓冲行数。 */
const VIRTUAL_OVERSCAN = 12;
/** 无法测量容器高度时的兜底视口高度（px，jsdom / 首帧）。 */
const VIRTUAL_VIEWPORT_FALLBACK_HEIGHT = 460;
/** 粘性表头近似高度（px），用于保守估算可视起始行。 */
const VIRTUAL_HEADER_HEIGHT = 36;

/** 单条语句对应的查询结果条目（用于多语句多结果集切换）。 */
export interface SqlResultEntry {
  id: string;
  sql: string;
  result: DbQueryResult;
  /** 多结果标签上的简短摘要（缺省时按 SQL 压缩截取）。 */
  summary?: string;
  /** 原生多结果/事务内结果来源标记（此类条目不可重跑 SQL 导出 Excel）。 */
  source?: "multi" | "tx";
}

/**
 * 查询结果区：多结果集 Tab 切换、EXPLAIN 执行计划视图切换、执行摘要、结果表格与 CSV/JSON 导出。
 */
export interface SqlResultPanelProps {
  dbPrefs: DbPreferences;
  results: SqlResultEntry[];
  activeResultIndex: number;
  onSelectResultIndex: (idx: number) => void;
  activeView?: "results" | "explain";
  onChangeView?: (view: "results" | "explain") => void;
  explainState?: ExplainPanelState | null;
  onRequestAiOptimizeExplain?: () => Promise<void>;
  onCopyText?: (text: string, label: string) => Promise<void>;
  onApplyExplainSql?: (sql: string) => void;
  onOpenExplainSqlInNewTab?: (sql: string) => void;
  onCloseExplain?: () => void;
  connectionId?: string;
  database?: string;
  /** 真实连接环境标签与名称（透传给多结果/事务面板风控确认上下文）。 */
  connectionEnv?: EnvironmentTag;
  connectionName?: string;
  connectionKind?: ConnectionKind;
  /** 连接是否只读（透传给多结果/事务面板禁用开启事务）。 */
  connectionReadOnly?: boolean;
  /** 结果区作用域键（连接 + 查询标签）：原生多结果按标签隔离，避免跨标签串结果。 */
  resultScopeKey?: string;
  onNotify?: (message: string) => void;
}

export function SqlResultPanel({
  dbPrefs,
  results,
  activeResultIndex,
  onSelectResultIndex,
  activeView = "results",
  onChangeView,
  explainState,
  onRequestAiOptimizeExplain,
  onCopyText,
  onApplyExplainSql,
  onOpenExplainSqlInNewTab,
  onCloseExplain,
  connectionId,
  database,
  connectionEnv,
  connectionName,
  connectionKind,
  connectionReadOnly = false,
  resultScopeKey,
  onNotify,
}: SqlResultPanelProps) {
  const [exportingExcel, setExportingExcel] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  // 原生多结果 / 事务内结果按结果区作用域（连接+标签）隔离存储，与 split 多结果统一进入同一组标签页
  const [nativeByScope, setNativeByScope] = useState<
    Record<string, { entries: SqlResultEntry[]; activeId: string | null; resultsSig: string }>
  >({});
  const nativeSeqRef = useRef(1);
  const multiWorkspaceOpen = useMultiResultWorkspaceOpen();
  const scopeKey = resultScopeKey ?? connectionId ?? "default";
  const resultsSig = results.map((entry) => entry.id).join("|");
  const scopeNative = nativeByScope[scopeKey];
  const nativeEntries =
    scopeNative && scopeNative.resultsSig === resultsSig ? scopeNative.entries : [];
  const nativeActiveId = nativeEntries.length > 0 ? (scopeNative?.activeId ?? null) : null;
  const mergedEntries = nativeEntries.length > 0 ? [...results, ...nativeEntries] : results;
  const nativeActiveIdx = nativeActiveId
    ? mergedEntries.findIndex((entry) => entry.id === nativeActiveId)
    : -1;
  const safeIdx =
    nativeActiveIdx >= 0
      ? nativeActiveIdx
      : mergedEntries.length > 0
        ? Math.min(Math.max(0, activeResultIndex), mergedEntries.length - 1)
        : 0;
  const activeEntry = mergedEntries[safeIdx] ?? null;
  const queryResult = activeEntry?.result ?? null;
  const hasExplain = Boolean(
    explainState && (explainState.loading || explainState.result || explainState.error),
  );
  const showingExplain = activeView === "explain" && hasExplain && explainState;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(VIRTUAL_VIEWPORT_FALLBACK_HEIGHT);
  const totalRows = queryResult?.rows.length ?? 0;
  const startIndex = Math.max(0, Math.min(totalRows, Math.floor(Math.max(0, scrollTop - VIRTUAL_HEADER_HEIGHT) / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN));
  const endIndex = Math.max(startIndex, Math.min(totalRows, Math.ceil((scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN));
  const visibleRows = queryResult?.rows.slice(startIndex, endIndex) ?? [];
  const topSpacerHeight = startIndex * VIRTUAL_ROW_HEIGHT;
  const bottomSpacerHeight = (totalRows - endIndex) * VIRTUAL_ROW_HEIGHT;

  // 视口高度跟随父容器自适应，避免小屏底部裁切或大屏底部留白
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => { if (el.clientHeight > 0) setViewportHeight(el.clientHeight); };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [totalRows]);

  // 切换结果集或行数收缩时重置/夹紧滚动位置，保证虚拟窗口对应当前结果集。
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setScrollTop(0);
  }, [activeEntry?.id, safeIdx]);

  useEffect(() => {
    const maxScroll = Math.max(0, VIRTUAL_HEADER_HEIGHT + totalRows * VIRTUAL_ROW_HEIGHT - viewportHeight);
    if (scrollTop > maxScroll) {
      if (scrollRef.current) scrollRef.current.scrollTop = maxScroll;
      setScrollTop(maxScroll);
    }
  }, [totalRows, scrollTop, viewportHeight]);

  // 当前作用域收到新的常规查询结果（结果 ID 签名变化）时清空该作用域旧的原生多结果，避免标签混杂
  useEffect(() => {
    setNativeByScope((prev) => {
      const cur = prev[scopeKey];
      if (!cur || cur.resultsSig === resultsSig) return prev;
      const next = { ...prev };
      delete next[scopeKey];
      return next;
    });
  }, [scopeKey, resultsSig]);

  /** 接收原生多结果 / 事务内执行结果，并转换为统一多结果标签条目（归属当前标签作用域）。 */
  const handleNativeMultiResult = (
    res: DbMultiQueryResult,
    meta: { source: "multi" | "tx"; sql: string },
  ) => {
    const entries = multiResultToEntries(res, { ...meta, seq: nativeSeqRef.current++ });
    setNativeByScope((prev) => ({
      ...prev,
      [scopeKey]: { entries, activeId: entries[0]?.id ?? null, resultsSig },
    }));
  };

  const selectMergedResult = (idx: number, entry: SqlResultEntry) => {
    if (idx < results.length) {
      setNativeByScope((prev) =>
        prev[scopeKey] ? { ...prev, [scopeKey]: { ...prev[scopeKey], activeId: null } } : prev,
      );
      onSelectResultIndex(idx);
    } else {
      setNativeByScope((prev) =>
        prev[scopeKey] ? { ...prev, [scopeKey]: { ...prev[scopeKey], activeId: entry.id } } : prev,
      );
    }
  };

  const handleExportExcel = async () => {
    if (!connectionId || !queryResult || !activeEntry?.sql || activeEntry.source) return;
    setExportError(null);
    setExportNotice(null);
    setExportingExcel(true);
    try {
      const savePath = await oxiBridge.pickSaveFile({
        title: "导出查询结果到 Excel",
        defaultName: `query_result_${Date.now()}.xlsx`,
        filterName: "Excel 工作簿",
        filterSpec: "*.xlsx",
      });
      if (!savePath) return;
      // 走后端独立导出通道（不复用 2000 行预览截断），maxRows 为空时由后端按 100 万行上限钳制
      const res = await oxiBridge.dbExportExcel({
        connectionId,
        database: database ?? null,
        sql: activeEntry.sql,
        filePath: savePath,
        maxRows: null,
      });
      if (res.truncated) {
        setExportNotice(res.message);
      }
      onNotify?.(res.message || `已导出 ${res.rowCount} 行到 Excel`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const text = `导出 Excel 失败：${msg}`;
      setExportError(text);
      onNotify?.(text);
    } finally {
      setExportingExcel(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {hasExplain && onChangeView && (
        <div
          role="tablist"
          aria-label="结果区视图切换"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-surface/75 px-3 py-1 text-2xs"
        >
          <div className="flex items-center gap-1">
            <button
              type="button"
              role="tab"
              aria-selected={!showingExplain}
              onClick={() => onChangeView("results")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                !showingExplain
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              <Table2 className="h-3 w-3" />
              <span>查询结果</span>
              {mergedEntries.length > 0 && (
                <span className="font-mono text-2xs tabular-nums opacity-75">({mergedEntries.length})</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={Boolean(showingExplain)}
              onClick={() => onChangeView("explain")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                showingExplain
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              <Gauge className="h-3 w-3" />
              <span>执行计划 (EXPLAIN)</span>
              {explainState?.result?.hasFullTableScan && (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-red-500/20 px-1.5 py-0.5 text-2xs font-semibold text-red-300">
                  <AlertTriangle className="h-2.5 w-2.5" />
                  全表扫描
                </span>
              )}
            </button>
          </div>
        </div>
      )}

      {showingExplain ? (
        <ExplainPlanPanel
          state={explainState}
          onRequestAiOptimize={
            onRequestAiOptimizeExplain ?? (async () => {})
          }
          onCopyText={onCopyText ?? (async () => {})}
          onApplySqlToEditor={onApplyExplainSql ?? (() => {})}
          onOpenSqlInNewTab={onOpenExplainSqlInNewTab ?? (() => {})}
          onClose={onCloseExplain}
        />
      ) : (
        <>
          {connectionId && connectionEnv && connectionName && (
            <MultiResultAndTxPanel
              key={connectionId}
              connectionId={connectionId}
              database={database}
              defaultSql={activeEntry?.sql ?? ""}
              connectionEnv={connectionEnv}
              connectionName={connectionName}
              connectionKind={connectionKind}
              readOnly={connectionReadOnly}
              onNotify={onNotify}
              open={multiWorkspaceOpen}
              hideToggle
              onMultiResult={handleNativeMultiResult}
            />
          )}
          {mergedEntries.length > 1 && (
        <div
          role="tablist"
          aria-label="多结果集切换"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-surface/60 px-3 py-1 text-2xs"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {mergedEntries.map((entry, idx) => {
              const active = idx === safeIdx;
              const summary =
                entry.result.columns.length > 0
                  ? `${entry.result.rows.length} 行`
                  : `影响 ${entry.result.affectedRows}`;
              const statementSummary = entry.summary || summarizeSqlText(entry.sql);
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={entry.sql}
                  onClick={() => selectMergedResult(idx, entry)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                    active
                      ? "bg-accent-soft text-accent"
                      : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                  }`}
                >
                  <span>结果 {idx + 1}</span>
                  {statementSummary && (
                    <span className="max-w-40 truncate font-mono text-2xs opacity-70">
                      {statementSummary}
                    </span>
                  )}
                  <span className="font-mono text-2xs tabular-nums opacity-75">
                    {summary} · {entry.result.elapsedMs}ms
                  </span>
                </button>
              );
            })}
          </div>
          <ResultCompareLauncher entries={mergedEntries} inline />
        </div>
      )}

      {queryResult ? (
        <>
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-elevated/40 px-4 py-1.5 text-2xs text-slate-400">
            <span className="inline-flex min-w-0 items-center gap-2">
              <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="truncate tabular-nums">
                {queryResult.message} · 耗时 {queryResult.elapsedMs} ms
                {queryResult.affectedRows > 0
                  ? ` · 影响 ${queryResult.affectedRows} 行`
                  : ""}
              </span>
            </span>
            {queryResult.columns.length > 0 && (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  title="导出 CSV（已启用电子表格公式注入防护）"
                  onClick={() => exportTableCsv(queryResult, `oxihelm_query_${safeIdx + 1}`)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  CSV
                </button>
                <button
                  type="button"
                  title="导出 TSV（已启用电子表格公式注入防护）"
                  onClick={() => exportTableTsv(queryResult, `oxihelm_query_${safeIdx + 1}`)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  TSV
                </button>
                <button
                  type="button"
                  title="导出 Markdown 表格"
                  onClick={() => exportTableMarkdown(queryResult, `oxihelm_query_${safeIdx + 1}`)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  Markdown
                </button>
                <button
                  type="button"
                  onClick={() => exportResultJson(queryResult, `oxihelm_query_${safeIdx + 1}`)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  JSON
                </button>
                {connectionId && activeEntry?.sql && (
                  <button
                    type="button"
                    disabled={exportingExcel || Boolean(activeEntry.source)}
                    title={
                      activeEntry.source
                        ? "原生多结果/事务结果暂不支持 Excel 导出（会重跑整段多语句 SQL 且丢失事务快照），请使用 CSV / TSV / Markdown"
                        : "导出当前结果集到 Excel (.xlsx，独立通道不受预览 2000 行截断)"
                    }
                    onClick={() => void handleExportExcel()}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" />
                    {exportingExcel ? "导出中..." : "导出 Excel"}
                  </button>
                )}
              </div>
            )}
          </div>
          {exportError && (
            <div role="alert" className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1 text-2xs text-red-300">
              {exportError}
            </div>
          )}
          {exportNotice && (
            <div role="status" className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-4 py-1 text-2xs text-amber-300">
              {exportNotice}
            </div>
          )}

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
                      <td className="px-4 py-3 font-mono font-semibold tabular-nums text-slate-100">
                        {queryResult.affectedRows}
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-400">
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
            <div
              ref={scrollRef}
              data-virtual-scroll="sql-result"
              onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
              className="min-h-0 flex-1 overflow-auto"
              style={{ minHeight: 140 }}
            >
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
                              <span className="rounded bg-panel px-1 py-0.5 text-2xs font-normal text-slate-500">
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
                  {topSpacerHeight > 0 && (
                    <tr data-virtual-spacer="top">
                      <td
                        colSpan={queryResult.columns.length + 1}
                        style={{ height: topSpacerHeight }}
                        className="border-0 p-0"
                      />
                    </tr>
                  )}
                  {visibleRows.map((row, offset) => {
                    const rIdx = startIndex + offset;
                    return (
                      <tr
                        key={rIdx}
                        data-row-index={rIdx}
                        style={{ height: VIRTUAL_ROW_HEIGHT }}
                        className="border-b border-slate-800/70 transition hover:bg-accent-soft/35"
                      >
                        <td className="border-r border-slate-800/70 bg-elevated/30 px-2 py-1.5 text-center text-2xs tabular-nums text-slate-500">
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
                    );
                  })}
                  {bottomSpacerHeight > 0 && (
                    <tr data-virtual-spacer="bottom">
                      <td
                        colSpan={queryResult.columns.length + 1}
                        style={{ height: bottomSpacerHeight }}
                        className="border-0 p-0"
                      />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-slate-500">
          <span>执行查询后，结果将显示在这里（上限 2000 行）</span>
          <span className="inline-flex flex-wrap items-center justify-center gap-1.5 text-2xs text-slate-500">
            <kbd className="rounded border border-slate-800 bg-elevated px-1.5 py-0.5 font-mono text-2xs">Ctrl+Enter</kbd>
            <span>执行当前语句</span>
            <span className="text-slate-700">·</span>
            <kbd className="rounded border border-slate-800 bg-elevated px-1.5 py-0.5 font-mono text-2xs">Ctrl+Shift+Enter</kbd>
            <span>执行全部</span>
          </span>
        </div>
      )}
        </>
      )}
    </div>
  );
}
