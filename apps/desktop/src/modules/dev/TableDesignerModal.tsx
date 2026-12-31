import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Code2,
  Copy,
  KeyRound,
  Link2,
  Play,
  Plus,
  RotateCcw,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { buildAlterTableDdl, buildCreateTableDdl, commonTypesForKind, defaultColumnType, defaultInitialColumns, hasBlockingDdlWarning, structureToDesignerDraft } from "./ddlBuilder";
import type {
  DesignerColumnDraft,
  DesignerForeignKeyDraft,
  DesignerIndexDraft,
} from "./ddlBuilder";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

const FK_REFERENTIAL_ACTIONS = ["", "NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"];
const SQLITE_FK_WARNING = "SQLite 不支持直接修改外键，请重建表";

/**
 * 可视化表结构设计器弹窗（新建表 / 编辑表结构 + 索引管理 + 外键管理 + 实时 DDL 预览）。
 *
 * 所有变更均生成标准 SQL 并经父级 `onExecuteDdl` 统一走服务端 L1/L2 风控弹窗确认后执行。
 */
export interface TableDesignerModalProps {
  mode: "create" | "alter";
  conn: ConnectionSummary;
  database: string;
  initialStructure?: DbTableStructure | null;
  onExecuteDdl: (
    conn: ConnectionSummary,
    database: string,
    statements: string[],
    targetTable: string,
  ) => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
  onClose: () => void;
}

export function TableDesignerModal({
  mode,
  conn,
  database,
  initialStructure,
  onExecuteDdl,
  onCopyText,
  onClose,
}: TableDesignerModalProps) {
  const initDraft = useMemo(() => {
    if (mode === "alter" && initialStructure) {
      return structureToDesignerDraft(initialStructure);
    }
    return {
      columns: defaultInitialColumns(conn.kind),
      indexes: [] as DesignerIndexDraft[],
      foreignKeys: [] as DesignerForeignKeyDraft[],
    };
  }, [mode, initialStructure, conn.kind]);

  const [tableName, setTableName] = useState(
    mode === "alter" ? (initialStructure?.table ?? "") : "",
  );
  const [columns, setColumns] = useState<DesignerColumnDraft[]>(initDraft.columns);
  const [indexes, setIndexes] = useState<DesignerIndexDraft[]>(initDraft.indexes);
  const [foreignKeys, setForeignKeys] = useState<DesignerForeignKeyDraft[]>(initDraft.foreignKeys);
  const [activeTab, setActiveTab] = useState<"columns" | "indexes" | "foreignKeys">("columns");
  const [submitting, setSubmitting] = useState(false);

  const typeOptions = useMemo(() => commonTypesForKind(conn.kind), [conn.kind]);
  const activeColNames = useMemo(
    () => columns.filter((c) => !c.deleted && c.name.trim()).map((c) => c.name.trim()),
    [columns],
  );
  const fkColOptions = useMemo(
    () =>
      Array.from(
        new Set([...activeColNames, ...foreignKeys.flatMap((fk) => fk.columns.map((c) => c.trim()))]),
      ).filter(Boolean),
    [activeColNames, foreignKeys],
  );
  const sqliteAlterFkDisabled = conn.kind === "sqlite" && mode === "alter";

  const ddlResult = useMemo(() => {
    if (mode === "create") {
      return buildCreateTableDdl(conn.kind, database, tableName, columns, indexes, foreignKeys);
    }
    if (!initialStructure) {
      return { statements: [], warnings: [] };
    }
    return buildAlterTableDdl(
      conn.kind,
      database,
      initialStructure.table,
      initialStructure,
      columns,
      indexes,
      foreignKeys,
    );
  }, [mode, conn.kind, database, tableName, initialStructure, columns, indexes, foreignKeys]);

  const previewSql = ddlResult.statements.join("\n\n");
  const sqliteFkBlocked = hasBlockingDdlWarning(ddlResult.warnings);

  const handleAddColumn = () => {
    setColumns((prev) => [
      ...prev,
      {
        id: `col-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: "",
        dataType: defaultColumnType(conn.kind),
        nullable: true,
        isPrimaryKey: false,
        autoIncrement: false,
        defaultValue: "",
        comment: "",
      },
    ]);
  };

  const handleUpdateColumn = (id: string, patch: Partial<DesignerColumnDraft>) => {
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const handleRemoveOrToggleColumn = (col: DesignerColumnDraft) => {
    if (col.originalName) {
      handleUpdateColumn(col.id, { deleted: !col.deleted });
    } else {
      setColumns((prev) => prev.filter((c) => c.id !== col.id));
    }
  };

  const handleAddIndex = () => {
    const firstCol = activeColNames[0] ?? "";
    const baseName = tableName.trim() || "tbl";
    setIndexes((prev) => [
      ...prev,
      {
        id: `idx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: `idx_${baseName}_${firstCol || prev.length + 1}`,
        columns: firstCol ? [firstCol] : [],
        isUnique: false,
      },
    ]);
  };

  const handleUpdateIndex = (id: string, patch: Partial<DesignerIndexDraft>) => {
    setIndexes((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  };

  const handleRemoveOrToggleIndex = (idx: DesignerIndexDraft) => {
    if (idx.originalName) {
      handleUpdateIndex(idx.id, { deleted: !idx.deleted });
    } else {
      setIndexes((prev) => prev.filter((i) => i.id !== idx.id));
    }
  };

  const handleAddForeignKey = () => {
    const firstCol = activeColNames[0] ?? "";
    const baseName = tableName.trim() || "tbl";
    setForeignKeys((prev) => [
      ...prev,
      {
        id: `fk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: `fk_${baseName}_${firstCol || prev.length + 1}`,
        columns: firstCol ? [firstCol] : [],
        referencedTable: "",
        referencedColumns: [],
        onDelete: "NO ACTION",
        onUpdate: "NO ACTION",
      },
    ]);
  };

  const handleUpdateForeignKey = (id: string, patch: Partial<DesignerForeignKeyDraft>) => {
    setForeignKeys((prev) => prev.map((fk) => (fk.id === id ? { ...fk, ...patch } : fk)));
  };

  const handleRemoveOrToggleForeignKey = (fk: DesignerForeignKeyDraft) => {
    if (sqliteAlterFkDisabled) return;
    if (fk.originalName) {
      handleUpdateForeignKey(fk.id, { deleted: !fk.deleted });
    } else {
      setForeignKeys((prev) => prev.filter((item) => item.id !== fk.id));
    }
  };

  const handleSubmit = async () => {
    if (sqliteFkBlocked || ddlResult.statements.length === 0) return;
    setSubmitting(true);
    try {
      await onExecuteDdl(
        conn,
        database,
        ddlResult.statements,
        mode === "create" ? tableName.trim() : (initialStructure?.table ?? tableName.trim()),
      );
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-label={mode === "create" ? "可视化新建表" : "可视化编辑表结构"}
        className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Table2 className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-slate-100">
              {mode === "create" ? "可视化新建表" : `编辑表结构 · ${initialStructure?.table ?? ""}`}
            </h3>
            <span className="rounded bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {conn.name} / {database || "main"}
            </span>
          </div>
          <button
            type="button"
            title="关闭设计器"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 表名与页签栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-elevated/30 px-5 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <label htmlFor="designer-table-name" className="text-slate-400">
              表名
            </label>
            <input
              id="designer-table-name"
              aria-label="表名"
              type="text"
              value={tableName}
              readOnly={mode === "alter"}
              onChange={(e) => setTableName(e.target.value)}
              placeholder="例如：orders"
              className="w-56 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent read-only:opacity-75"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveTab("columns")}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                activeTab === "columns"
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              字段 ({columns.filter((c) => !c.deleted).length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("indexes")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                activeTab === "indexes"
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              <KeyRound className="h-3 w-3" />
              <span>索引 ({indexes.filter((i) => !i.deleted).length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("foreignKeys")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                activeTab === "foreignKeys"
                  ? "bg-accent-soft text-accent"
                  : "text-slate-400 hover:bg-elevated hover:text-slate-100"
              }`}
            >
              <Link2 className="h-3 w-3" />
              <span>外键 ({foreignKeys.filter((fk) => !fk.deleted).length})</span>
            </button>
            {activeTab === "columns" && (
              <button
                type="button"
                onClick={handleAddColumn}
                className="ml-2 inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加字段</span>
              </button>
            )}
            {activeTab === "indexes" && (
              <button
                type="button"
                disabled={activeColNames.length === 0}
                onClick={handleAddIndex}
                className="ml-2 inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加索引</span>
              </button>
            )}
            {activeTab === "foreignKeys" && (
              <button
                type="button"
                disabled={activeColNames.length === 0 || sqliteAlterFkDisabled}
                title={sqliteAlterFkDisabled ? SQLITE_FK_WARNING : "新增外键约束"}
                onClick={handleAddForeignKey}
                className="ml-2 inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加外键</span>
              </button>
            )}
          </div>
        </div>

        <datalist id="oxihelm-sql-types">
          {typeOptions.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>

        {/* 主体编辑表格 */}
        <div className="min-h-0 flex-1 overflow-auto px-5 py-3">
          {activeTab === "columns" ? (
            <div className="overflow-hidden rounded-xl border border-slate-800">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-elevated/80 text-2xs text-slate-300">
                  <tr>
                    <th className="border-b border-r border-slate-800 px-2.5 py-2">字段名</th>
                    <th className="border-b border-r border-slate-800 px-2.5 py-2">数据类型</th>
                    <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">
                      主键
                    </th>
                    <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">
                      可空
                    </th>
                    <th className="w-12 border-b border-r border-slate-800 px-2 py-2 text-center">
                      自增
                    </th>
                    <th className="border-b border-r border-slate-800 px-2.5 py-2">默认值</th>
                    <th className="border-b border-r border-slate-800 px-2.5 py-2">注释</th>
                    <th className="w-12 border-b border-slate-800 px-2 py-2 text-center">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((col, idx) => (
                    <tr
                      key={col.id}
                      className={`border-b border-slate-800/70 ${
                        col.deleted
                          ? "bg-red-500/10 opacity-60 line-through"
                          : !col.originalName && mode === "alter"
                            ? "bg-emerald-500/5"
                            : ""
                      }`}
                    >
                      <td className="border-r border-slate-800/70 p-1.5">
                        <input
                          type="text"
                          aria-label={`字段 ${idx + 1} 名称`}
                          disabled={col.deleted}
                          value={col.name}
                          onChange={(e) => handleUpdateColumn(col.id, { name: e.target.value })}
                          placeholder="column_name"
                          className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5">
                        <input
                          type="text"
                          list="oxihelm-sql-types"
                          aria-label={`字段 ${idx + 1} 类型`}
                          disabled={col.deleted}
                          value={col.dataType}
                          onChange={(e) => handleUpdateColumn(col.id, { dataType: e.target.value })}
                          placeholder="VARCHAR(255)"
                          className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-accent outline-none focus:border-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5 text-center">
                        <input
                          type="checkbox"
                          aria-label={`字段 ${idx + 1} 主键`}
                          disabled={col.deleted || mode === "alter"}
                          checked={col.isPrimaryKey}
                          onChange={(e) =>
                            handleUpdateColumn(col.id, {
                              isPrimaryKey: e.target.checked,
                              nullable: e.target.checked ? false : col.nullable,
                            })
                          }
                          className="h-3.5 w-3.5 accent-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5 text-center">
                        <input
                          type="checkbox"
                          aria-label={`字段 ${idx + 1} 可空`}
                          disabled={col.deleted || col.isPrimaryKey}
                          checked={col.nullable}
                          onChange={(e) => handleUpdateColumn(col.id, { nullable: e.target.checked })}
                          className="h-3.5 w-3.5 accent-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5 text-center">
                        <input
                          type="checkbox"
                          aria-label={`字段 ${idx + 1} 自增`}
                          disabled={col.deleted || mode === "alter"}
                          checked={col.autoIncrement}
                          onChange={(e) =>
                            handleUpdateColumn(col.id, { autoIncrement: e.target.checked })
                          }
                          className="h-3.5 w-3.5 accent-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5">
                        <input
                          type="text"
                          aria-label={`字段 ${idx + 1} 默认值`}
                          disabled={col.deleted}
                          value={col.defaultValue}
                          onChange={(e) =>
                            handleUpdateColumn(col.id, { defaultValue: e.target.value })
                          }
                          placeholder="如 0 / CURRENT_TIMESTAMP"
                          className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent"
                        />
                      </td>
                      <td className="border-r border-slate-800/70 p-1.5">
                        <input
                          type="text"
                          aria-label={`字段 ${idx + 1} 注释`}
                          disabled={col.deleted}
                          value={col.comment}
                          onChange={(e) => handleUpdateColumn(col.id, { comment: e.target.value })}
                          placeholder="字段说明"
                          className="w-full rounded border border-slate-700/80 bg-panel px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent"
                        />
                      </td>
                      <td className="p-1.5 text-center">
                        <button
                          type="button"
                          title={col.deleted ? "撤销删除" : "删除字段"}
                          onClick={() => handleRemoveOrToggleColumn(col)}
                          className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                        >
                          {col.deleted ? (
                            <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : activeTab === "indexes" ? (
            <div className="space-y-2">
              {indexes.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                  暂无普通或唯一索引，点击右上角「添加索引」即可创建。
                </div>
              ) : (
                indexes.map((idxItem, i) => (
                  <div
                    key={idxItem.id}
                    className={`flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-panel/70 p-2.5 text-xs ${
                      idxItem.deleted ? "opacity-55 line-through" : ""
                    }`}
                  >
                    <input
                      type="text"
                      aria-label={`索引 ${i + 1} 名称`}
                      disabled={idxItem.deleted}
                      value={idxItem.name}
                      onChange={(e) => handleUpdateIndex(idxItem.id, { name: e.target.value })}
                      placeholder="idx_name"
                      className="w-44 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <label className="inline-flex cursor-pointer items-center gap-1 text-2xs text-slate-300">
                      <input
                        type="checkbox"
                        disabled={idxItem.deleted}
                        checked={idxItem.isUnique}
                        onChange={(e) =>
                          handleUpdateIndex(idxItem.id, { isUnique: e.target.checked })
                        }
                        className="h-3.5 w-3.5 accent-accent"
                      />
                      <span>UNIQUE</span>
                    </label>
                    <div className="flex flex-1 flex-wrap items-center gap-1">
                      {activeColNames.map((colName) => {
                        const checked = idxItem.columns.includes(colName);
                        return (
                          <button
                            key={colName}
                            type="button"
                            disabled={idxItem.deleted}
                            onClick={() => {
                              const nextCols = checked
                                ? idxItem.columns.filter((c) => c !== colName)
                                : [...idxItem.columns, colName];
                              handleUpdateIndex(idxItem.id, { columns: nextCols });
                            }}
                            className={`rounded-md border px-2 py-0.5 font-mono text-2xs transition ${
                              checked
                                ? "border-accent bg-accent-soft font-semibold text-accent"
                                : "border-slate-700 bg-surface text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            {colName}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      title={idxItem.deleted ? "撤销删除" : "删除索引"}
                      onClick={() => handleRemoveOrToggleIndex(idxItem)}
                      className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                    >
                      {idxItem.deleted ? (
                        <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {sqliteAlterFkDisabled && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-2xs text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{SQLITE_FK_WARNING}，外键编辑已禁用。</span>
                </div>
              )}
              {foreignKeys.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                  暂无外键约束，点击右上角「添加外键」即可创建。
                </div>
              ) : (
                foreignKeys.map((fk, i) => {
                  const disabled = fk.deleted || sqliteAlterFkDisabled;
                  return (
                    <div
                      key={fk.id}
                      className={`space-y-2 rounded-xl border border-slate-800 bg-panel/70 p-3 text-xs ${
                        fk.deleted ? "opacity-55 line-through" : ""
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                          <span>约束名</span>
                          <input
                            type="text"
                            aria-label={`外键 ${i + 1} 约束名`}
                            disabled={disabled}
                            value={fk.name}
                            onChange={(e) =>
                              handleUpdateForeignKey(fk.id, { name: e.target.value })
                            }
                            placeholder="fk_orders_user"
                            className="w-44 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                          <span>目标表</span>
                          <input
                            type="text"
                            aria-label={`外键 ${i + 1} 目标表`}
                            disabled={disabled}
                            value={fk.referencedTable}
                            onChange={(e) =>
                              handleUpdateForeignKey(fk.id, { referencedTable: e.target.value })
                            }
                            placeholder="users"
                            className="w-40 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-sky-300 outline-none focus:border-accent"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 text-2xs text-slate-400">
                          <span>目标列</span>
                          <input
                            type="text"
                            aria-label={`外键 ${i + 1} 目标列`}
                            disabled={disabled}
                            value={fk.referencedColumns.join(", ")}
                            onChange={(e) =>
                              handleUpdateForeignKey(fk.id, {
                                referencedColumns: e.target.value
                                  .split(",")
                                  .map((c) => c.trim())
                                  .filter(Boolean),
                              })
                            }
                            placeholder="id（逗号分隔，可留空引用主键）"
                            className="w-52 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-sky-300 outline-none focus:border-accent"
                          />
                        </label>
                        <button
                          type="button"
                          title={fk.deleted ? "撤销删除" : "删除外键"}
                          disabled={sqliteAlterFkDisabled}
                          onClick={() => handleRemoveOrToggleForeignKey(fk)}
                          className="ml-auto rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400 disabled:opacity-40"
                        >
                          {fk.deleted ? (
                            <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-2xs text-slate-400">
                        <span>本表列</span>
                        <div className="flex flex-1 flex-wrap items-center gap-1">
                          {fkColOptions.map((colName) => {
                            const checked = fk.columns.includes(colName);
                            return (
                              <button
                                key={colName}
                                type="button"
                                disabled={disabled}
                                aria-label={`外键 ${i + 1} 列 ${colName}`}
                                onClick={() => {
                                  const nextCols = checked
                                    ? fk.columns.filter((c) => c !== colName)
                                    : [...fk.columns, colName];
                                  handleUpdateForeignKey(fk.id, { columns: nextCols });
                                }}
                                className={`rounded-md border px-2 py-0.5 font-mono text-2xs transition ${
                                  checked
                                    ? "border-accent bg-accent-soft font-semibold text-accent"
                                    : "border-slate-700 bg-surface text-slate-400 hover:text-slate-200"
                                }`}
                              >
                                {colName}
                              </button>
                            );
                          })}
                        </div>
                        <select
                          aria-label={`外键 ${i + 1} ON DELETE`}
                          disabled={disabled}
                          value={fk.onDelete}
                          onChange={(e) =>
                            handleUpdateForeignKey(fk.id, { onDelete: e.target.value })
                          }
                          className="rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
                        >
                          {FK_REFERENTIAL_ACTIONS.map((action) => (
                            <option key={action || "none"} value={action}>
                              {action ? `ON DELETE ${action}` : "ON DELETE（默认）"}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label={`外键 ${i + 1} ON UPDATE`}
                          disabled={disabled}
                          value={fk.onUpdate}
                          onChange={(e) =>
                            handleUpdateForeignKey(fk.id, { onUpdate: e.target.value })
                          }
                          className="rounded-lg border border-slate-700 bg-surface px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
                        >
                          {FK_REFERENTIAL_ACTIONS.map((action) => (
                            <option key={action || "none"} value={action}>
                              {action ? `ON UPDATE ${action}` : "ON UPDATE（默认）"}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* 警告提示（含【阻断】级不支持项，存在时禁止提交保存） */}
          {ddlResult.warnings.length > 0 && (
            <div className="mt-3 space-y-1 rounded-xl border border-amber-500/35 bg-amber-500/10 p-2.5 text-2xs text-amber-300">
              {ddlResult.warnings.map((w) => (
                <div key={w} className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* 实时 DDL 预览区 */}
          <div className="mt-4 overflow-hidden rounded-xl border border-slate-800 bg-code">
            <div className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5 text-2xs text-slate-400">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-300">
                <Code2 className="h-3.5 w-3.5 text-accent" />
                <span>实时 DDL 预览（{ddlResult.statements.length} 条语句）</span>
              </span>
              {previewSql && (
                <button
                  type="button"
                  onClick={() => void onCopyText(previewSql, "变更 DDL")}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                >
                  <Copy className="h-3 w-3" />
                  <span>复制 DDL</span>
                </button>
              )}
            </div>
            <pre className="max-h-40 overflow-auto p-3 font-mono text-2xs leading-relaxed text-slate-200">
              {previewSql ||
                (mode === "create"
                  ? "-- 填写表名与至少一个字段后自动生成 CREATE TABLE 语句"
                  : "-- 当前未检测到结构变更")}
            </pre>
          </div>
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 items-center justify-between border-t border-slate-800 px-5 py-3 text-xs">
          <span className="text-2xs text-slate-400">
            执行 DDL 将自动经由 OxiHelm 服务端风控复核（L1/L2 弹窗确认）
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-slate-300 hover:bg-elevated"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || sqliteFkBlocked || ddlResult.statements.length === 0}
              onClick={() => void handleSubmit()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>
                {submitting
                  ? "提交中..."
                  : mode === "create"
                    ? "执行建表"
                    : "应用结构变更"}
              </span>
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
