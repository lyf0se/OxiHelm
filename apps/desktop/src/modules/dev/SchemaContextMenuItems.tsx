import { Clock, Copy, FilePlus2, FileText, GitBranch, Star } from "lucide-react";
import { OBJECT_TYPE_LABELS } from "./SchemaTree";
import { loadSchemaTreePrefs, objectPinKey, toggleSchemaPin } from "./schemaTreePrefs";
import {
  buildObjectTemplate,
  buildQualifiedObjectName,
} from "./schemaMenuTemplates";
import type { ConnectionSummary } from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/** 对象树右键菜单可打开的辅助分析工具。 */
export type SchemaAnalysisKind = "docs" | "lineage" | "objects" | "transfer" | "backup";

export type SchemaAnalysisOpener = (
  kind: SchemaAnalysisKind,
  conn: ConnectionSummary,
  database: string,
  tableName?: string,
) => void;

const MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated";

/** 固定/取消固定当前节点到对象树顶部。 */
export function SchemaPinMenuItem({
  conn,
  pinKey,
  dismiss,
}: {
  conn: ConnectionSummary;
  pinKey: string;
  dismiss: () => void;
}) {
  const pinned = loadSchemaTreePrefs(conn.id).pinned.includes(pinKey);
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        dismiss();
        toggleSchemaPin(conn.id, pinKey);
      }}
      className={MENU_ITEM_CLASS}
    >
      <Star
        className={`h-3.5 w-3.5 shrink-0 ${pinned ? "fill-amber-400 text-amber-400" : "text-slate-400"}`}
      />
      <span>{pinned ? "取消固定" : "固定到对象树"}</span>
    </button>
  );
}

/** 跳转血缘 / 数据库文档 / 定时备份入口。 */
export function SchemaAnalysisMenuItems({
  conn,
  database,
  tableName,
  onOpenAnalysis,
  dismiss,
}: {
  conn: ConnectionSummary;
  database: string;
  tableName?: string;
  onOpenAnalysis?: SchemaAnalysisOpener;
  dismiss: () => void;
}) {
  if (!onOpenAnalysis) return null;
  return (
    <>
      <div className="my-1 border-t border-slate-800" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenAnalysis("docs", conn, database, tableName);
        }}
        className={MENU_ITEM_CLASS}
      >
        <FileText className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>生成数据库文档</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenAnalysis("lineage", conn, database, tableName);
        }}
        className={MENU_ITEM_CLASS}
      >
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>查看字段血缘</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onOpenAnalysis("backup", conn, database);
        }}
        className={MENU_ITEM_CLASS}
      >
        <Clock className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>配置定时备份</span>
      </button>
    </>
  );
}

/** 例程 / 触发器 / 序列 / 事件对象节点的右键菜单。 */
export function SchemaObjectContextMenu({
  menu,
  setMenu,
  onNewQueryInDatabase,
  onCopyText,
  onOpenAnalysis,
}: {
  menu: SchemaContextMenuState;
  setMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
  onNewQueryInDatabase: (conn: ConnectionSummary, database: string, prefillSql?: string) => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onOpenAnalysis?: SchemaAnalysisOpener;
}) {
  if (menu.target.kind !== "object") return null;
  const { conn } = menu;
  const { database, object } = menu.target;
  const dismiss = () => setMenu(null);
  const typeLabel = OBJECT_TYPE_LABELS[object.objectType.toUpperCase()] ?? object.objectType;
  const pinKey = objectPinKey(database, object.objectType, object.name);

  return (
    <div
      role="menu"
      aria-label="数据库对象右键菜单"
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.stopPropagation()}
      className="fixed z-50 w-56 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
    >
      <div className="truncate border-b border-slate-800 px-3 py-1 font-mono text-2xs text-slate-400">
        {typeLabel} · {object.name}
      </div>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onNewQueryInDatabase(conn, database, buildObjectTemplate(conn.kind, database, object));
        }}
        className={MENU_ITEM_CLASS}
      >
        <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>生成 SQL 模板</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          onNewQueryInDatabase(conn, database);
        }}
        className={MENU_ITEM_CLASS}
      >
        <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>在此库新建查询</span>
      </button>
      <div className="my-1 border-t border-slate-800" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          void onCopyText(object.name, "对象名");
        }}
        className={MENU_ITEM_CLASS}
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制对象名</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          dismiss();
          void onCopyText(buildQualifiedObjectName(database, object.name), "限定对象名");
        }}
        className={MENU_ITEM_CLASS}
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制限定名（跨库粘贴）</span>
      </button>
      <SchemaPinMenuItem conn={conn} pinKey={pinKey} dismiss={dismiss} />
      <SchemaAnalysisMenuItems
        conn={conn}
        database={database}
        onOpenAnalysis={onOpenAnalysis}
        dismiss={dismiss}
      />
    </div>
  );
}
