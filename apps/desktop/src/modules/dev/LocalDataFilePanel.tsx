import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  FileSpreadsheet,
  FolderOpen,
  Loader2,
  Play,
  Search,
  Table2,
  X,
} from "lucide-react";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { oxiBridge } from "../../lib/bridge";
import { SqlCodeMirror } from "./SqlCodeMirror";
import type { SqlEditorHandle } from "./SqlCodeMirror";
import { SqlResultPanel } from "./SqlResultPanel";
import type { SqlResultEntry } from "./SqlResultPanel";
import type { DbPreferences } from "../../lib/theme";
import type { DbQueryResult, LocalDataSessionInfo } from "../../types/oxihelm";

/** 支持即拖即查的本地数据文件扩展名集合。 */
export const SUPPORTED_LOCAL_DATA_EXTS = new Set([
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "parquet",
  "pq",
  "sqlite",
  "sqlite3",
  "db",
  "db3",
  "xlsx",
  "xlsm",
  "xlsb",
  "xls",
  "ods",
]);

/** 判断本地文件路径是否为支持即拖即查的数据文件。 */
export function isSupportedLocalDataFile(filePath: string): boolean {
  const cleaned = filePath.trim();
  const dot = cleaned.lastIndexOf(".");
  if (dot < 0 || dot === cleaned.length - 1) return false;
  const ext = cleaned.slice(dot + 1).toLowerCase();
  return SUPPORTED_LOCAL_DATA_EXTS.has(ext);
}

/** 单个已打开的本地数据文件临时标签页状态。 */
export interface LocalDataFileTab {
  session: LocalDataSessionInfo;
  sql: string;
  result: DbQueryResult;
  running: boolean;
  error: string | null;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function quoteSqliteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export interface LocalDataFilePanelProps {
  tabs: LocalDataFileTab[];
  activeSessionId: string;
  dbPrefs: DbPreferences;
  onSelectTab: (sessionId: string) => void;
  onCloseTab: (sessionId: string) => void;
  onUpdateTab: (sessionId: string, updater: (prev: LocalDataFileTab) => LocalDataFileTab) => void;
  onPickLocalFile: () => Promise<void>;
  onReturnToConnections?: () => void;
  onNotify: (msg: string) => void;
}

/**
 * 本地数据文件即拖即查临时工作台（CSV / TSV / JSON / NDJSON / Parquet / SQLite）：
 * - 零配置打开为内存 SQLite 临时表（SQLite 文件以只读方式直连）；
 * - 支持编写标准 SQLite SQL（WHERE / GROUP BY / 窗口函数 / CTE / json_extract）聚合分析；
 * - 支持结果快速关键词过滤与一键导出 CSV / JSON。
 */
export function LocalDataFilePanel({
  tabs,
  activeSessionId,
  dbPrefs,
  onSelectTab,
  onCloseTab,
  onUpdateTab,
  onPickLocalFile,
  onReturnToConnections,
  onNotify,
}: LocalDataFilePanelProps) {
  const [quickFilter, setQuickFilter] = useState("");
  const editorRef = useRef<SqlEditorHandle | null>(null);

  const activeTab = tabs.find((t) => t.session.sessionId === activeSessionId) ?? tabs[0] ?? null;

  const cmSchema = useMemo<SQLNamespace>(() => {
    if (!activeTab) return {};
    const colNames = activeTab.session.columns.map((c) => c.name);
    const schema: Record<string, string[]> = {};
    for (const tbl of activeTab.session.availableTables) {
      schema[tbl] = colNames;
    }
    return schema;
  }, [activeTab]);

  const filteredResult = useMemo<DbQueryResult | null>(() => {
    if (!activeTab) return null;
    const kw = quickFilter.trim().toLowerCase();
    if (!kw) return activeTab.result;
    const matchedRows = activeTab.result.rows.filter((row) =>
      row.some((cell) => {
        if (cell === null || cell === undefined) return false;
        const text = typeof cell === "object" ? JSON.stringify(cell) : String(cell);
        return text.toLowerCase().includes(kw);
      }),
    );
    return {
      ...activeTab.result,
      rows: matchedRows,
      message: `筛选命中 ${matchedRows.length} / ${activeTab.result.rows.length} 行`,
    };
  }, [activeTab, quickFilter]);

  if (!activeTab) return null;

  const { session } = activeTab;

  const handleRunSql = async (overrideSql?: string) => {
    const sqlToRun = (overrideSql ?? activeTab.sql).trim();
    if (!sqlToRun) return;
    const sid = session.sessionId;
    onUpdateTab(sid, (t) => ({ ...t, sql: sqlToRun, running: true, error: null }));
    try {
      const res = await oxiBridge.dbQueryLocalDataFile({
        sessionId: sid,
        sql: sqlToRun,
      });
      onUpdateTab(sid, (t) => ({ ...t, result: res, running: false, error: null }));
      onNotify(`查询完成：返回 ${res.rows.length} 行（${res.elapsedMs}ms）`);
    } catch (err) {
      onUpdateTab(sid, (t) => ({
        ...t,
        running: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const resultEntries: SqlResultEntry[] = filteredResult
    ? [{ id: `local-res-${session.sessionId}`, sql: activeTab.sql, result: filteredResult }]
    : [];

  const qTable = quoteSqliteIdent(session.tableName || "data");
  const firstCol = session.columns[0]?.name;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶层：本地文件多标签栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-elevated/45 px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pt-1.5">
          {tabs.map((tab) => {
            const isActive = tab.session.sessionId === activeTab.session.sessionId;
            return (
              <div
                key={tab.session.sessionId}
                onClick={() => onSelectTab(tab.session.sessionId)}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-3 py-1.5 text-xs transition ${
                  isActive
                    ? "border-slate-800 bg-panel font-semibold text-accent"
                    : "border-transparent text-slate-400 hover:bg-panel/60 hover:text-slate-100"
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span className="max-w-44 truncate font-mono">{tab.session.fileName}</span>
                <span className="rounded bg-elevated px-1 py-0.5 font-mono text-[9px] uppercase text-slate-400">
                  {tab.session.format}
                </span>
                <button
                  type="button"
                  aria-label={`关闭本地文件 ${tab.session.fileName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.session.sessionId);
                  }}
                  className="rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            title="打开另一个本地 CSV / JSON / Parquet / SQLite 文件"
            onClick={() => void onPickLocalFile()}
            className="mb-1 ml-1 inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700/80 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:border-accent/50 hover:text-accent"
          >
            <FolderOpen className="h-3 w-3" />
            <span>打开文件</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 py-1 pr-1 text-2xs">
          <span className="hidden font-mono text-slate-400 xl:inline" title={session.filePath}>
            {formatFileSize(session.fileSizeBytes)} · {session.rowCount.toLocaleString("zh-CN")} 行
            {session.truncated ? "（已截断前 20 万行）" : ""}
          </span>
          {onReturnToConnections && (
            <button
              type="button"
              onClick={onReturnToConnections}
              className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
            >
              返回数据库连接
            </button>
          )}
        </div>
      </div>

      {/* 工具栏：执行、表切换、快捷聚合模板与结果筛选 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-surface/50 px-3 py-1.5 text-2xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={activeTab.running}
            onClick={() => void handleRunSql()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            {activeTab.running ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3 w-3 fill-current" />
            )}
            <span>{activeTab.running ? "分析中..." : "执行本地 SQL"}</span>
          </button>

          {session.availableTables.length > 1 && (
            <select
              aria-label="切换本地文件数据表"
              defaultValue={session.tableName}
              onChange={(e) => {
                const nextTbl = e.target.value;
                void handleRunSql(`SELECT * FROM ${quoteSqliteIdent(nextTbl)} LIMIT 100;`);
              }}
              className="rounded-lg border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            >
              {session.availableTables.map((tbl) => (
                <option key={tbl} value={tbl}>
                  表：{tbl}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => void handleRunSql(`SELECT * FROM ${qTable} LIMIT 100;`)}
            className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
          >
            前 100 行
          </button>
          <button
            type="button"
            onClick={() => void handleRunSql(`SELECT COUNT(*) AS total_rows FROM ${qTable};`)}
            className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
          >
            统计行数
          </button>
          {firstCol && (
            <button
              type="button"
              onClick={() =>
                void handleRunSql(
                  `SELECT ${quoteSqliteIdent(firstCol)}, COUNT(*) AS cnt\nFROM ${qTable}\nGROUP BY ${quoteSqliteIdent(firstCol)}\nORDER BY cnt DESC\nLIMIT 50;`,
                )
              }
              className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
            >
              按 {firstCol} 分组
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden items-center gap-1 font-mono text-slate-500 lg:inline-flex">
            <Table2 className="h-3 w-3" />
            <span>可用表名：{session.availableTables.join(" / ")}</span>
          </span>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              aria-label="筛选当前预览结果"
              value={quickFilter}
              onChange={(e) => setQuickFilter(e.target.value)}
              placeholder="快速过滤当前结果..."
              className="w-40 rounded-lg border border-slate-700 bg-panel py-1 pl-6 pr-2 text-2xs text-slate-200 outline-none focus:border-accent"
            />
          </div>
        </div>
      </div>

      {/* 字段清单提示条 */}
      {session.columns.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-800/80 bg-elevated/25 px-3 py-1 font-mono text-[10px] text-slate-400">
          <span className="shrink-0 text-slate-500">列 ({session.columns.length}):</span>
          {session.columns.slice(0, 24).map((c) => (
            <span
              key={c.name}
              className="shrink-0 rounded border border-slate-800 bg-panel px-1.5 py-0.5 text-slate-300"
            >
              {c.name} <span className="text-slate-500">{c.sqlType}</span>
            </span>
          ))}
          {session.columns.length > 24 && (
            <span className="shrink-0 text-slate-500">+{session.columns.length - 24} 列</span>
          )}
        </div>
      )}

      {/* SQL 聚合分析编辑器 */}
      <div className="relative flex h-36 shrink-0 overflow-hidden border-b border-slate-800 bg-code">
        <SqlCodeMirror
          ref={editorRef}
          value={activeTab.sql}
          kind="sqlite"
          schema={cmSchema}
          dbPrefs={dbPrefs}
          placeholder={`输入 SQLite SQL 分析本地文件（如 SELECT * FROM ${qTable} GROUP BY ...），按 Ctrl+Enter 执行`}
          onChange={(next) =>
            onUpdateTab(session.sessionId, (t) => ({ ...t, sql: next }))
          }
          onRunSelectionOrCurrent={() => void handleRunSql()}
          onRunAll={() => void handleRunSql()}
        />
      </div>

      {activeTab.error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-red-500/35 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">
          <span className="inline-flex items-center gap-1.5 break-words">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            {activeTab.error}
          </span>
          <button
            type="button"
            onClick={() => onUpdateTab(session.sessionId, (t) => ({ ...t, error: null }))}
            className="rounded p-0.5 text-red-300 hover:bg-red-500/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 复用结果表格与 CSV/JSON 导出 */}
      <SqlResultPanel
        dbPrefs={dbPrefs}
        results={resultEntries}
        activeResultIndex={0}
        onSelectResultIndex={() => {}}
      />
    </div>
  );
}
