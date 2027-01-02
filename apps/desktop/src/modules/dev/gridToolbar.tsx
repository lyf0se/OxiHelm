import { useState } from "react";
import {
  Copy,
  Download,
  Filter,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { buildTableSelectSql, exportResultJson } from "./helpers";
import { buildTableFullSelectSql, exportTableCsv, exportTableMarkdown, exportTableTsv } from "./gridExport";
import { selectedRowKeysToRows } from "./gridClipboard";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import type { ImeGate } from "../../lib/ime";
import type { TableViewerTab } from "./helpers";
import type { SqlIoModalState } from "./types";
import type {
  ConnectionSummary,
  DbTableStructure,
} from "../../types/oxihelm";
import type { Dispatch, RefObject, SetStateAction } from "react";

/**
 * 表查看器顶部筛选与导出工具栏（从 TableViewer 拆出，为新导出/克隆/筛选入口留出扩展空间）。
 */
export interface GridToolbarProps {
  conn: ConnectionSummary;
  tab: TableViewerTab;
  readOnly: boolean;
  selectedCount: number;
  selectedKeys: string[];
  imeGateRef: RefObject<ImeGate>;
  visualFilterOpen: boolean;
  activeVisualRuleCount: number;
  updateTableTab: (
    conn: ConnectionSummary,
    tabId: string,
    updater: (tab: TableViewerTab) => TableViewerTab,
  ) => void;
  runTableQuery: (conn: ConnectionSummary, snapshot: TableViewerTab) => Promise<void>;
  handleOpenInsertRow: (conn: ConnectionSummary, tab: TableViewerTab) => Promise<void>;
  handleDeleteRowSelection: (
    conn: ConnectionSummary,
    tab: TableViewerTab,
    keys: string[],
  ) => Promise<void>;
  handleNewQueryTab: (prefillSql?: string) => void;
  onToggleVisualFilter: () => void;
  onResetFilter: () => void;
  onOpenDataImport?: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    structure?: DbTableStructure | null,
  ) => void;
  setSqlIoModal: Dispatch<SetStateAction<SqlIoModalState | null>>;
  onCloneRows?: (rows: unknown[][], startColIndex: number) => void;
}

export function GridToolbar({
  conn,
  tab,
  readOnly,
  selectedCount,
  selectedKeys,
  imeGateRef,
  visualFilterOpen,
  activeVisualRuleCount,
  updateTableTab,
  runTableQuery,
  handleOpenInsertRow,
  handleDeleteRowSelection,
  handleNewQueryTab,
  onToggleVisualFilter,
  onResetFilter,
  onOpenDataImport,
  setSqlIoModal,
  onCloneRows,
}: GridToolbarProps) {
  const [exportingExcel, setExportingExcel] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const hasFilter = Boolean(tab.whereClause.trim() || tab.orderByClause.trim());
  const hasResult = Boolean(tab.result && tab.result.columns.length > 0);
  const clonableRows = selectedRowKeysToRows(selectedKeys, tab.result?.rows ?? []);

  const handleExportExcel = async () => {
    setExportError(null);
    setExportNotice(null);
    const built = buildTableFullSelectSql(
      conn.kind,
      tab.database,
      tab.tableName,
      tab.whereClause,
      tab.orderByClause,
    );
    if (!built.ok) {
      setExportError(built.error);
      return;
    }
    setExportingExcel(true);
    try {
      const savePath = await oxiBridge.pickSaveFile({
        title: "导出表数据到 Excel",
        defaultName: `${tab.tableName}_${Date.now()}.xlsx`,
        filterName: "Excel 工作簿",
        filterSpec: "*.xlsx",
      });
      if (!savePath) return;
      // 走独立导出通道（不复用 2000 行预览截断），按当前 WHERE / ORDER BY 导出全部行
      const res = await oxiBridge.dbExportExcel({
        connectionId: conn.id,
        database: tab.database || null,
        sql: built.sql,
        filePath: savePath,
        maxRows: null,
      });
      setExportNotice(res.truncated ? `已导出 ${res.rowCount} 行（${res.message}）` : res.message || `已导出 ${res.rowCount} 行到 Excel`);
    } catch (err) {
      setExportError(`导出 Excel 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingExcel(false);
    }
  };

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-800 bg-elevated/25 px-3 py-1.5 text-xs">
        <button
          type="button"
          disabled={readOnly || tab.isView || (tab.loading && !tab.structure && !tab.result)}
          title={readOnly ? READ_ONLY_TOOLTIP : tab.isView ? "视图不支持直接新增数据" : "在表顶部直接插入行内新记录"}
          onClick={() => void handleOpenInsertRow(conn, tab)}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新增行</span>
        </button>

        {!tab.isView && (
          <button
            type="button"
            disabled={readOnly || selectedCount === 0}
            title={readOnly ? READ_ONLY_TOOLTIP : selectedCount > 0 ? `删除已选中的 ${selectedCount} 行（也可右键任意行删除）` : "单击选中行（支持 Ctrl / Shift 多选），或右键任意行删除"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleDeleteRowSelection(conn, tab, selectedKeys)}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              selectedCount > 0
                ? "border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20"
                : "border-slate-700 bg-panel text-slate-500 opacity-50"
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{selectedCount > 1 ? `删除 (${selectedCount})` : "删除"}</span>
          </button>
        )}

        {onCloneRows && !tab.isView && (
          <button
            type="button"
            disabled={readOnly || clonableRows.length === 0}
            title={
              readOnly
                ? READ_ONLY_TOOLTIP
                : clonableRows.length > 0
                  ? `将选中的 ${clonableRows.length} 行克隆为待提交的新增草稿行（不直接写库）`
                  : "先单击选中要克隆的行（支持 Ctrl / Shift 多选）"
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (clonableRows.length > 0) onCloneRows(clonableRows, 0);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Copy className="h-3.5 w-3.5 text-slate-400" />
            <span>克隆为新行</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => handleNewQueryTab(buildTableSelectSql(conn.kind, tab.database, tab.tableName, tab.whereClause, tab.orderByClause, 1, tab.pageSize))}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
        >
          <span>新建查询</span>
        </button>

        <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-slate-800" />

        <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
          <span className="shrink-0 font-mono text-2xs font-semibold text-slate-500">WHERE</span>
          <input
            type="text"
            value={tab.whereClause}
            onChange={(e) =>
              updateTableTab(conn, tab.id, (t) => ({ ...t, whereClause: e.target.value }))
            }
            onCompositionStart={() => imeGateRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                const next = { ...tab, page: 1 };
                updateTableTab(conn, tab.id, () => next);
                void runTableQuery(conn, next);
              }
            }}
            placeholder="条件，例如 id > 0"
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
        </div>

        <div className="flex items-center gap-1.5">
          <span className="shrink-0 font-mono text-2xs font-semibold text-slate-500">ORDER BY</span>
          <input
            type="text"
            value={tab.orderByClause}
            onChange={(e) =>
              updateTableTab(conn, tab.id, (t) => ({ ...t, orderByClause: e.target.value }))
            }
            onCompositionStart={() => imeGateRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                const next = { ...tab, page: 1 };
                updateTableTab(conn, tab.id, () => next);
                void runTableQuery(conn, next);
              }
            }}
            placeholder="id DESC"
            className="w-32 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
        </div>

        <button
          type="button"
          onClick={onToggleVisualFilter}
          className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
            visualFilterOpen || activeVisualRuleCount > 0
              ? "border-accent/50 bg-accent-soft text-accent"
              : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated hover:text-slate-100"
          }`}
        >
          <Filter className="h-3 w-3" />
          <span>条件构建器</span>
          {activeVisualRuleCount > 0 && (
            <span className="rounded-full bg-accent px-1.5 text-2xs font-semibold text-accent-fg">
              {activeVisualRuleCount}
            </span>
          )}
        </button>

        <button
          type="button"
          disabled={tab.loading}
          onClick={() => {
            const next = { ...tab, page: 1 };
            updateTableTab(conn, tab.id, () => next);
            void runTableQuery(conn, next);
          }}
          className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          筛选
        </button>

        {hasFilter && (
          <button
            type="button"
            onClick={onResetFilter}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <RotateCcw className="h-3 w-3" />
            <span>重置</span>
          </button>
        )}

        <div className="ml-auto flex items-center gap-1">
          <span aria-hidden="true" className="mr-0.5 h-4 w-px shrink-0 bg-slate-800" />
          <button
            type="button"
            title="刷新表数据"
            disabled={tab.loading}
            onClick={() => void runTableQuery(conn, tab)}
            className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${tab.loading ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            disabled={!hasResult}
            title="导出当前页为 CSV（已启用电子表格公式注入防护）"
            onClick={() => tab.result && exportTableCsv(tab.result, tab.tableName)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            CSV
          </button>
          <button
            type="button"
            disabled={!hasResult}
            title="导出当前页为 TSV（已启用电子表格公式注入防护）"
            onClick={() => tab.result && exportTableTsv(tab.result, tab.tableName)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            TSV
          </button>
          <button
            type="button"
            disabled={!hasResult}
            title="导出当前页为 Markdown 表格"
            onClick={() => tab.result && exportTableMarkdown(tab.result, tab.tableName)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            Markdown
          </button>
          <button
            type="button"
            disabled={!hasResult}
            onClick={() => tab.result && exportResultJson(tab.result, tab.tableName)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            JSON
          </button>
          <button
            type="button"
            disabled={exportingExcel || tab.loading}
            title="按当前筛选条件导出全部行到 Excel (.xlsx，独立通道不受预览 2000 行截断)"
            onClick={() => void handleExportExcel()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            {exportingExcel ? "导出中..." : "Excel"}
          </button>
          {!tab.isView && onOpenDataImport && (
            <button
              type="button"
              disabled={readOnly}
              title={readOnly ? READ_ONLY_TOOLTIP : "向导式导入 CSV / JSON / NDJSON 数据到此表"}
              onClick={() => onOpenDataImport(conn, tab.database, tab.tableName, tab.structure)}
              className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent-soft/50 px-1.5 py-1 text-2xs font-medium text-accent hover:bg-accent-soft"
            >
              <Upload className="h-3 w-3" />
              导入
            </button>
          )}
          {!tab.isView && (
            <button
              type="button"
              title="将此表结构与数据流式导出为 .sql 转储文件"
              onClick={() =>
                setSqlIoModal({
                  mode: "dump",
                  conn,
                  database: tab.database,
                  initialTables: [tab.tableName],
                })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-1.5 py-1 text-2xs font-medium text-slate-300 hover:bg-elevated"
            >
              <Download className="h-3 w-3" />
              SQL
            </button>
          )}
        </div>
      </div>
      {exportError && (
        <div role="alert" className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1 text-2xs text-red-300">
          {exportError}
        </div>
      )}
      {exportNotice && (
        <div role="status" className="shrink-0 border-b border-emerald-500/30 bg-emerald-500/10 px-4 py-1 text-2xs text-emerald-300">
          {exportNotice}
        </div>
      )}
    </>
  );
}
