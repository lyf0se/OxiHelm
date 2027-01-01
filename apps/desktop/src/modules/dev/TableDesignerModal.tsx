import { useMemo, useState } from "react";
import { AlertTriangle, KeyRound, Link2, Play, Plus, SlidersHorizontal, Table2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { SqlDiffPanel } from "./SqlDiffPanel";
import { TableDesignerColumnsTab } from "./TableDesignerColumnsTab";
import { TableDesignerForeignKeysTab } from "./TableDesignerForeignKeysTab";
import { TableDesignerIndexesTab } from "./TableDesignerIndexesTab";
import { TableDesignerPartitionTab } from "./TableDesignerPartitionTab";
import { TableDesignerTriggersTab } from "./TableDesignerTriggersTab";
import {
  buildAlterTableDdl,
  buildCreateTableDdl,
  commonTypesForKind,
  defaultColumnType,
  defaultInitialColumns,
  hasBlockingDdlWarning,
  resolveDdlDialect,
  structureToDesignerDraft,
} from "./ddlBuilder";
import type {
  DesignerColumnDraft,
  DesignerForeignKeyDraft,
  DesignerIndexDraft,
  DesignerPartitionDraft,
} from "./ddlBuilder";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

type DesignerTab = "columns" | "indexes" | "foreignKeys" | "partition" | "triggers";

/**
 * 可视化表结构设计器弹窗（新建表 / 编辑表结构 + 索引/外键/分区/触发器管理 + 实时 DDL 预览）。
 *
 * 所有变更均生成标准 SQL 并经父级 `onExecuteDdl` 统一走服务端 L1/L2 风控弹窗确认后执行；
 * 字段/索引/外键/分区/触发器各页签拆分为独立组件，避免单文件膨胀。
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

const DEFAULT_PARTITION: DesignerPartitionDraft = {
  enabled: false,
  strategy: "hash",
  column: "",
  count: 4,
  definitions: "",
};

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
  const [partition, setPartition] = useState<DesignerPartitionDraft>(DEFAULT_PARTITION);
  const [activeTab, setActiveTab] = useState<DesignerTab>("columns");
  const [submitting, setSubmitting] = useState(false);

  const typeOptions = useMemo(() => commonTypesForKind(conn.kind), [conn.kind]);
  const dialect = useMemo(() => resolveDdlDialect(conn.kind), [conn.kind]);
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
      return buildCreateTableDdl(conn.kind, database, tableName, columns, indexes, foreignKeys, partition);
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
  }, [mode, conn.kind, database, tableName, initialStructure, columns, indexes, foreignKeys, partition]);

  const previewSql = ddlResult.statements.join("\n\n");
  const blocking = hasBlockingDdlWarning(ddlResult.warnings);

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
        includeColumns: [],
        filter: "",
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
    if (blocking || ddlResult.statements.length === 0) return;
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

  const tabButtonClass = (tab: DesignerTab) =>
    `inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
      activeTab === tab
        ? "bg-accent-soft text-accent"
        : "text-slate-400 hover:bg-elevated hover:text-slate-100"
    }`;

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

          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={() => setActiveTab("columns")} className={tabButtonClass("columns")}>
              字段 ({columns.filter((c) => !c.deleted).length})
            </button>
            <button type="button" onClick={() => setActiveTab("indexes")} className={tabButtonClass("indexes")}>
              <KeyRound className="h-3 w-3" />
              <span>索引 ({indexes.filter((i) => !i.deleted).length})</span>
            </button>
            <button type="button" onClick={() => setActiveTab("foreignKeys")} className={tabButtonClass("foreignKeys")}>
              <Link2 className="h-3 w-3" />
              <span>外键 ({foreignKeys.filter((fk) => !fk.deleted).length})</span>
            </button>
            <button type="button" onClick={() => setActiveTab("partition")} className={tabButtonClass("partition")}>
              <SlidersHorizontal className="h-3 w-3" />
              <span>分区{mode === "create" && partition.enabled ? " ●" : ""}</span>
            </button>
            <button type="button" onClick={() => setActiveTab("triggers")} className={tabButtonClass("triggers")}>
              <span>触发器</span>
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
                title={sqliteAlterFkDisabled ? "SQLite 不支持直接修改外键，请重建表" : "新增外键约束"}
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

        <div className="min-h-0 flex-1 overflow-auto px-5 py-3">
          {activeTab === "columns" && (
            <TableDesignerColumnsTab
              columns={columns}
              mode={mode}
              onUpdate={handleUpdateColumn}
              onRemoveOrToggle={handleRemoveOrToggleColumn}
            />
          )}
          {activeTab === "indexes" && (
            <TableDesignerIndexesTab
              dialect={dialect}
              indexes={indexes}
              activeColNames={activeColNames}
              onUpdate={handleUpdateIndex}
              onRemoveOrToggle={handleRemoveOrToggleIndex}
            />
          )}
          {activeTab === "foreignKeys" && (
            <TableDesignerForeignKeysTab
              foreignKeys={foreignKeys}
              fkColOptions={fkColOptions}
              sqliteAlterFkDisabled={sqliteAlterFkDisabled}
              onUpdate={handleUpdateForeignKey}
              onRemoveOrToggle={handleRemoveOrToggleForeignKey}
            />
          )}
          {activeTab === "partition" && (
            <TableDesignerPartitionTab
              mode={mode}
              kind={conn.kind}
              columns={activeColNames}
              draft={partition}
              onChange={setPartition}
            />
          )}
          {activeTab === "triggers" && (
            <TableDesignerTriggersTab
              mode={mode}
              conn={conn}
              database={database}
              table={mode === "alter" ? (initialStructure?.table ?? tableName) : tableName}
              onCopyText={onCopyText}
              onExecuteDdl={onExecuteDdl}
            />
          )}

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

          <SqlDiffPanel
            mode={mode}
            originalDdl={initialStructure?.ddl ?? null}
            previewSql={previewSql}
            statementCount={ddlResult.statements.length}
            onCopyText={onCopyText}
          />
        </div>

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
              disabled={submitting || blocking || ddlResult.statements.length === 0}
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
