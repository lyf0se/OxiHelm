import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Braces,
  Copy,
  Hash,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { ModalBackdrop } from "./ModalBackdrop";
import {
  buildRowWhereClause,
  buildTableInsertSql,
  buildTableUpdateSql,
  columnHasAutoDefault,
  isBinaryPlaceholder,
  isBooleanSqlType,
  isJsonSqlType,
  isMultilineOrLongSqlType,
  rowCellToEditorDraft,
  type InsertFieldSpec,
  type UpdateFieldSpec,
} from "../modules/devSqlMutation";
import type {
  ConnectionSummary,
  DbColumnMeta,
  DbTableStructure,
} from "../types/oxihelm";

interface FieldDraftState {
  value: string;
  isNull: boolean;
  useDefault: boolean;
}

export interface TableRowEditorModalProps {
  mode: "insert" | "edit";
  connection: ConnectionSummary;
  database: string;
  tableName: string;
  columns: string[];
  colMetaMap: Map<string, DbColumnMeta>;
  originalRow?: unknown[];
  originalColumns?: string[];
  structure: DbTableStructure | null;
  focusColumn?: string | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (sql: string) => void;
  onCopySql: (sql: string) => void;
}

/**
 * 数据库表记录新增 / 修改弹窗：
 * - 支持自动识别主键、自增/默认值列、可空 NULL 开关、布尔快捷切换与 JSON 格式化；
 * - 修改模式仅对实际改动的列生成 `UPDATE ... SET ... WHERE ...`，避免误覆盖未动字段与二进制列；
 * - 底部实时预览将执行的 SQL，执行出错时保留已填内容便于直接修正重试。
 */
export function TableRowEditorModal({
  mode,
  connection,
  database,
  tableName,
  columns,
  colMetaMap,
  originalRow,
  originalColumns,
  structure,
  focusColumn,
  submitting,
  error,
  onClose,
  onSubmit,
  onCopySql,
}: TableRowEditorModalProps) {
  const initialDrafts = useMemo(() => {
    const map: Record<string, FieldDraftState> = {};
    if (mode === "edit" && originalRow) {
      const idxMap = new Map<string, number>();
      (originalColumns ?? columns).forEach((col, i) => idxMap.set(col, i));
      for (const col of columns) {
        const idx = idxMap.get(col);
        const raw = idx !== undefined ? originalRow[idx] : undefined;
        const draft = rowCellToEditorDraft(raw);
        map[col] = { value: draft.value, isNull: draft.isNull, useDefault: false };
      }
    } else {
      for (const col of columns) {
        const meta = colMetaMap.get(col);
        const hasDefault = columnHasAutoDefault(connection.kind, meta);
        const defaultNull = !hasDefault && meta?.nullable === true;
        map[col] = {
          value: "",
          isNull: defaultNull,
          useDefault: hasDefault,
        };
      }
    }
    return map;
  }, [mode, originalRow, originalColumns, columns, colMetaMap, connection.kind]);

  const [drafts, setDrafts] = useState<Record<string, FieldDraftState>>(initialDrafts);
  const [filterText, setFilterText] = useState("");
  const [jsonWarnByCol, setJsonWarnByCol] = useState<Record<string, string>>({});
  const fieldRefs = useRef<Record<string, HTMLInputElement | HTMLTextAreaElement | null>>({});

  useEffect(() => {
    setDrafts(initialDrafts);
    setJsonWarnByCol({});
  }, [initialDrafts]);

  useEffect(() => {
    if (!focusColumn) return;
    const timer = window.setTimeout(() => {
      const el = fieldRefs.current[focusColumn];
      if (el) {
        el.scrollIntoView?.({ block: "center", behavior: "smooth" });
        el.focus();
        if ("select" in el && typeof el.select === "function") {
          el.select();
        }
      }
    }, 30);
    return () => window.clearTimeout(timer);
  }, [focusColumn]);

  const whereInfo = useMemo(() => {
    if (mode !== "edit" || !originalRow) return null;
    return buildRowWhereClause(
      connection.kind,
      originalColumns ?? columns,
      originalRow,
      structure,
    );
  }, [mode, connection.kind, originalColumns, columns, originalRow, structure]);

  const changedColumns = useMemo(() => {
    if (mode !== "edit") return new Set<string>();
    const set = new Set<string>();
    for (const col of columns) {
      const cur = drafts[col];
      const init = initialDrafts[col];
      if (!cur || !init) continue;
      if (cur.isNull !== init.isNull || (!cur.isNull && cur.value !== init.value)) {
        set.add(col);
      }
    }
    return set;
  }, [mode, columns, drafts, initialDrafts]);

  const generatedSql = useMemo(() => {
    if (mode === "insert") {
      const specs: InsertFieldSpec[] = columns.map((col) => {
        const d = drafts[col] ?? { value: "", isNull: false, useDefault: false };
        return {
          column: col,
          value: d.value,
          isNull: d.isNull,
          useDefault: d.useDefault,
          meta: colMetaMap.get(col),
        };
      });
      return buildTableInsertSql(connection.kind, database, tableName, specs).sql;
    }

    if (!whereInfo || changedColumns.size === 0) return null;
    const changes: UpdateFieldSpec[] = columns
      .filter((col) => changedColumns.has(col))
      .map((col) => {
        const d = drafts[col];
        return {
          column: col,
          value: d.value,
          isNull: d.isNull,
          meta: colMetaMap.get(col),
        };
      });
    return buildTableUpdateSql(
      connection.kind,
      database,
      tableName,
      changes,
      whereInfo.clause,
      whereInfo.usedPrimaryKey,
    );
  }, [mode, columns, drafts, colMetaMap, connection.kind, database, tableName, whereInfo, changedColumns]);

  const visibleColumns = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return columns;
    return columns.filter((col) => {
      const meta = colMetaMap.get(col);
      return (
        col.toLowerCase().includes(q) ||
        (meta?.dataType ?? "").toLowerCase().includes(q) ||
        (meta?.comment ?? "").toLowerCase().includes(q)
      );
    });
  }, [columns, colMetaMap, filterText]);

  const updateField = (col: string, patch: Partial<FieldDraftState>) => {
    setDrafts((prev) => ({
      ...prev,
      [col]: { ...(prev[col] ?? { value: "", isNull: false, useDefault: false }), ...patch },
    }));
    if (jsonWarnByCol[col]) {
      setJsonWarnByCol((prev) => {
        const next = { ...prev };
        delete next[col];
        return next;
      });
    }
  };

  const handleFormatJson = (col: string) => {
    const cur = drafts[col];
    if (!cur || cur.isNull || !cur.value.trim()) return;
    try {
      const parsed = JSON.parse(cur.value);
      updateField(col, {
        value: JSON.stringify(parsed, null, 2),
        isNull: false,
        useDefault: false,
      });
    } catch (e) {
      setJsonWarnByCol((prev) => ({
        ...prev,
        [col]: `JSON 语法无效：${e instanceof Error ? e.message : String(e)}`,
      }));
    }
  };

  const canSubmit = Boolean(generatedSql) && !submitting;
  const isMysqlLike = connection.kind === "mysql" || connection.kind === "mariadb";

  const handleConfirm = () => {
    if (!canSubmit || !generatedSql) return;
    onSubmit(generatedSql);
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "insert" ? "新增数据记录" : "修改数据记录"}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canSubmit) {
            e.preventDefault();
            handleConfirm();
          } else if (e.key === "Escape" && !submitting) {
            e.preventDefault();
            onClose();
          }
        }}
        className="flex max-h-[86vh] w-full max-w-[720px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
      >
        {/* 弹窗头部 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              {mode === "insert" ? <Plus className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-slate-100">
                  {mode === "insert" ? "新增数据记录" : "修改数据记录"}
                </h3>
                <span className="rounded-full bg-elevated px-2 py-0.5 font-mono text-[10px] text-slate-400">
                  {columns.length} 字段
                </span>
                {mode === "edit" && changedColumns.size > 0 && (
                  <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent">
                    已修改 {changedColumns.size} 项
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                {connection.name} &gt; {database || "main"} &gt; {tableName}
              </div>
            </div>
          </div>

          <button
            type="button"
            aria-label="关闭编辑弹窗"
            disabled={submitting}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 无主键警告 / 搜索过滤栏 */}
        {(mode === "edit" && (!whereInfo || !whereInfo.usedPrimaryKey)) || columns.length >= 8 ? (
          <div className="shrink-0 space-y-2 border-b border-slate-800/80 bg-elevated/25 px-5 py-2.5">
            {mode === "edit" && !whereInfo && (
              <div className="flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  当前表缺少主键且无可精确比对的字段，无法安全生成 UPDATE 条件，请在 SQL 查询页手动更新。
                </span>
              </div>
            )}
            {mode === "edit" && whereInfo && !whereInfo.usedPrimaryKey && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  未检测到主键，将按原行可比对字段匹配定位
                  {isMysqlLike
                    ? "（已自动附加 LIMIT 1 保护）"
                    : "；若表中存在完全相同的重复行，可能同时更新多条记录"}
                  。
                </span>
              </div>
            )}
            {columns.length >= 8 && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="搜索字段名、数据类型或注释..."
                  className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-8 pr-3 text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            )}
          </div>
        ) : null}

        {/* 字段列表主体 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {visibleColumns.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              未找到匹配「{filterText}」的字段
            </div>
          ) : (
            visibleColumns.map((col) => {
              const meta = colMetaMap.get(col);
              const draft = drafts[col] ?? { value: "", isNull: false, useDefault: false };
              const initDraft = initialDrafts[col];
              const isChanged = changedColumns.has(col);
              const hasDefault = columnHasAutoDefault(connection.kind, meta);
              const isRequired =
                mode === "insert" && meta?.nullable === false && !hasDefault;
              const isBool = isBooleanSqlType(meta?.dataType);
              const isJson = isJsonSqlType(meta?.dataType);
              const isBinaryValue =
                mode === "edit" &&
                !isChanged &&
                !draft.isNull &&
                isBinaryPlaceholder(draft.value);
              const useTextarea =
                !isBool &&
                (isJson ||
                  isMultilineOrLongSqlType(meta?.dataType) ||
                  draft.value.includes("\n") ||
                  draft.value.length > 90);
              const isFocusedCol = focusColumn === col;

              const placeholderText = draft.useDefault
                ? `使用数据库默认值${meta?.defaultValue ? `（${meta.defaultValue}）` : ""}`
                : draft.isNull
                  ? "NULL（直接输入即可填入值）"
                  : meta?.defaultValue
                    ? `默认：${meta.defaultValue}`
                    : `输入 ${col} 的值`;

              return (
                <div
                  key={col}
                  className={`rounded-xl border px-3.5 py-2.5 transition ${
                    isChanged
                      ? "border-accent/55 bg-accent-soft/20"
                      : isFocusedCol
                        ? "border-accent/40 bg-panel"
                        : "border-slate-800/90 bg-panel/70"
                  }`}
                >
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {meta?.isPrimaryKey && (
                        <Hash className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                      )}
                      <span className="font-mono text-xs font-semibold text-slate-100">
                        {col}
                      </span>
                      {meta?.dataType && (
                        <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          {meta.dataType}
                        </span>
                      )}
                      {isRequired && (
                        <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-medium text-red-400">
                          必填
                        </span>
                      )}
                      {isChanged && (
                        <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          已修改
                        </span>
                      )}
                      {meta?.comment && (
                        <span
                          className="max-w-[240px] truncate text-[11px] text-slate-500"
                          title={meta.comment}
                        >
                          {meta.comment}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {isJson && !draft.isNull && !draft.useDefault && draft.value.trim() && (
                        <button
                          type="button"
                          onClick={() => handleFormatJson(col)}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-elevated/80 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-elevated hover:text-slate-100"
                          title="格式化 JSON"
                        >
                          <Braces className="h-2.5 w-2.5" />
                          <span>格式化</span>
                        </button>
                      )}
                      {mode === "insert" && hasDefault && (
                        <button
                          type="button"
                          onClick={() =>
                            updateField(col, {
                              useDefault: !draft.useDefault,
                              isNull: false,
                            })
                          }
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
                            draft.useDefault
                              ? "border-accent/50 bg-accent-soft text-accent"
                              : "border-slate-700 bg-elevated/70 text-slate-400 hover:text-slate-100"
                          }`}
                        >
                          默认值
                        </button>
                      )}
                      {meta?.nullable !== false && (
                        <button
                          type="button"
                          onClick={() =>
                            updateField(col, {
                              isNull: !draft.isNull,
                              useDefault: false,
                            })
                          }
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium transition ${
                            draft.isNull && !draft.useDefault
                              ? "border-amber-500/45 bg-amber-500/15 text-amber-400"
                              : "border-slate-700 bg-elevated/70 text-slate-400 hover:text-slate-100"
                          }`}
                        >
                          NULL
                        </button>
                      )}
                      {mode === "edit" && isChanged && initDraft && (
                        <button
                          type="button"
                          title="还原该字段原值"
                          onClick={() => updateField(col, { ...initDraft })}
                          className="rounded border border-slate-700 bg-elevated/70 p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isBool ? (
                    <div className="flex items-center gap-1.5">
                      {(["true", "false"] as const).map((boolVal) => {
                        const active =
                          !draft.isNull &&
                          !draft.useDefault &&
                          draft.value.trim().toLowerCase() === boolVal;
                        return (
                          <button
                            key={boolVal}
                            type="button"
                            onClick={() =>
                              updateField(col, {
                                value: boolVal,
                                isNull: false,
                                useDefault: false,
                              })
                            }
                            className={`rounded-lg border px-3 py-1 font-mono text-xs font-medium uppercase transition ${
                              active
                                ? "border-accent bg-accent text-accent-fg"
                                : "border-slate-700 bg-surface text-slate-300 hover:bg-elevated"
                            }`}
                          >
                            {boolVal}
                          </button>
                        );
                      })}
                      {(draft.isNull || draft.useDefault) && (
                        <span className="ml-1 text-[11px] italic text-slate-500">
                          当前为 {draft.useDefault ? "数据库默认值" : "NULL"}
                        </span>
                      )}
                    </div>
                  ) : useTextarea ? (
                    <textarea
                      ref={(el) => {
                        fieldRefs.current[col] = el;
                      }}
                      aria-label={`字段 ${col}`}
                      rows={3}
                      value={draft.isNull || draft.useDefault ? "" : draft.value}
                      placeholder={placeholderText}
                      onChange={(e) =>
                        updateField(col, {
                          value: e.target.value,
                          isNull: false,
                          useDefault: false,
                        })
                      }
                      className={`w-full resize-y rounded-lg border bg-surface px-2.5 py-1.5 font-mono text-xs outline-none transition focus:border-accent ${
                        draft.isNull || draft.useDefault
                          ? "border-slate-800 text-slate-400 placeholder:italic"
                          : "border-slate-700 text-slate-100"
                      }`}
                    />
                  ) : (
                    <input
                      ref={(el) => {
                        fieldRefs.current[col] = el;
                      }}
                      aria-label={`字段 ${col}`}
                      type="text"
                      value={draft.isNull || draft.useDefault ? "" : draft.value}
                      placeholder={placeholderText}
                      onChange={(e) =>
                        updateField(col, {
                          value: e.target.value,
                          isNull: false,
                          useDefault: false,
                        })
                      }
                      className={`w-full rounded-lg border bg-surface px-2.5 py-1.5 font-mono text-xs outline-none transition focus:border-accent ${
                        draft.isNull || draft.useDefault
                          ? "border-slate-800 text-slate-400 placeholder:italic"
                          : "border-slate-700 text-slate-100"
                      }`}
                    />
                  )}

                  {isBinaryValue && (
                    <div className="mt-1 text-[10px] text-slate-500">
                      原始二进制占位值：保持未修改即可避免覆盖原二进制内容。
                    </div>
                  )}
                  {jsonWarnByCol[col] && (
                    <div className="mt-1 text-[10px] text-amber-400">{jsonWarnByCol[col]}</div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* 底部错误提示 + SQL 实时预览 + 操作栏 */}
        <div className="shrink-0 space-y-2.5 border-t border-slate-800 bg-elevated/30 px-5 py-3.5">
          {error && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
            </div>
          )}

          <div className="rounded-xl border border-slate-800 bg-panel px-3 py-2">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                SQL 预览
              </span>
              {generatedSql && (
                <button
                  type="button"
                  onClick={() => onCopySql(generatedSql)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <Copy className="h-3 w-3" />
                  <span>复制 SQL</span>
                </button>
              )}
            </div>
            <pre className="max-h-20 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-slate-200">
              {generatedSql ??
                (mode === "edit" && !whereInfo
                  ? "无法构造安全的 WHERE 定位条件"
                  : "修改任意字段后将自动生成 UPDATE 语句")}
            </pre>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              按 <kbd className="rounded border border-slate-700 bg-panel px-1 py-0.5 font-mono text-[10px]">Ctrl+Enter</kbd> 快速提交，执行前经本地安全风控复核
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!canSubmit}
                onClick={handleConfirm}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
              >
                {submitting && <RefreshCw className="h-3.5 w-3.5 animate-spin" />}
                <span>
                  {mode === "insert"
                    ? "提交新增"
                    : changedColumns.size > 0
                      ? `保存修改（${changedColumns.size} 项）`
                      : "保存修改"}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
