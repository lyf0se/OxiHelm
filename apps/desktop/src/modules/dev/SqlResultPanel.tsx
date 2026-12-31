import { AlertTriangle, Download, Gauge, Table2 } from "lucide-react";
import { ExplainPlanPanel } from "./ExplainPlanPanel";
import type { ExplainPanelState } from "./ExplainPlanPanel";
import { exportResultCsv, exportResultJson, formatCellValue, inferColumnType } from "./helpers";
import { oxiBridge } from "../../lib/bridge";
import { MultiResultAndTxPanel } from "./MultiResultAndTxPanel";
import { useEffect, useRef, useState } from "react";
import type { DbPreferences } from "../../lib/theme";
import type { DbQueryResult } from "../../types/oxihelm";

/** 虚拟滚动固定行高（px）。 */
const VIRTUAL_ROW_HEIGHT = 34;
/** 可视区上下缓冲行数。 */
const VIRTUAL_OVERSCAN = 12;
/** 固定高度滚动视口（px）。 */
const VIRTUAL_VIEWPORT_HEIGHT = 460;
/** 粘性表头近似高度（px），用于保守估算可视起始行。 */
const VIRTUAL_HEADER_HEIGHT = 36;

/** 单条语句对应的查询结果条目（用于多语句多结果集切换）。 */
export interface SqlResultEntry {
  id: string;
  sql: string;
  result: DbQueryResult;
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
}: SqlResultPanelProps) {
  const [exportingExcel, setExportingExcel] = useState(false);
  const safeIdx =
    results.length > 0 ? Math.min(Math.max(0, activeResultIndex), results.length - 1) : 0;
  const activeEntry = results[safeIdx] ?? null;
  const queryResult = activeEntry?.result ?? null;
  const hasExplain = Boolean(
    explainState && (explainState.loading || explainState.result || explainState.error),
  );
  const showingExplain = activeView === "explain" && hasExplain && explainState;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const totalRows = queryResult?.rows.length ?? 0;
  const startIndex = Math.max(
    0,
    Math.min(
      totalRows,
      Math.floor(Math.max(0, scrollTop - VIRTUAL_HEADER_HEIGHT) / VIRTUAL_ROW_HEIGHT) -
        VIRTUAL_OVERSCAN,
    ),
  );
  const endIndex = Math.max(
    startIndex,
    Math.min(
      totalRows,
      Math.ceil((scrollTop + VIRTUAL_VIEWPORT_HEIGHT) / VIRTUAL_ROW_HEIGHT) +
        VIRTUAL_OVERSCAN,
    ),
  );
  const visibleRows = queryResult?.rows.slice(startIndex, endIndex) ?? [];
  const topSpacerHeight = startIndex * VIRTUAL_ROW_HEIGHT;
  const bottomSpacerHeight = (totalRows - endIndex) * VIRTUAL_ROW_HEIGHT;

  // 切换结果集或行数收缩时重置/夹紧滚动位置，保证虚拟窗口对应当前结果集。
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setScrollTop(0);
  }, [activeEntry?.id, safeIdx]);

  useEffect(() => {
    const maxScroll = Math.max(
      0,
      VIRTUAL_HEADER_HEIGHT + totalRows * VIRTUAL_ROW_HEIGHT - VIRTUAL_VIEWPORT_HEIGHT,
    );
    if (scrollTop > maxScroll) {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = maxScroll;
      }
      setScrollTop(maxScroll);
    }
  }, [totalRows, scrollTop]);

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
              {results.length > 0 && (
                <span className="font-mono text-[10px] opacity-75">({results.length})</span>
              )}
            </button>
            {connectionId && (
              <button
                type="button"
                disabled={exportingExcel}
                title="导出当前结果集到 Excel (.xlsx)"
                onClick={() => {
                  void (async () => {
                    if (!connectionId || !queryResult) return;
                    setExportingExcel(true);
                    try {
                      const savePath = await oxiBridge.pickSaveFile({
                        title: "导出查询结果到 Excel",
                        defaultName: `query_result_${Date.now()}.xlsx`,
                        filterName: "Excel 工作簿",
                        filterSpec: "*.xlsx",
                      });
                      if (!savePath) return;
                      await oxiBridge.dbExportExcel({
                        connectionId,
                        database: database ?? null,
                        sql: activeEntry?.sql ?? null,
                        filePath: savePath,
                        maxRows: queryResult.rows.length,
                      });
                    } catch {
                      // 导出失败静默忽略，避免影响结果区其他操作
                    } finally {
                      setExportingExcel(false);
                    }
                  })();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
              >
                <Download className="h-3 w-3" />
                {exportingExcel ? "导出中..." : "导出 Excel"}
              </button>
            )}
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
                <span className="inline-flex items-center gap-0.5 rounded-full bg-red-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-red-300">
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
          {results.length > 1 && (
        <div
          role="tablist"
          aria-label="多结果集切换"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-surface/60 px-3 py-1 text-2xs"
        >
          {results.map((entry, idx) => {
            const active = idx === safeIdx;
            const summary =
              entry.result.columns.length > 0
                ? `${entry.result.rows.length} 行`
                : `影响 ${entry.result.affectedRows}`;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={entry.sql}
                onClick={() => onSelectResultIndex(idx)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                  active
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                }`}
              >
                <span>结果 {idx + 1}</span>
                <span className="font-mono text-[10px] opacity-75">
                  {summary} · {entry.result.elapsedMs}ms
                </span>
              </button>
            );
          })}
        </div>
      )}

      {queryResult ? (
        <>
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-elevated/40 px-4 py-1.5 text-2xs text-slate-400">
            <span className="inline-flex min-w-0 items-center gap-2">
              <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="truncate">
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
                  onClick={() => exportResultCsv(queryResult, `oxihelm_query_${safeIdx + 1}`)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:bg-elevated"
                >
                  <Download className="h-3 w-3" />
                  CSV
                </button>
                <button
                  type="button"
                  onClick={() => exportResultJson(queryResult, `oxihelm_query_${safeIdx + 1}`)}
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
            <div
              ref={scrollRef}
              data-virtual-scroll="sql-result"
              onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
              className="min-h-0 overflow-auto"
              style={{ height: VIRTUAL_VIEWPORT_HEIGHT }}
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
        <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
          执行查询后，结果将显示在这里（上限 2000 行）
        </div>
      )}
        </>
      )}
      {connectionId && (
        <MultiResultAndTxPanel connectionId={connectionId} database={database} defaultSql={activeEntry?.sql ?? ""} />
      )}
    </div>
  );
}
