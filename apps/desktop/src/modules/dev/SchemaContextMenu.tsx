import { useEffect, useState } from "react";
import {
  Code2,
  Copy,
  Database,
  Download,
  Eraser,
  FilePlus2,
  GitCompare,
  KeyRound,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  Upload,
} from "lucide-react";
import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import { isSystemDb } from "./helpers";
import { validateRenameTarget } from "./renameSchemaObject";
import {
  SchemaAnalysisMenuItems,
  SchemaObjectContextMenu,
  SchemaPinMenuItem,
} from "./SchemaContextMenuItems";
import type { SchemaAnalysisOpener } from "./SchemaContextMenuItems";
import { databasePinKey, tablePinKey } from "./schemaTreePrefs";
import { buildDeleteTemplate, buildUpdateTemplate } from "./schemaMenuTemplates";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";
import {
  supportsDataImport,
  supportsTableDesignerAlter,
} from "../../lib/connectionCapabilities";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";

/**
 * 左侧对象树右键快捷菜单：覆盖库节点与表/视图节点常用管理动作，
 * 重命名表/视图走 L1 风控确认，危险动作（清空表 / 删表 / 删视图 / 删库）统一经 L2 风控口令弹窗。
 */
export interface SchemaContextMenuProps {
  menu: SchemaContextMenuState;
  setMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
  onOpenTableViewer: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType?: string,
    initialViewMode?: "data" | "structure" | "ddl",
  ) => void;
  onRefreshDatabase: (conn: ConnectionSummary, database: string) => Promise<void>;
  onNewQueryInDatabase: (conn: ConnectionSummary, database: string, prefillSql?: string) => void;
  onOpenSqlIo: (
    mode: "dump" | "import",
    conn: ConnectionSummary,
    database: string,
    initialTables?: string[],
  ) => void;
  onRunDangerSql: (conn: ConnectionSummary, database: string, sql: string) => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
  onRenameObject?: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType: string,
    newName: string,
  ) => Promise<void>;
  onCreateTable?: (conn: ConnectionSummary, database: string) => void;
  onDesignTable?: (conn: ConnectionSummary, database: string, tableName: string) => Promise<void>;
  onOpenDataImport?: (conn: ConnectionSummary, database: string, tableName: string) => void;
  onOpenErDiagram?: (conn: ConnectionSummary, database: string) => void;
  onOpenSchemaDiff?: (conn: ConnectionSummary, database: string) => void;
  /** 跳转字段血缘 / 数据库文档 / 定时备份等辅助工具。 */
  onOpenAnalysis?: SchemaAnalysisOpener;
}

export function SchemaContextMenu({
  menu,
  setMenu,
  onOpenTableViewer,
  onRefreshDatabase,
  onNewQueryInDatabase,
  onOpenSqlIo,
  onRunDangerSql,
  onCopyText,
  onRenameObject,
  onCreateTable,
  onDesignTable,
  onOpenDataImport,
  onOpenErDiagram,
  onOpenSchemaDiff,
  onOpenAnalysis,
}: SchemaContextMenuProps) {
  const { conn, target } = menu;
  const canAlterStructure = supportsTableDesignerAlter(conn.kind);
  const canImportData = supportsDataImport(conn.kind);
  const readOnly = isReadOnlyConnection(conn);
  const writeCls = readOnly ? " cursor-not-allowed opacity-40" : "";
  const dismiss = () => setMenu(null);
  const [renameMode, setRenameMode] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState("");

  useEffect(() => {
    setRenameMode(false);
    setRenameDraft("");
    setRenameError("");
  }, [menu.x, menu.y, menu.target]);

  if (target.kind === "object") {
    return (
      <SchemaObjectContextMenu
        menu={menu}
        setMenu={setMenu}
        onNewQueryInDatabase={onNewQueryInDatabase}
        onCopyText={onCopyText}
        onOpenAnalysis={onOpenAnalysis}
      />
    );
  }

  if (target.kind === "database") {
    const { database } = target;
    const canDropDb = conn.kind !== "sqlite" && !isSystemDb(conn.kind, database);
    const dropDbSql = `DROP DATABASE ${quoteColumnIdent(conn.kind, database)};`;

    return (
      <div
        role="menu"
        aria-label="数据库对象右键菜单"
        style={{ left: menu.x, top: menu.y }}
        onMouseDown={(e) => e.stopPropagation()}
        className="fixed z-50 w-52 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
      >
        <div className="border-b border-slate-800 px-3 py-1 font-mono text-2xs text-slate-400">
          {database}
        </div>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            onNewQueryInDatabase(conn, database);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span>在此库新建查询</span>
        </button>
        {onCreateTable && canAlterStructure && (
          <button
            type="button"
            role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onClick={() => {
              dismiss();
              onCreateTable(conn, database);
            }}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
          >
            <Plus className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span>可视化新建表</span>
          </button>
        )}
        {onOpenErDiagram && conn.kind !== "mongodb" && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              dismiss();
              onOpenErDiagram(conn, database);
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
          >
            <Network className="h-3.5 w-3.5 shrink-0 text-accent" />
            <span>查看 ER 关系图 (SVG)</span>
          </button>
        )}
        {onOpenSchemaDiff && conn.kind !== "mongodb" && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              dismiss();
              onOpenSchemaDiff(conn, database);
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
          >
            <GitCompare className="h-3.5 w-3.5 shrink-0 text-accent" />
            <span>Schema 结构对比 (Diff)</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            void onRefreshDatabase(conn, database);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <RefreshCw className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>刷新库表列表</span>
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            void onCopyText(database, "数据库名");
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>复制数据库名</span>
        </button>
        <SchemaPinMenuItem conn={conn} pinKey={databasePinKey(database)} dismiss={dismiss} />
        <SchemaAnalysisMenuItems
          conn={conn}
          database={database}
          onOpenAnalysis={onOpenAnalysis}
          dismiss={dismiss}
        />
        <div className="my-1 border-t border-slate-800" />
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            onOpenSqlIo("dump", conn, database);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <Download className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>导出整库 SQL</span>
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
          onClick={() => {
            dismiss();
            onOpenSqlIo("import", conn, database);
          }}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
        >
          <Upload className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>导入 SQL 到此库</span>
        </button>
        {canDropDb && (
          <>
            <div className="my-1 border-t border-slate-800" />
            <button
              type="button"
              role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
              onClick={() => {
                dismiss();
                void onRunDangerSql(conn, database, dropDbSql);
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15 disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
            >
              <Database className="h-3.5 w-3.5 shrink-0" />
              <span>删除数据库（L2）</span>
            </button>
          </>
        )}
      </div>
    );
  }

  const { database, tableName, tableType } = target;
  const isView = tableType.toUpperCase() === "VIEW";
  const qTable = quoteTableIdent(conn.kind, database, tableName);
  const selectTpl = `SELECT *\nFROM ${qTable}\nLIMIT 100;`;
  const insertTpl = `INSERT INTO ${qTable} (col1, col2)\nVALUES ('val1', 'val2');`;
  const updateTpl = buildUpdateTemplate(conn.kind, database, tableName);
  const deleteTpl = buildDeleteTemplate(conn.kind, database, tableName);
  const truncateSql =
    conn.kind === "sqlite" ? `DELETE FROM ${qTable};` : `TRUNCATE TABLE ${qTable};`;
  const dropSql = isView ? `DROP VIEW ${qTable};` : `DROP TABLE ${qTable};`;

  if (renameMode && onRenameObject) {
    const submitRename = async () => {
      const validationError = validateRenameTarget(renameDraft, tableName);
      if (validationError) {
        setRenameError(validationError);
        return;
      }
      dismiss();
      await onRenameObject(conn, database, tableName, tableType, renameDraft.trim());
    };
    return (
      <div
        role="menu"
        aria-label={isView ? "重命名视图" : "重命名表"}
        style={{ left: menu.x, top: menu.y }}
        onMouseDown={(e) => e.stopPropagation()}
        className="fixed z-50 w-64 overflow-hidden rounded-xl border border-slate-700/90 bg-surface p-3 text-xs shadow-xl"
      >
        <div className="mb-2 truncate font-mono text-2xs text-slate-400">
          {isView ? "重命名视图（L1）" : "重命名表（L1）"} · {tableName}
        </div>
        <input
          type="text"
          aria-label={isView ? "新视图名" : "新表名"}
          value={renameDraft}
          onChange={(e) => {
            setRenameDraft(e.target.value);
            setRenameError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submitRename();
            if (e.key === "Escape") dismiss();
          }}
          placeholder="输入新名称"
          className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
        />
        {renameError && (
          <div role="alert" className="mt-1.5 text-2xs text-amber-400">
            {renameError}
          </div>
        )}
        <div className="mt-2.5 flex items-center justify-end gap-1.5">
          <button
            type="button"
            role="menuitem"
            onClick={dismiss}
            className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-slate-300 hover:bg-elevated"
          >
            取消
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void submitRename()}
            className="rounded-md bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover"
          >
            确认重命名（L1）
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="menu"
      aria-label="表对象右键菜单"
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.stopPropagation()}
      className="fixed z-50 w-52 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
    >
      <div className="truncate border-b border-slate-800 px-3 py-1 font-mono text-2xs text-slate-400">
        {tableName}
      </div>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenTableViewer(conn, database, tableName, tableType, "data");
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>打开表数据（前 100 行）</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenTableViewer(conn, database, tableName, tableType, "structure");
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <KeyRound className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span>查看表结构 / 索引 / 外键</span>
      </button>
      {!isView && onDesignTable && canAlterStructure && (
        <button
          type="button"
          role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
          onClick={() => {
            dismiss();
            void onDesignTable(conn, database, tableName);
          }}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span>设计表结构（修改列/索引）</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenTableViewer(conn, database, tableName, tableType, "ddl");
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <Code2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>查看建表 DDL</span>
      </button>
      <div className="my-1 border-t border-slate-800" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onNewQueryInDatabase(conn, database, selectTpl);
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>生成 SELECT 查询</span>
      </button>
      {!isView && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            onNewQueryInDatabase(conn, database, insertTpl);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>生成 INSERT 模板</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onNewQueryInDatabase(conn, database, updateTpl);
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>生成 UPDATE 模板</span>
      </button>
      {!isView && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            onNewQueryInDatabase(conn, database, deleteTpl);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>生成 DELETE 模板</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          void onCopyText(tableName, "表名");
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制表名</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          void onCopyText(qTable, "完整表名");
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制完整表名（跨库粘贴）</span>
      </button>
      <SchemaPinMenuItem
        conn={conn}
        pinKey={tablePinKey(database, tableName)}
        dismiss={dismiss}
      />
      {onRenameObject && (
        <button
          type="button"
          role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
          onClick={() => {
            setRenameDraft(tableName);
            setRenameError("");
            setRenameMode(true);
          }}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>{isView ? "重命名视图（L1）" : "重命名表（L1）"}</span>
        </button>
      )}
      {!isView && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss();
            onOpenSqlIo("dump", conn, database, [tableName]);
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
        >
          <Download className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>导出此表 SQL</span>
        </button>
      )}
      {!isView && onOpenDataImport && canImportData && (
        <button
          type="button"
          role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
          onClick={() => {
            dismiss();
            onOpenDataImport(conn, database, tableName);
          }}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
        >
          <Upload className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span>导入 CSV / JSON 数据</span>
        </button>
      )}
      <SchemaAnalysisMenuItems
        conn={conn}
        database={database}
        tableName={tableName}
        onOpenAnalysis={onOpenAnalysis}
        dismiss={dismiss}
      />
      <div className="my-1 border-t border-slate-800" />
      {!isView && (
        <button
          type="button"
          role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
          onClick={() => {
            dismiss();
            void onRunDangerSql(conn, database, truncateSql);
          }}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-amber-400 hover:bg-amber-500/15 disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
        >
          <Eraser className="h-3.5 w-3.5 shrink-0" />
          <span>清空表数据（L2）</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
          disabled={readOnly}
          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
        onClick={() => {
          dismiss();
          void onRunDangerSql(conn, database, dropSql);
        }}
        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15 disabled:cursor-not-allowed disabled:opacity-40${writeCls}`}
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" />
        <span>{isView ? "删除视图（L2）" : "删除表（L2）"}</span>
      </button>
    </div>
  );
}
