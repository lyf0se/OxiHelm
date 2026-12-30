import { Download, History, Play, Sparkles, Square, Upload } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { simpleFormatSql } from "./helpers";
import type { SqlHistoryEntry } from "../../lib/sqlHistory";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { SqlCompletionInfo, SqlIoModalState } from "./types";
import type { Dispatch, SetStateAction, RefObject } from "react";

/**
 * SQL 主操作工具栏与 IDE 风格编辑器（行号槽、当前行高亮、自动补全）。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface SqlEditorPanelProps {
  onNotify: (msg: string) => void;
  runningSql: boolean;
  aiConverting: boolean;
  sqlInputRef: RefObject<HTMLTextAreaElement | null>;
  gutterRef: RefObject<HTMLDivElement | null>;
  editorHeight: number;
  editorBoxRef: RefObject<HTMLDivElement | null>;
  dbPrefs: DbPreferences;
  cursorLine: number;
  setCursorLine: Dispatch<SetStateAction<number>>;
  editorScrollTop: number;
  setEditorScrollTop: Dispatch<SetStateAction<number>>;
  manualSuggestOpen: boolean;
  setManualSuggestOpen: Dispatch<SetStateAction<boolean>>;
  setSuggestDismissed: Dispatch<SetStateAction<boolean>>;
  setCursorPos: Dispatch<SetStateAction<number>>;
  completionInfo: SqlCompletionInfo;
  applyCompletion: (suggestion: string) => void;
  setSqlHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setSqlHistoryQuery: Dispatch<SetStateAction<string>>;
  sqlHistoryList: SqlHistoryEntry[];
  setSqlIoModal: Dispatch<SetStateAction<SqlIoModalState | null>>;
  activeQueryIdRef: RefObject<string | null>;
  connection: ConnectionSummary;
  activeDatabase: string;
  sqlText: string;
  updateActiveSql: (nextSql: string) => void;
  handleRunSql: (overrideSql?: string) => Promise<void>;
  handleAiConvertSql: () => Promise<void>;
}

export function SqlEditorPanel({
  onNotify,
  runningSql,
  aiConverting,
  sqlInputRef,
  gutterRef,
  editorHeight,
  editorBoxRef,
  dbPrefs,
  cursorLine,
  setCursorLine,
  editorScrollTop,
  setEditorScrollTop,
  manualSuggestOpen,
  setManualSuggestOpen,
  setSuggestDismissed,
  setCursorPos,
  completionInfo,
  applyCompletion,
  setSqlHistoryOpen,
  setSqlHistoryQuery,
  sqlHistoryList,
  setSqlIoModal,
  activeQueryIdRef,
  connection,
  activeDatabase,
  sqlText,
  updateActiveSql,
  handleRunSql,
  handleAiConvertSql,
}: SqlEditorPanelProps) {
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-panel px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={runningSql}
            onClick={() => void handleRunSql()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            <Play className="h-3 w-3 fill-current" />
            {runningSql ? "执行中..." : "执行 SQL"}
          </button>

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
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-400 hover:bg-red-500/25"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>停止</span>
            </button>
          )}

          <button
            type="button"
            disabled={aiConverting}
            onClick={() => void handleAiConvertSql()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5 text-accent" />
            {aiConverting ? "生成中..." : "AI 生成 SQL"}
          </button>

          <button
            type="button"
            title="流式导入本地 .sql 脚本文件"
            onClick={() =>
              setSqlIoModal({
                mode: "import",
                conn: connection,
                database: activeDatabase,
              })
            }
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated hover:text-slate-100"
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
            className="rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            格式化
          </button>

          <button
            type="button"
            onClick={() => updateActiveSql("")}
            className="rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            清空
          </button>

          <button
            type="button"
            onClick={() => {
              setSqlHistoryQuery("");
              setSqlHistoryOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
          >
            <History className="h-3.5 w-3.5 text-slate-400" />
            <span>历史</span>
            {sqlHistoryList.length > 0 && (
              <span className="rounded-full bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-400">
                {sqlHistoryList.length}
              </span>
            )}
          </button>
        </div>

        <span className="hidden items-center gap-1 text-2xs text-slate-500 sm:inline-flex">
          <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-500">
            Ctrl+Enter
          </kbd>
          <span>执行选中或全文</span>
        </span>
      </div>

      <div
        ref={editorBoxRef}
        style={{ height: editorHeight }}
        className="relative flex shrink-0 overflow-hidden bg-code"
      >
        {dbPrefs.showLineNumbers && (
          <div
            ref={gutterRef}
            aria-hidden="true"
            style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.6 }}
            className="w-10 shrink-0 select-none overflow-hidden border-r border-slate-800/80 bg-elevated/45 py-2.5 pr-2 text-right font-mono text-slate-500"
          >
            {Array.from({ length: Math.max(1, sqlText.split("\n").length) }, (_, idx) => (
              <div
                key={idx}
                className={
                  dbPrefs.highlightCurrentLine && idx === cursorLine
                    ? "font-semibold text-accent"
                    : ""
                }
              >
                {idx + 1}
              </div>
            ))}
          </div>
        )}
        <div className="relative flex-1 overflow-hidden">
          {dbPrefs.highlightCurrentLine && (
            <div
              aria-hidden="true"
              style={{
                top: `${10 + cursorLine * dbPrefs.fontSize * 1.6 - editorScrollTop}px`,
                height: `${dbPrefs.fontSize * 1.6}px`,
              }}
              className="pointer-events-none absolute inset-x-0 bg-accent-soft/45"
            />
          )}
          <textarea
            ref={sqlInputRef}
            value={sqlText}
            onScroll={(e) => {
              setEditorScrollTop(e.currentTarget.scrollTop);
              if (gutterRef.current) {
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            onClick={(e) => {
              const pos = e.currentTarget.selectionStart ?? 0;
              setCursorPos(pos);
              setCursorLine(sqlText.slice(0, pos).split("\n").length - 1);
            }}
            onKeyUp={(e) => {
              const pos = e.currentTarget.selectionStart ?? 0;
              setCursorPos(pos);
              setCursorLine(sqlText.slice(0, pos).split("\n").length - 1);
            }}
            onChange={(e) => {
              const nextVal = e.target.value;
              const pos = e.target.selectionStart ?? nextVal.length;
              updateActiveSql(nextVal);
              setCursorPos(pos);
              setCursorLine(nextVal.slice(0, pos).split("\n").length - 1);
              setSuggestDismissed(false);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleRunSql();
              } else if ((e.ctrlKey || e.metaKey) && e.key === " ") {
                e.preventDefault();
                setManualSuggestOpen(true);
                setSuggestDismissed(false);
              } else if (
                e.key === "Escape" &&
                (completionInfo.items.length > 0 || manualSuggestOpen)
              ) {
                e.preventDefault();
                setManualSuggestOpen(false);
                setSuggestDismissed(true);
              } else if (e.key === "Tab" && completionInfo.items.length > 0) {
                e.preventDefault();
                applyCompletion(completionInfo.items[0]);
              }
            }}
            style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.6 }}
            placeholder="输入 SQL 语句，或输入中文需求后点击「AI 生成 SQL」；写操作与生产变更将自动触发风控弹窗..."
            className={`relative z-10 h-full w-full resize-none bg-transparent px-3.5 py-2.5 font-mono text-slate-100 outline-none placeholder:font-sans placeholder:text-xs placeholder:text-slate-500 ${
              dbPrefs.wordWrap ? "whitespace-pre-wrap" : "overflow-x-auto whitespace-pre"
            }`}
          />

          {completionInfo.items.length > 0 && (
            <div
              role="listbox"
              aria-label="SQL 自动补全建议"
              className="absolute bottom-2 left-3 z-20 flex flex-wrap items-center gap-1 rounded-lg border border-slate-700 bg-surface px-2 py-1 shadow-lg"
            >
              <span className="mr-1 text-2xs text-slate-500">Tab 补全：</span>
              {completionInfo.items.map((item) => (
                <button
                  key={item}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyCompletion(item);
                  }}
                  className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-200 hover:bg-accent-soft hover:text-accent"
                >
                  {item}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
