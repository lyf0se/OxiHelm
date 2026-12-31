import { Check, Code2, Copy, RefreshCw, RotateCcw } from "lucide-react";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { BatchRowUpdatePlan } from "../devSqlMutation";
import type { Dispatch, SetStateAction } from "react";
import { READ_ONLY_TOOLTIP } from "./readOnly";

/**
 * 表查看器待提交变更条：新增/修改计数、撤销与提交、待执行 SQL 预览。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TablePendingBarProps {
  setShowPendingSqlPreview: Dispatch<SetStateAction<Record<string, boolean>>>;
  handleDiscardPendingEdits: (tabId: string, rowIndex?: number) => void;
  handleCommitPendingEdits: (conn: ConnectionSummary, tab: TableViewerTab) => Promise<void>;
  handleCopyText: (text: string, label: string) => Promise<void>;
  conn: ConnectionSummary;
  tab: TableViewerTab;
  pendingInsertCount: number;
  pendingRowCount: number;
  pendingCellCount: number;
  totalPendingOps: number;
  isCommittingTab: boolean;
  previewPlan: BatchRowUpdatePlan | null;
  previewSqlStatements: string[];
  previewSqlText: string;
  sqlPreviewOpen: boolean;
  /** 连接是否处于只读模式（只读时禁用「提交变更」）。 */
  readOnly?: boolean;
}

export function TablePendingBar({
  readOnly = false,
  setShowPendingSqlPreview,
  handleDiscardPendingEdits,
  handleCommitPendingEdits,
  handleCopyText,
  conn,
  tab,
  pendingInsertCount,
  pendingRowCount,
  pendingCellCount,
  totalPendingOps,
  isCommittingTab,
  previewPlan,
  previewSqlStatements,
  previewSqlText,
  sqlPreviewOpen,
}: TablePendingBarProps) {
  return (
    <div className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" />
          <span className="font-semibold text-amber-300">
            待提交变更：
            {pendingInsertCount > 0 && `新增 ${pendingInsertCount} 行`}
            {pendingInsertCount > 0 && pendingCellCount > 0 && " · "}
            {pendingCellCount > 0 &&
              `修改 ${pendingCellCount} 处（共 ${pendingRowCount} 行）`}
          </span>
          {previewPlan?.hasNonPkFallback && (
            <span
              title={
                conn.kind === "mysql" || conn.kind === "mariadb"
                  ? "部分行未匹配到可用主键，将按全列等值条件并附加 LIMIT 1 更新"
                  : "部分行未匹配到可用主键（或主键为二进制列），将按全列等值条件定位更新"
              }
              className="rounded bg-amber-500/15 px-1.5 py-0.5 text-2xs font-medium text-amber-400"
            >
              无可用主键·全列匹配
            </span>
          )}
          <span className="hidden text-2xs text-slate-400 sm:inline">
            Tab 切列，Enter 暂存，Esc 取消，Ctrl+S 提交
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {previewSqlText && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                setShowPendingSqlPreview((prev) => ({
                  ...prev,
                  [tab.id]: !prev[tab.id],
                }))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
            >
              <Code2 className="h-3 w-3" />
              <span>{sqlPreviewOpen ? "收起 SQL" : "预览 SQL"}</span>
            </button>
          )}
          <button
            type="button"
            disabled={isCommittingTab}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => handleDiscardPendingEdits(tab.id)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-45"
          >
            <RotateCcw className="h-3 w-3" />
            <span>放弃变更</span>
          </button>
          <button
            type="button"
            disabled={isCommittingTab || readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleCommitPendingEdits(conn, tab)}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
          >
            {isCommittingTab ? (
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            <span>提交变更（{previewSqlStatements.length || totalPendingOps}）</span>
          </button>
        </div>
      </div>

      {sqlPreviewOpen && previewSqlText && (
        <div className="mt-2 rounded-lg border border-slate-800 bg-panel px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-2xs font-semibold uppercase tracking-wide text-slate-500">
              待执行 SQL（共 {previewSqlStatements.length} 条）
            </span>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleCopyText(previewSqlText, "待提交 SQL")}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <Copy className="h-3 w-3" />
              <span>复制 SQL</span>
            </button>
          </div>
          <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs leading-relaxed text-slate-200">
            {previewSqlText}
          </pre>
        </div>
      )}
    </div>
  );
}
