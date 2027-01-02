import { useMemo, useState } from "react";
import { Bookmark, Download, Gauge, History, Layers, Play, PlayCircle, Sparkles, Square, Upload } from "lucide-react";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { oxiBridge } from "../../lib/bridge";
import { splitSqlStatements } from "../../lib/sqlSplit";
import { simpleFormatSql } from "./helpers";
import { extractSqlParams, substituteSqlParams } from "./sqlParams";
import {
  supportsExplain,
  supportsMultiResult,
  supportsTransactions,
} from "../../lib/connectionCapabilities";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import { SqlCodeMirror } from "./SqlCodeMirror";
import {
  setMultiResultWorkspaceOpen,
  useMultiResultWorkspaceOpen,
} from "./multiResultWorkspace";
import type { SqlEditorHandle } from "./SqlCodeMirror";
import type { SqlHistoryEntry } from "../../lib/sqlHistory";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { SqlIoModalState } from "./types";
import type { Dispatch, RefObject, SetStateAction } from "react";

/**
 * SQL 主操作工具栏与 CodeMirror 6 智能编辑器。
 *
 * - 支持方言语法高亮、Schema 表/字段弹窗补全、括号配对；
 * - 支持执行选中 / 光标所在单条语句（Ctrl+Enter）与执行全部多语句（Ctrl+Shift+Enter）；
 * - 集成 SQL 历史与常用 SQL 片段收藏入口。
 */
export const SQL_VIM_STORAGE_KEY = "oxihelm.sqlVimMode";

export interface SqlEditorPanelProps {
  onNotify: (msg: string) => void;
  runningSql: boolean;
  explainingSql?: boolean;
  aiConverting: boolean;
  sqlEditorRef: RefObject<SqlEditorHandle | null>;
  editorHeight: number;
  editorBoxRef: RefObject<HTMLDivElement | null>;
  dbPrefs: DbPreferences;
  cmSchema: SQLNamespace;
  setSqlHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setSqlHistoryQuery: Dispatch<SetStateAction<string>>;
  sqlHistoryList: SqlHistoryEntry[];
  snippetsCount: number;
  onOpenSnippets: () => void;
  setSqlIoModal: Dispatch<SetStateAction<SqlIoModalState | null>>;
  activeQueryIdRef: RefObject<string | null>;
  connection: ConnectionSummary;
  activeDatabase: string;
  sqlText: string;
  updateActiveSql: (nextSql: string) => void;
  handleRunSql: (overrideSql?: string, mode?: "current" | "all") => Promise<void>;
  handleExplainSql?: (overrideSql?: string) => Promise<void>;
  handleAiConvertSql: () => Promise<void>;
  /** 最近一次执行错误文本（用于编辑器内错误位置高亮定位）。 */
  errorMessage?: string | null;
  /** 已换算到编辑器全文坐标的错误高亮范围（多语句执行时基于被执行语句的偏移映射）。 */
  errorRange?: { from: number; to: number } | null;
  /** Ctrl/Cmd+Click 命中表名时跳转表结构。 */
  onOpenTable?: (database: string | null, table: string) => void;
}

export function SqlEditorPanel({
  onNotify,
  runningSql,
  explainingSql = false,
  aiConverting,
  sqlEditorRef,
  editorHeight,
  editorBoxRef,
  dbPrefs,
  cmSchema,
  setSqlHistoryOpen,
  setSqlHistoryQuery,
  sqlHistoryList,
  snippetsCount,
  onOpenSnippets,
  setSqlIoModal,
  activeQueryIdRef,
  connection,
  activeDatabase,
  sqlText,
  updateActiveSql,
  handleRunSql,
  handleExplainSql,
  handleAiConvertSql,
  errorMessage = null,
  errorRange = null,
  onOpenTable,
}: SqlEditorPanelProps) {
  const statementCount = useMemo(() => splitSqlStatements(sqlText).length, [sqlText]);
  const readOnly = isReadOnlyConnection(connection);
  const canExplain = supportsExplain(connection.kind);
  const canUseTransactionWorkspace =
    supportsTransactions(connection.kind) && supportsMultiResult(connection.kind);
  const multiWorkspaceOpen = useMultiResultWorkspaceOpen();
  const [vimMode, setVimMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SQL_VIM_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [paramsOpen, setParamsOpen] = useState(false);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [paramNulls, setParamNulls] = useState<Record<string, boolean>>({});
  const sqlParams = useMemo(() => extractSqlParams(sqlText, connection.kind), [sqlText, connection.kind]);

  const toggleVimMode = () => {
    setVimMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SQL_VIM_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // 存储不可用时仅切换当前会话
      }
      return next;
    });
    onNotify(!vimMode ? "已启用 Vim 键位模式（再点一次关闭）" : "已关闭 Vim 键位模式");
  };

  const runWithParams = () => {
    const values: Record<string, string | null> = {};
    for (const name of sqlParams) {
      values[name] = paramNulls[name] ? null : (paramValues[name] ?? "");
    }
    const rendered = substituteSqlParams(sqlText, values, connection.kind);
    setParamsOpen(false);
    void handleRunSql(rendered, "all");
  };

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            disabled={runningSql}
            title="执行选中文本，或执行当前光标所在的单条 SQL（Ctrl+Enter）"
            onClick={() => void handleRunSql(undefined, "current")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            <Play className="h-3 w-3 fill-current" />
            {runningSql ? "执行中..." : "执行 SQL"}
          </button>

          {statementCount > 1 && (
            <button
              type="button"
              disabled={runningSql}
              title="按分号顺序执行编辑器内的全部 SQL 语句并展示多结果集（Ctrl+Shift+Enter）"
              onClick={() => void handleRunSql(undefined, "all")}
              className="inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent-soft px-2 py-1 text-xs font-semibold text-accent hover:bg-accent hover:text-accent-fg disabled:opacity-50"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              <span>执行全部 ({statementCount})</span>
            </button>
          )}

          {sqlParams.length > 0 && (
            <button
              type="button"
              disabled={runningSql}
              aria-pressed={paramsOpen}
              title="为命名参数 :name 填写值并按方言转义替换后执行"
              onClick={() => setParamsOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                paramsOpen
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-slate-700 bg-panel text-slate-200 hover:bg-elevated hover:text-accent"
              } disabled:opacity-50`}
            >
              <span>参数执行 ({sqlParams.length})</span>
            </button>
          )}

          {runningSql && (
            <button
              type="button"
              title="中断当前正在执行的慢查询"
              onClick={() => {
                const qid = activeQueryIdRef.current;
                if (qid) {
                  void oxiBridge.dbCancelQuery(qid).then((ok) => {
                    onNotify(ok ? "已下发查询中断请求" : "当前查询即将完成");
                  });
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/15 px-2 py-1 text-xs font-semibold text-red-400 hover:bg-red-500/25"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>停止</span>
            </button>
          )}

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-slate-800" />

          {handleExplainSql && canExplain && (
            <button
              type="button"
              disabled={runningSql || explainingSql}
              title="运行 EXPLAIN 执行计划可视化分析（单条 SELECT / WITH 查询）"
              onClick={() => void handleExplainSql()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-200 hover:border-accent/50 hover:bg-elevated hover:text-accent disabled:opacity-50"
            >
              <Gauge className="h-3.5 w-3.5 text-accent" />
              <span>{explainingSql ? "分析中..." : "执行计划"}</span>
            </button>
          )}

          {canUseTransactionWorkspace && (
            <button
              type="button"
              aria-pressed={multiWorkspaceOpen}
              title="打开/收起原生多结果集与手动事务（BEGIN / COMMIT / ROLLBACK）工作区，结果统一展示在下方的多结果标签页"
              onClick={() => setMultiResultWorkspaceOpen(!multiWorkspaceOpen)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                multiWorkspaceOpen
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-slate-700 bg-panel text-slate-200 hover:bg-elevated hover:text-accent"
              }`}
            >
              <Layers className="h-3.5 w-3.5 text-accent" />
              <span>事务 / 多结果</span>
            </button>
          )}

          <button
            type="button"
            disabled={aiConverting}
            onClick={() => void handleAiConvertSql()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5 text-accent" />
            {aiConverting ? "生成中..." : "AI 生成 SQL"}
          </button>

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-slate-800" />

          <button
            type="button"
            disabled={readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : "流式导入本地 .sql 脚本文件"}
            onClick={() =>
              setSqlIoModal({
                mode: "import",
                conn: connection,
                database: activeDatabase,
              })
            }
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Upload className="h-3.5 w-3.5 text-slate-400" />
            <span>导入 SQL</span>
          </button>

          <button
            type="button"
            title="导出当前库或选定表为 .sql 转储文件"
            onClick={() =>
              setSqlIoModal({
                mode: "dump",
                conn: connection,
                database: activeDatabase,
              })
            }
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated hover:text-slate-100"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            <span>导出 SQL</span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateActiveSql(
                simpleFormatSql(
                  sqlText,
                  dbPrefs.formatKeywordCase,
                  dbPrefs.indentSpaces,
                ),
              )
            }
            className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            格式化
          </button>

          <button
            type="button"
            onClick={() => updateActiveSql("")}
            className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            清空
          </button>

          <button
            type="button"
            aria-pressed={vimMode}
            title="切换 Vim 键位模式（CodeMirror Vim：普通/插入/可视模式与 :w / / 搜索等）"
            onClick={toggleVimMode}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-xs font-medium transition ${
              vimMode
                ? "border-accent/50 bg-accent-soft text-accent"
                : "border-slate-700 bg-panel text-slate-200 hover:bg-elevated hover:text-accent"
            }`}
          >
            Vim
          </button>

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-slate-800" />

          <button
            type="button"
            onClick={onOpenSnippets}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
          >
            <Bookmark className="h-3.5 w-3.5 text-accent" />
            <span>片段</span>
            {snippetsCount > 0 && (
              <span className="rounded-full bg-elevated px-1.5 py-0.5 font-mono text-2xs tabular-nums text-slate-400">
                {snippetsCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setSqlHistoryQuery("");
              setSqlHistoryOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
          >
            <History className="h-3.5 w-3.5 text-slate-400" />
            <span>历史</span>
            {sqlHistoryList.length > 0 && (
              <span className="rounded-full bg-elevated px-1.5 py-0.5 font-mono text-2xs tabular-nums text-slate-400">
                {sqlHistoryList.length}
              </span>
            )}
          </button>
        </div>

        <span className="hidden items-center gap-1 text-2xs text-slate-500 xl:inline-flex">
          <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-500">
            Ctrl+Enter
          </kbd>
          <span>当前语句</span>
          <span className="mx-0.5 text-slate-700">·</span>
          <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-500">
            Ctrl+Shift+Enter
          </kbd>
          <span>全部</span>
        </span>
      </div>

      {paramsOpen && sqlParams.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-panel px-3 py-1.5 text-xs">
          {sqlParams.map((name) => (
            <div key={name} className="flex items-center gap-1 text-slate-300">
              <span className="font-mono text-accent">:{name}</span>
              <input
                aria-label={`参数 ${name}`}
                disabled={Boolean(paramNulls[name])}
                value={paramValues[name] ?? ""}
                onChange={(e) => setParamValues((prev) => ({ ...prev, [name]: e.target.value }))}
                className="w-28 rounded border border-slate-700 bg-elevated px-1.5 py-0.5 font-mono text-slate-100 outline-none focus:border-accent disabled:opacity-40"
              />
              <label className="flex items-center gap-0.5 text-2xs text-slate-400">
                <input
                  type="checkbox"
                  aria-label={`参数 ${name} 为 NULL`}
                  checked={Boolean(paramNulls[name])}
                  onChange={(e) => setParamNulls((prev) => ({ ...prev, [name]: e.target.checked }))}
                />
                NULL
              </label>
            </div>
          ))}
          <button
            type="button"
            disabled={runningSql}
            onClick={runWithParams}
            className="rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            替换并执行
          </button>
          <button
            type="button"
            onClick={() => setParamsOpen(false)}
            className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            取消
          </button>
        </div>
      )}

      <div
        ref={editorBoxRef}
        style={{ height: editorHeight }}
        className="relative flex shrink-0 overflow-hidden bg-code"
      >
        <SqlCodeMirror
          ref={sqlEditorRef}
          value={sqlText}
          kind={connection.kind}
          schema={cmSchema}
          defaultSchema={activeDatabase}
          dbPrefs={dbPrefs}
          errorMessage={errorMessage}
          errorRange={errorRange}
          vimMode={vimMode}
          onChange={updateActiveSql}
          onRunSelectionOrCurrent={() => void handleRunSql(undefined, "current")}
          onRunAll={() => void handleRunSql(undefined, "all")}
          onOpenTableRef={onOpenTable}
        />
      </div>
    </>
  );
}
