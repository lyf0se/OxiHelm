import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ChevronsLeft, Copy, Hash } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import {
  buildTableCountSql,
  parseCountResult,
  resolvePageSizeOptions,
} from "./gridPagination";
import {
  GRID_ROW_DENSITIES,
  setGridDensity,
  useGridDensity,
} from "./gridLayout";
import type { GridRowDensity } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/**
 * 表查看器底部状态与分页栏：
 * - 精确文案「当前页 N 行 · 第 a-b 行」，不再把当前页行数误写为总行数；
 * - 按需 `COUNT(*)` 总数查询（失败可见，不发散静默）；
 * - 末页恰好整除时点击下一页不会停留在空白页（自动回退上一页并提示）；
 * - 每页条数上限放宽到 2000，并提供行密度切换（紧凑 / 标准 / 舒适）。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TablePaginationBarProps {
  setJumpPageInput: Dispatch<SetStateAction<Record<string, string>>>;
  updateTableTab: (
    conn: ConnectionSummary,
    tabId: string,
    updater: (tab: TableViewerTab) => TableViewerTab,
  ) => void;
  runTableQuery: (conn: ConnectionSummary, snapshot: TableViewerTab) => Promise<void>;
  handleCopyText: (text: string, label: string) => Promise<void>;
  conn: ConnectionSummary;
  tab: TableViewerTab;
  rowStart: number;
  rowEnd: number;
  hasMore: boolean;
  jumpVal: string;
}

interface PendingPageNavigation {
  tabId: string;
  fromPage: number;
  toPage: number;
  sawLoading: boolean;
}

export function TablePaginationBar({
  setJumpPageInput,
  updateTableTab,
  runTableQuery,
  handleCopyText,
  conn,
  tab,
  rowStart,
  rowEnd,
  hasMore,
  jumpVal,
}: TablePaginationBarProps) {
  const density = useGridDensity();
  const [totalState, setTotalState] = useState<{ key: string; total: number } | null>(null);
  const [countError, setCountError] = useState<{ key: string; message: string } | null>(null);
  const [counting, setCounting] = useState(false);
  const [pageNotice, setPageNotice] = useState<string | null>(null);
  const pendingNavRef = useRef<PendingPageNavigation | null>(null);
  const countSeqRef = useRef(0);

  const countKey = `${conn.id}::${tab.database}::${tab.tableName}::${tab.whereClause.trim()}`;
  const total = totalState?.key === countKey ? totalState.total : null;
  const visibleCountError = countError?.key === countKey ? countError.message : null;
  const pageSizeOptions = resolvePageSizeOptions(tab.pageSize);
  const currentRows = tab.result?.rows.length ?? 0;

  // WHERE / 表 / 连接变化后作废旧的 COUNT(*) 缓存与错误，并忽略在途旧请求
  useEffect(() => {
    countSeqRef.current += 1;
    setTotalState(null);
    setCountError(null);
    setCounting(false);
  }, [countKey]);

  // 切换表标签页时清除上一张表的翻页提示与在途翻页观察
  useEffect(() => {
    pendingNavRef.current = null;
    setPageNotice(null);
  }, [tab.id]);

  // 每页条数变化（含外部更新）时作废在途翻页观察与提示，避免旧空页响应误触发回退
  useEffect(() => {
    pendingNavRef.current = null;
    setPageNotice(null);
  }, [tab.pageSize]);

  // 组件卸载后递增序号，晚到的 COUNT(*) 响应不得回写已卸载组件状态
  useEffect(
    () => () => {
      countSeqRef.current += 1;
      pendingNavRef.current = null;
    },
    [],
  );

  const handleCountTotal = async () => {
    const built = buildTableCountSql(
      conn.kind,
      tab.database,
      tab.tableName,
      tab.whereClause,
    );
    if (!built.ok) {
      setCounting(false);
      setTotalState(null);
      setCountError({ key: countKey, message: built.error });
      return;
    }
    const seq = ++countSeqRef.current;
    setCounting(true);
    setCountError(null);
    try {
      const res = await oxiBridge.dbExecuteQuery({
        connectionId: conn.id,
        database: tab.database.trim() || null,
        sql: built.sql,
        confirmed: false,
        confirmPhrase: null,
      });
      if (seq !== countSeqRef.current) return;
      const parsed = parseCountResult(res);
      if (parsed === null) {
        setTotalState(null);
        setCountError({ key: countKey, message: "COUNT(*) 返回结果无法解析为非负整数" });
        return;
      }
      setTotalState({ key: countKey, total: parsed });
    } catch (err) {
      if (seq !== countSeqRef.current) return;
      setTotalState(null);
      setCountError({
        key: countKey,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (seq === countSeqRef.current) setCounting(false);
    }
  };

  const navigateToPage = (targetPage: number) => {
    // 翻页请求在途时忽略重复导航（快速连点 / 跳页回车），避免旧响应覆盖新页码或重复回退
    if (tab.loading) return;
    const target = Math.max(1, targetPage);
    setPageNotice(null);
    pendingNavRef.current =
      target === tab.page
        ? null
        : { tabId: tab.id, fromPage: tab.page, toPage: target, sawLoading: false };
    const next = { ...tab, page: target };
    updateTableTab(conn, tab.id, () => next);
    void runTableQuery(conn, next);
  };

  // 观察翻页结果：下一页返回 0 行且目标页 > 1 时自动回退上一页并提示，避免停在空白页
  useEffect(() => {
    const pending = pendingNavRef.current;
    if (!pending) return;
    if (pending.tabId !== tab.id || tab.page !== pending.toPage) {
      pendingNavRef.current = null;
      return;
    }
    if (tab.loading) {
      pending.sawLoading = true;
      return;
    }
    if (!pending.sawLoading) return;
    pendingNavRef.current = null;
    if (tab.result && tab.result.rows.length === 0 && pending.toPage > 1) {
      const back = { ...tab, page: pending.fromPage };
      updateTableTab(conn, tab.id, () => back);
      void runTableQuery(conn, back);
      setPageNotice(
        `第 ${pending.toPage} 页无数据，已自动返回第 ${pending.fromPage} 页`,
      );
    } else {
      setPageNotice(null);
    }
  }, [tab, conn, updateTableTab, runTableQuery]);

  const summaryText = tab.result
    ? `当前页 ${currentRows} 行${currentRows > 0 ? ` · 第 ${rowStart}-${rowEnd} 行` : ""} · ${tab.result.elapsedMs} ms`
    : "准备就绪";

  return (
    <div className="shrink-0 border-t border-slate-800 bg-elevated/30 px-4 py-1.5 text-2xs text-slate-500">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 tabular-nums">{summaryText}</span>
          {total !== null && (
            <span className="shrink-0 rounded-full bg-panel px-1.5 py-0.5 font-mono text-2xs text-slate-300">
              共 {total} 行
            </span>
          )}
          <button
            type="button"
            disabled={counting || tab.loading}
            title={
              tab.whereClause.trim()
                ? "按当前连接对整表 + WHERE 条件执行 COUNT(*)，统计满足条件的总行数"
                : "对整表执行 COUNT(*)，统计总行数（按需查询，不自动执行）"
            }
            onClick={() => void handleCountTotal()}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
          >
            <Hash className="h-2.5 w-2.5" />
            <span>{counting ? "统计中..." : "统计总数"}</span>
          </button>
          {visibleCountError && (
            <span role="alert" className="truncate text-2xs text-red-400" title={visibleCountError}>
              统计总数失败：{visibleCountError}
            </span>
          )}
          <span className="truncate font-mono text-2xs text-slate-400" title={tab.lastSql}>
            {tab.lastSql}
          </span>
          <button
            type="button"
            title="复制当前 SQL"
            onClick={() => void handleCopyText(tab.lastSql, "当前 SQL")}
            className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-panel hover:text-slate-100"
          >
            <Copy className="h-3 w-3" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <select
            aria-label="行密度"
            title="切换数据行密度（行高随密度调整）"
            value={density}
            onChange={(e) => setGridDensity(e.target.value as GridRowDensity)}
            className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-2xs text-slate-200 outline-none focus:border-accent"
          >
            {GRID_ROW_DENSITIES.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="首页"
            title="回到第一页"
            disabled={tab.page <= 1 || tab.loading}
            onClick={() => navigateToPage(1)}
            className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <ChevronsLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="上一页"
            disabled={tab.page <= 1 || tab.loading}
            onClick={() => navigateToPage(Math.max(1, tab.page - 1))}
            className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-6 rounded border border-slate-700 bg-panel px-2 py-0.5 text-center font-mono text-2xs font-semibold text-slate-100 tabular-nums">
            {tab.page}
          </span>
          <button
            type="button"
            aria-label="下一页"
            disabled={!hasMore || tab.loading}
            onClick={() => navigateToPage(tab.page + 1)}
            className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
          <select
            aria-label="每页条数"
            title="每页条数（单页最多读取 2000 行，与预览上限一致）"
            value={tab.pageSize}
            onChange={(e) => {
              const size = Number(e.target.value);
              setPageNotice(null);
              pendingNavRef.current = null;
              const next = { ...tab, page: 1, pageSize: size };
              updateTableTab(conn, tab.id, () => next);
              void runTableQuery(conn, next);
            }}
            className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-2xs text-slate-200 outline-none focus:border-accent"
          >
            {pageSizeOptions.map((size) => (
              <option key={size} value={size}>
                {size} / 页
              </option>
            ))}
          </select>
          <span className="ml-1">跳至</span>
          <input
            type="number"
            min={1}
            aria-label="跳转页码"
            disabled={tab.loading}
            value={jumpVal}
            onChange={(e) =>
              setJumpPageInput((prev) => ({ ...prev, [tab.id]: e.target.value }))
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                navigateToPage(Number(jumpVal) || 1);
              }
            }}
            className="w-12 rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-center font-mono text-2xs text-slate-100 outline-none focus:border-accent"
          />
        </div>
      </div>
      {pageNotice && (
        <div role="status" className="mt-1 text-2xs text-amber-300">
          {pageNotice}
        </div>
      )}
    </div>
  );
}
