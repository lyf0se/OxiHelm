import {
  columnHasAutoDefault,
  isBinarySqlType,
  isBooleanSqlType,
} from "../devSqlMutation";
import { columnCellStyle } from "./gridLayout";
import type { GridDisplayColumn } from "./gridLayout";
import type { TableViewerTab } from "./helpers";
import type { PendingInsertRowSpec } from "../devSqlMutation";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import type {
  ActiveInlineCell,
  TableContextMenuState,
} from "./types";
import type { Dispatch, SetStateAction } from "react";

/**
 * 表数据网格顶部的行内待提交新增行区域（从 TableDataGrid 拆出，避免主网格文件膨胀）。
 *
 * 支持点击/Tab 连续录入、NULL/DEFAULT 切换、列冻结/列序/列宽布局，以及右键移除。
 */
export interface GridInsertRowsProps {
  conn: ConnectionSummary;
  tab: TableViewerTab;
  /** 原始列顺序（Tab 切列按原始顺序前进）。 */
  gridColumns: string[];
  displayColumns: GridDisplayColumn[];
  colMetaMap: Map<string, DbColumnMeta>;
  effectiveInserts: PendingInsertRowSpec[];
  activeCellInTab: ActiveInlineCell | null;
  selectedKeySet: Set<string>;
  rowHeight: number;
  cellPadClass: string;
  setActiveInlineCell: Dispatch<SetStateAction<ActiveInlineCell | null>>;
  setTableContextMenu: Dispatch<SetStateAction<TableContextMenuState | null>>;
  handleSelectTableRow: (
    tabId: string,
    rowKey: string,
    existingRowIndex: number | null,
    e?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => void;
  commitActiveInlineCell: (cell: ActiveInlineCell | null) => void;
  handleStartInsertCellEdit: (
    tab: TableViewerTab,
    insertRow: PendingInsertRowSpec,
    colIndex: number,
    colName: string,
    meta?: DbColumnMeta,
  ) => void;
}

export function GridInsertRows({
  conn,
  tab,
  gridColumns,
  displayColumns,
  colMetaMap,
  effectiveInserts,
  activeCellInTab,
  selectedKeySet,
  rowHeight,
  cellPadClass,
  setActiveInlineCell,
  setTableContextMenu,
  handleSelectTableRow,
  commitActiveInlineCell,
  handleStartInsertCellEdit,
}: GridInsertRowsProps) {
  return (
    <>
      {effectiveInserts.map((insRow) => {
        const insertKey = `new:${insRow.tempId}`;
        const isInsertSelected = selectedKeySet.has(insertKey);
        return (
          <tr
            key={insRow.tempId}
            style={{ height: rowHeight }}
            onContextMenu={(e) => {
              e.preventDefault();
              if (!isInsertSelected) {
                handleSelectTableRow(tab.id, insertKey, null);
              }
              setTableContextMenu({
                x: Math.min(e.clientX, window.innerWidth - 196),
                y: Math.min(e.clientY, window.innerHeight - 120),
                conn,
                tab,
                target: { kind: "insert", tempId: insRow.tempId },
              });
            }}
            className={`group transition ${isInsertSelected ? "bg-emerald-500/20" : "bg-emerald-500/[0.08] hover:bg-emerald-500/[0.13]"}`}
          >
            <td
              onClick={(e) => handleSelectTableRow(tab.id, insertKey, null, e)}
              title="单击选中此新增行（按删除按钮或右键可移除）"
              className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-emerald-500/30 px-1.5 py-1.5 text-center text-2xs font-bold leading-none ${isInsertSelected ? "bg-panel text-emerald-300 shadow-[inset_0_0_0_9999px_var(--oxi-success-soft)]" : "bg-panel text-emerald-400"}`}
            >
              NEW
            </td>
            {displayColumns.map((dcol) => {
              const cIdx = dcol.sourceIndex;
              const colName = dcol.name;
              const meta = colMetaMap.get(colName);
              const hasDefault = columnHasAutoDefault(conn.kind, meta);
              const canNull = meta?.nullable !== false;
              const isBinaryCol = isBinarySqlType(meta?.dataType);
              const field = insRow.fields[colName] ?? {
                value: "",
                isNull: canNull && !hasDefault,
                useDefault: hasDefault,
              };
              const isEditingThis = Boolean(
                activeCellInTab &&
                  activeCellInTab.kind === "insert" &&
                  activeCellInTab.tempId === insRow.tempId &&
                  activeCellInTab.colIndex === cIdx,
              );
              const frozenClass = dcol.frozen ? "sticky z-10" : "";

              if (isEditingThis && activeCellInTab && activeCellInTab.kind === "insert") {
                const isBool = isBooleanSqlType(meta?.dataType);
                const isMultiline = !isBool && activeCellInTab.value.includes("\n");

                const moveInsertTabColumn = (delta: number) => {
                  const updatedRow: PendingInsertRowSpec = {
                    ...insRow,
                    fields: {
                      ...insRow.fields,
                      [colName]: {
                        value: activeCellInTab.value,
                        isNull: activeCellInTab.isNull,
                        useDefault: activeCellInTab.useDefault,
                      },
                    },
                  };
                  commitActiveInlineCell(activeCellInTab);
                  let nextIdx = cIdx + delta;
                  while (nextIdx >= 0 && nextIdx < gridColumns.length) {
                    const nextCol = gridColumns[nextIdx];
                    const nextMeta = colMetaMap.get(nextCol);
                    if (!isBinarySqlType(nextMeta?.dataType)) {
                      handleStartInsertCellEdit(tab, updatedRow, nextIdx, nextCol, nextMeta);
                      return;
                    }
                    nextIdx += delta;
                  }
                };

                return (
                  <td
                    key={colName}
                    style={columnCellStyle(dcol)}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    className={`min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent ${frozenClass}`}
                  >
                    <div className="flex items-center gap-1">
                      {isBool ? (
                        <select
                          autoFocus
                          aria-label={`新增录入 ${colName}`}
                          value={
                            activeCellInTab.useDefault
                              ? "__DEFAULT__"
                              : activeCellInTab.isNull
                                ? "__NULL__"
                                : activeCellInTab.value.trim().toLowerCase() === "true"
                                  ? "true"
                                  : "false"
                          }
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v === "__DEFAULT__") {
                              setActiveInlineCell((cur) =>
                                cur && cur.kind === "insert"
                                  ? { ...cur, useDefault: true, isNull: false, value: "" }
                                  : cur,
                              );
                            } else if (v === "__NULL__") {
                              setActiveInlineCell((cur) =>
                                cur && cur.kind === "insert"
                                  ? { ...cur, useDefault: false, isNull: true, value: "" }
                                  : cur,
                              );
                            } else {
                              setActiveInlineCell((cur) =>
                                cur && cur.kind === "insert"
                                  ? { ...cur, useDefault: false, isNull: false, value: v }
                                  : cur,
                              );
                            }
                          }}
                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitActiveInlineCell(activeCellInTab);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setActiveInlineCell(null);
                            } else if (e.key === "Tab") {
                              e.preventDefault();
                              moveInsertTabColumn(e.shiftKey ? -1 : 1);
                            }
                          }}
                          className="min-w-[88px] flex-1 rounded border border-accent/60 bg-panel px-1.5 py-0.5 font-mono text-xs text-slate-100 outline-none"
                        >
                          {hasDefault && <option value="__DEFAULT__">DEFAULT</option>}
                          <option value="true">TRUE</option>
                          <option value="false">FALSE</option>
                          {canNull && <option value="__NULL__">NULL</option>}
                        </select>
                      ) : isMultiline ? (
                        <textarea
                          autoFocus
                          rows={2}
                          aria-label={`新增录入 ${colName}`}
                          value={
                            activeCellInTab.isNull || activeCellInTab.useDefault
                              ? ""
                              : activeCellInTab.value
                          }
                          placeholder={
                            activeCellInTab.useDefault
                              ? "DEFAULT（输入覆盖）"
                              : activeCellInTab.isNull
                                ? "NULL（输入赋值）"
                                : "Ctrl+Enter 暂存"
                          }
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) =>
                            setActiveInlineCell((cur) =>
                              cur && cur.kind === "insert"
                                ? {
                                    ...cur,
                                    value: e.target.value,
                                    isNull: false,
                                    useDefault: false,
                                  }
                                : cur,
                            )
                          }
                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                              e.preventDefault();
                              commitActiveInlineCell(activeCellInTab);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setActiveInlineCell(null);
                            }
                          }}
                          className="min-w-[160px] flex-1 resize-y rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                        />
                      ) : (
                        <input
                          autoFocus
                          type="text"
                          aria-label={`新增录入 ${colName}`}
                          value={
                            activeCellInTab.isNull || activeCellInTab.useDefault
                              ? ""
                              : activeCellInTab.value
                          }
                          placeholder={
                            activeCellInTab.useDefault
                              ? "DEFAULT（输入覆盖）"
                              : activeCellInTab.isNull
                                ? "NULL（输入赋值）"
                                : `输入 ${colName}`
                          }
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) =>
                            setActiveInlineCell((cur) =>
                              cur && cur.kind === "insert"
                                ? {
                                    ...cur,
                                    value: e.target.value,
                                    isNull: false,
                                    useDefault: false,
                                  }
                                : cur,
                            )
                          }
                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitActiveInlineCell(activeCellInTab);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setActiveInlineCell(null);
                            } else if (e.key === "Tab") {
                              e.preventDefault();
                              moveInsertTabColumn(e.shiftKey ? -1 : 1);
                            }
                          }}
                          className="min-w-[96px] flex-1 rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                        />
                      )}
                      {!isBool && hasDefault && (
                        <button
                          type="button"
                          title="使用数据库默认值"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() =>
                            setActiveInlineCell((cur) =>
                              cur && cur.kind === "insert"
                                ? {
                                    ...cur,
                                    useDefault: !cur.useDefault,
                                    isNull: false,
                                  }
                                : cur,
                            )
                          }
                          className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${activeCellInTab.useDefault ? "border-accent/50 bg-accent-soft text-accent" : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"}`}
                        >
                          DEF
                        </button>
                      )}
                      {!isBool && canNull && (
                        <button
                          type="button"
                          title="切换为 NULL"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() =>
                            setActiveInlineCell((cur) =>
                              cur && cur.kind === "insert"
                                ? { ...cur, isNull: !cur.isNull, useDefault: false }
                                : cur,
                            )
                          }
                          className={`shrink-0 rounded border px-1 py-0.5 font-mono text-2xs font-medium ${activeCellInTab.isNull && !activeCellInTab.useDefault ? "border-amber-500/50 bg-amber-500/20 text-amber-400" : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"}`}
                        >
                          NULL
                        </button>
                      )}
                    </div>
                  </td>
                );
              }

              return (
                <td
                  key={colName}
                  style={columnCellStyle(dcol)}
                  onClick={(e) => {
                    handleSelectTableRow(tab.id, insertKey, null, e);
                    handleStartInsertCellEdit(tab, insRow, cIdx, colName, meta);
                  }}
                  title={
                    isBinaryCol
                      ? "二进制列暂不支持行内录入"
                      : "点击直接录入该字段值（Tab 切换下一列，右键可移除此行）"
                  }
                  className={`truncate whitespace-nowrap border-b border-r border-emerald-500/25 px-3 ${cellPadClass} ${dcol.frozen ? "sticky z-10 bg-panel" : "max-w-xs"} cursor-text`}
                >
                  {field.useDefault ? (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent">
                      DEFAULT
                    </span>
                  ) : field.isNull ? (
                    <span className="rounded bg-elevated px-1.5 py-0.5 text-2xs italic text-slate-500">
                      NULL
                    </span>
                  ) : field.value === "" ? (
                    meta?.nullable === false ? (
                      <span className="text-2xs italic text-red-400/80">
                        必填，点击输入
                      </span>
                    ) : (
                      <span className="text-2xs italic text-slate-500">
                        &quot;&quot;
                      </span>
                    )
                  ) : (
                    <span className="font-medium text-emerald-300">{field.value}</span>
                  )}
                </td>
              );
            })}
          </tr>
        );
      })}
    </>
  );
}
