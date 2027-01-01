import { Braces, Code2, Copy, FileSpreadsheet, FileText, Pencil, RotateCcw, Table2, Trash2 } from "lucide-react";
import { isBinaryPlaceholder, isBinarySqlType } from "../devSqlMutation";
import {
  formatRowsAsInsertSql,
  formatRowsAsJson,
  formatRowsAsMarkdown,
  formatRowsAsTsv,
} from "./gridFormatters";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import type { TableContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";

/**
 * 表数据网格的行/单元格右键菜单。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface TableContextMenuProps {
  selectedRowKeysByTab: Record<string, string[]>;
  tableContextMenu: TableContextMenuState;
  setTableContextMenu: Dispatch<SetStateAction<TableContextMenuState | null>>;
  handleOpenEditRow: (
    conn: ConnectionSummary,
    tab: TableViewerTab,
    row: unknown[],
    focusColumn?: string | null,
  ) => Promise<void>;
  handleDeleteRowSelection: (
    conn: ConnectionSummary,
    tab: TableViewerTab,
    keys: string[],
  ) => Promise<void>;
  handleStartInlineEdit: (
    tab: TableViewerTab,
    rowIndex: number,
    colIndex: number,
    colName: string,
    originalCell: unknown,
    meta?: DbColumnMeta,
  ) => void;
  handleRemovePendingInsertRow: (tabId: string, tempId: string) => void;
  handleDiscardPendingEdits: (tabId: string, rowIndex?: number) => void;
  handleCopyText: (text: string, label: string) => Promise<void>;
  handleOpenCellInspector: (
    tab: TableViewerTab,
    rowIndex: number,
    colIndex: number,
    colName: string,
    originalRaw: unknown,
    meta?: DbColumnMeta,
  ) => void;
  /**
   * 将选中（或右键命中）行克隆为待提交的新增草稿行（可选；缺省隐藏菜单项，主线程在 DevWorkbench 接线）。
   * `rows` 为整行数组，`startColIndex` 固定为 0。
   */
  onCloneRows?: (rows: unknown[][], startColIndex: number) => void;
}

export function TableContextMenu({
  selectedRowKeysByTab,
  tableContextMenu,
  setTableContextMenu,
  handleOpenEditRow,
  handleDeleteRowSelection,
  handleStartInlineEdit,
  handleRemovePendingInsertRow,
  handleDiscardPendingEdits,
  handleCopyText,
  handleOpenCellInspector,
  onCloneRows,
}: TableContextMenuProps) {
  return (
    <div
      role="menu"
      style={{ left: tableContextMenu.x, top: tableContextMenu.y }}
      onMouseDown={(e) => e.stopPropagation()}
      className="fixed z-50 w-48 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
    >
      {tableContextMenu.target.kind === "insert" ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            const { tab, target } = tableContextMenu;
            setTableContextMenu(null);
            if (target.kind === "insert") {
              handleRemovePendingInsertRow(tab.id, target.tempId);
            }
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15"
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0" />
          <span>移除此新增行</span>
        </button>
      ) : (
        (() => {
          const { conn, tab, target } = tableContextMenu;
          const readOnly = isReadOnlyConnection(conn);
          const curSelected = selectedRowKeysByTab[tab.id] ?? [];
          const targetKey = `row:${target.rowIndex}`;
          const deleteKeys =
            curSelected.length > 1 && curSelected.includes(targetKey)
              ? curSelected
              : [targetKey];
          const isBin =
            isBinaryPlaceholder(target.cellRaw) || isBinarySqlType(target.meta?.dataType);
          const gridColumns =
            tab.result && tab.result.columns.length > 0
              ? tab.result.columns
              : (tab.structure?.columns.map((c) => c.name) ?? []);
          const colMetaMap = new Map<string, DbColumnMeta>();
          for (const col of tab.structure?.columns ?? []) {
            colMetaMap.set(col.name, col);
          }
          const copyRows: unknown[][] = (() => {
            const allRows = tab.result?.rows ?? [];
            const selectedIndices = deleteKeys
              .filter((k) => k.startsWith("row:"))
              .map((k) => Number(k.slice(4)))
              .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < allRows.length)
              .sort((a, b) => a - b);
            if (selectedIndices.length > 0) {
              return selectedIndices.map((idx) => allRows[idx]);
            }
            return [target.row];
          })();
          const copySuffix = copyRows.length > 1 ? `（${copyRows.length} 行）` : "";
          return (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  handleOpenCellInspector(
                    tab,
                    target.rowIndex,
                    target.colIndex,
                    target.colName,
                    target.cellRaw,
                    target.meta,
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <Braces className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span>{readOnly ? "查看详情" : "查看 / 编辑详情"}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  void handleCopyText(target.cellText, "单元格内容");
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>复制单元格内容</span>
              </button>
              <div className="my-1 border-t border-slate-800" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  const sql = formatRowsAsInsertSql(
                    conn.kind,
                    tab.database,
                    tab.tableName,
                    gridColumns,
                    copyRows,
                    colMetaMap,
                  );
                  void handleCopyText(sql, `INSERT SQL${copySuffix}`);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <Code2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>复制为 INSERT SQL{copySuffix}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  void handleCopyText(
                    formatRowsAsJson(gridColumns, copyRows),
                    `JSON${copySuffix}`,
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <Braces className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>复制为 JSON{copySuffix}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  void handleCopyText(
                    formatRowsAsMarkdown(gridColumns, copyRows),
                    `Markdown 表格${copySuffix}`,
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>复制为 Markdown{copySuffix}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setTableContextMenu(null);
                  void handleCopyText(
                    formatRowsAsTsv(gridColumns, copyRows),
                    `TSV${copySuffix}`,
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>复制为 TSV{copySuffix}</span>
              </button>
              {onCloneRows && !tab.isView && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={readOnly}
                  title={
                    readOnly
                      ? READ_ONLY_TOOLTIP
                      : "将选中行克隆为待提交的新增草稿行（不直接写库）"
                  }
                  onClick={() => {
                    setTableContextMenu(null);
                    onCloneRows(copyRows, 0);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>克隆为新行{copySuffix}</span>
                </button>
              )}
              <div className="my-1 border-t border-slate-800" />
              {!tab.isView && !isBin && target.colName && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={readOnly}
                  title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                  onClick={() => {
                    setTableContextMenu(null);
                    handleStartInlineEdit(
                      tab,
                      target.rowIndex,
                      target.colIndex,
                      target.colName,
                      target.cellRaw,
                      target.meta,
                    );
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Pencil className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>编辑此单元格</span>
                </button>
              )}
              {!tab.isView && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={readOnly}
                  title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                  onClick={() => {
                    setTableContextMenu(null);
                    void handleOpenEditRow(conn, tab, target.row, target.colName);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Table2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>表单编辑整行</span>
                </button>
              )}
              {!tab.isView && target.hasPending && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setTableContextMenu(null);
                    handleDiscardPendingEdits(tab.id, target.rowIndex);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-amber-400 hover:bg-amber-500/15"
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                  <span>撤销本行修改</span>
                </button>
              )}
              {!tab.isView && (
                <>
                  <div className="my-1 border-t border-slate-800" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={readOnly}
                    title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                    onClick={() => {
                      setTableContextMenu(null);
                      void handleDeleteRowSelection(conn, tab, deleteKeys);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {deleteKeys.length > 1
                        ? `删除选中的 ${deleteKeys.length} 行`
                        : "删除此行"}
                    </span>
                  </button>
                </>
              )}
            </>
          );
        })()
      )}
    </div>
  );
}
