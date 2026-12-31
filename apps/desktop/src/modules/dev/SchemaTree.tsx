import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Database,
  Eye,
  FunctionSquare,
  Hash,
  RefreshCw,
  Table2,
  Workflow,
  Zap,
} from "lucide-react";
import { createContext, useContext } from "react";
import type { DevTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary, DbObjectNode, DbSchemaTree } from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/** 按 objectType 映射的额外对象分组元数据（顺序即树中展示顺序）。 */
export const OBJECT_TYPE_META = [
  { objectType: "FUNCTION", label: "函数", emptyText: "暂无函数", icon: FunctionSquare, iconClass: "text-sky-400" },
  { objectType: "PROCEDURE", label: "存储过程", emptyText: "暂无存储过程", icon: Workflow, iconClass: "text-amber-400" },
  { objectType: "TRIGGER", label: "触发器", emptyText: "暂无触发器", icon: Zap, iconClass: "text-orange-400" },
  { objectType: "SEQUENCE", label: "序列", emptyText: "暂无序列", icon: Hash, iconClass: "text-emerald-400" },
  { objectType: "EVENT", label: "事件", emptyText: "暂无事件", icon: CalendarClock, iconClass: "text-pink-400" },
] as const;

export const OBJECT_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  OBJECT_TYPE_META.map((meta) => [meta.objectType, meta.label]),
);

export type OpenObjectDefinitionHandler = (
  conn: ConnectionSummary,
  database: string,
  obj: DbObjectNode,
) => void;

/**
 * 由 DevWorkbench 提供的回调上下文，避免中间层 ConnectionSidebar 透传。
 */
export const OpenObjectDefinitionContext = createContext<OpenObjectDefinitionHandler | null>(null);

/**
 * 连接下的对象树：库节点双击展开/收起、表/视图与其他数据库对象分组展示，非预加载库懒加载。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface SchemaTreeProps {
  conn: ConnectionSummary;
  onSelectConnection: (id: string) => void;
  schemasByConn: Record<string, DbSchemaTree>;
  loadedDbs: Record<string, boolean>;
  loadingDbs: Record<string, boolean>;
  expandedDbs: Record<string, boolean>;
  expandedGroups: Record<string, boolean>;
  activeDbByConn: Record<string, string>;
  setActiveDbByConn: Dispatch<SetStateAction<Record<string, string>>>;
  dbPrefs: DbPreferences;
  connection: ConnectionSummary | null;
  activeTab: DevTab | null;
  toggleDatabase: (conn: ConnectionSummary, dbName: string) => Promise<void>;
  toggleGroup: (groupKey: string) => void;
  openTableViewer: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType?: string,
    initialViewMode?: "data" | "structure" | "ddl",
  ) => void;
  onOpenObjectDefinition?: OpenObjectDefinitionHandler;
  setSchemaContextMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
}

export function SchemaTree({
  conn,
  onSelectConnection,
  schemasByConn,
  loadedDbs,
  loadingDbs,
  expandedDbs,
  expandedGroups,
  activeDbByConn,
  setActiveDbByConn,
  dbPrefs,
  connection,
  activeTab,
  toggleDatabase,
  toggleGroup,
  openTableViewer,
  onOpenObjectDefinition,
  setSchemaContextMenu,
}: SchemaTreeProps) {
  const contextOpenObjectDefinition = useContext(OpenObjectDefinitionContext);
  const openObjectDefinition = onOpenObjectDefinition ?? contextOpenObjectDefinition;
  const tree = schemasByConn[conn.id];
  if (!tree || conn.kind === "redis") return null;

  const clampMenuPos = (clientX: number, clientY: number) => ({
    x: Math.min(clientX, Math.max(12, window.innerWidth - 220)),
    y: Math.min(clientY, Math.max(12, window.innerHeight - 320)),
  });

  return (
    <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-2 pt-1">
      {tree.databases.map((db) => {
        const dbKey = `${conn.id}::${db.name}`;
        const isDbOpen = Boolean(expandedDbs[dbKey]);
        const isDbLoading = Boolean(loadingDbs[dbKey]);
        const isDbLoaded = Boolean(loadedDbs[dbKey]);
        const baseTables = db.tables.filter((t) => t.tableType !== "VIEW");
        const views = db.tables.filter((t) => t.tableType === "VIEW");
        const tablesGroupKey = `${dbKey}::tables`;
        const viewsGroupKey = `${dbKey}::views`;
        const tablesOpen = expandedGroups[tablesGroupKey] ?? true;
        const viewsOpen = Boolean(expandedGroups[viewsGroupKey]);
        const activeDb = (activeDbByConn[conn.id] ?? conn.database ?? "") === db.name;

        return (
          <div key={db.name}>
            <div
              onClick={() => {
                onSelectConnection(conn.id);
                setActiveDbByConn((prev) => ({ ...prev, [conn.id]: db.name }));
              }}
              onDoubleClick={() => void toggleDatabase(conn, db.name)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onSelectConnection(conn.id);
                setActiveDbByConn((prev) => ({ ...prev, [conn.id]: db.name }));
                const pos = clampMenuPos(e.clientX, e.clientY);
                setSchemaContextMenu({
                  ...pos,
                  conn,
                  target: { kind: "database", database: db.name },
                });
              }}
              title="双击展开/收起数据库，右键打开快捷菜单"
              className={`flex cursor-pointer select-none items-center gap-1 rounded-lg px-1 py-1 text-left text-xs transition ${
                activeDb
                  ? "bg-elevated/80 text-slate-100"
                  : "text-slate-200 hover:bg-elevated/60"
              }`}
            >
              <button
                type="button"
                aria-label={isDbOpen ? `收起数据库 ${db.name}` : `展开数据库 ${db.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleDatabase(conn, db.name);
                }}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-panel hover:text-slate-200"
              >
                {isDbLoading ? (
                  <RefreshCw className="h-3 w-3 animate-spin text-accent" />
                ) : isDbOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </button>
              <Database className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="truncate font-mono font-medium">{db.name}</span>
              {isDbLoaded && (
                <span className="ml-auto shrink-0 pr-1 text-2xs text-slate-500">
                  {db.tables.length}
                </span>
              )}
            </div>

            {isDbOpen && (
              <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                {isDbLoading ? (
                  <div className="px-2 py-1 text-2xs text-slate-500">加载表列表中...</div>
                ) : (
                  <>
                    {/* 表分组 */}
                    <div>
                      <button
                        type="button"
                        onClick={() => toggleGroup(tablesGroupKey)}
                        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs font-medium text-slate-300 hover:bg-elevated"
                      >
                        {tablesOpen ? (
                          <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                        )}
                        <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                        <span>表 {baseTables.length}</span>
                      </button>
                      {tablesOpen && (
                        <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                          {baseTables.length === 0 ? (
                            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无表</div>
                          ) : (
                            baseTables.map((tbl) => {
                              const isTabActive =
                                conn.id === connection?.id &&
                                activeTab?.kind === "table" &&
                                activeTab.database === db.name &&
                                activeTab.tableName === tbl.name;
                              return (
                                <button
                                  key={tbl.name}
                                  type="button"
                                  onClick={() => openTableViewer(conn, db.name, tbl.name, tbl.tableType)}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const pos = clampMenuPos(e.clientX, e.clientY);
                                    setSchemaContextMenu({
                                      ...pos,
                                      conn,
                                      target: {
                                        kind: "table",
                                        database: db.name,
                                        tableName: tbl.name,
                                        tableType: tbl.tableType,
                                      },
                                    });
                                  }}
                                  title={tbl.comment || tbl.tableType}
                                  className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs transition ${
                                    isTabActive
                                      ? "bg-accent-soft font-semibold text-accent"
                                      : "text-slate-300 hover:bg-elevated hover:text-slate-100"
                                  }`}
                                >
                                  <Table2 className="h-3 w-3 shrink-0 text-accent" />
                                  <span className="truncate font-mono">{tbl.name}</span>
                                  {dbPrefs.showTableComments && tbl.comment && (
                                    <span className="truncate text-2xs text-slate-500">
                                      {tbl.comment}
                                    </span>
                                  )}
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>

                    {/* 视图分组 */}
                    <div>
                      <button
                        type="button"
                        onClick={() => toggleGroup(viewsGroupKey)}
                        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs font-medium text-slate-300 hover:bg-elevated"
                      >
                        {viewsOpen ? (
                          <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                        )}
                        <Eye className="h-3.5 w-3.5 shrink-0 text-purple-400" />
                        <span>视图 {views.length}</span>
                      </button>
                      {viewsOpen && (
                        <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                          {views.length === 0 ? (
                            <div className="px-1.5 py-0.5 text-2xs text-slate-500">
                              暂无视图
                            </div>
                          ) : (
                            views.map((tbl) => {
                              const isTabActive =
                                conn.id === connection?.id &&
                                activeTab?.kind === "table" &&
                                activeTab.database === db.name &&
                                activeTab.tableName === tbl.name;
                              return (
                                <button
                                  key={tbl.name}
                                  type="button"
                                  onClick={() => openTableViewer(conn, db.name, tbl.name, tbl.tableType)}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const pos = clampMenuPos(e.clientX, e.clientY);
                                    setSchemaContextMenu({
                                      ...pos,
                                      conn,
                                      target: {
                                        kind: "table",
                                        database: db.name,
                                        tableName: tbl.name,
                                        tableType: tbl.tableType,
                                      },
                                    });
                                  }}
                                  title={tbl.comment || tbl.tableType}
                                  className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs transition ${
                                    isTabActive
                                      ? "bg-accent-soft font-semibold text-accent"
                                      : "text-slate-300 hover:bg-elevated hover:text-slate-100"
                                  }`}
                                >
                                  <Eye className="h-3 w-3 shrink-0 text-purple-400" />
                                  <span className="truncate font-mono">{tbl.name}</span>
                                  {dbPrefs.showTableComments && tbl.comment && (
                                    <span className="truncate text-2xs text-slate-500">
                                      {tbl.comment}
                                    </span>
                                  )}
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>

                    {/* 函数 / 存储过程 / 触发器 / 序列 / 事件分组（默认折叠，避免树过密） */}
                    {OBJECT_TYPE_META.map(({ objectType, label, emptyText, icon: Icon, iconClass }) => {
                      const objects = (db.objects ?? []).filter(
                        (obj) => obj.objectType.toUpperCase() === objectType,
                      );
                      const groupKey = `${dbKey}::objects::${objectType}`;
                      const groupOpen = Boolean(expandedGroups[groupKey]);
                      return (
                        <div key={objectType}>
                          <button
                            type="button"
                            onClick={() => toggleGroup(groupKey)}
                            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs font-medium text-slate-300 hover:bg-elevated"
                          >
                            {groupOpen ? (
                              <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                            )}
                            <Icon className={`h-3.5 w-3.5 shrink-0 ${iconClass}`} />
                            <span>{label} {objects.length}</span>
                          </button>
                          {groupOpen && (
                            <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                              {objects.length === 0 ? (
                                <div className="px-1.5 py-0.5 text-2xs text-slate-500">
                                  {emptyText}
                                </div>
                              ) : (
                                objects.map((obj) => (
                                  <button
                                    key={`${obj.objectType}::${obj.name}`}
                                    type="button"
                                    onClick={() => openObjectDefinition?.(conn, db.name, obj)}
                                    title={obj.comment || obj.objectType}
                                    className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
                                  >
                                    <Icon className={`h-3 w-3 shrink-0 ${iconClass}`} />
                                    <span className="truncate font-mono">{obj.name}</span>
                                    {dbPrefs.showTableComments && obj.comment && (
                                      <span className="truncate text-2xs text-slate-500">
                                        {obj.comment}
                                      </span>
                                    )}
                                  </button>
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
