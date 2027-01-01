import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Database,
  Eye,
  FunctionSquare,
  Hash,
  RefreshCw,
  Star,
  Table2,
  Workflow,
  Zap,
} from "lucide-react";
import { createContext, useContext, useEffect, useState } from "react";
import { isSystemDb } from "./helpers";
import { SchemaTableRow } from "./SchemaTableRow";
import { SchemaTreeToolbar } from "./SchemaTreeToolbar";
import { setSchemaDragData } from "./schemaDrag";
import {
  databasePinKey,
  loadSchemaTreePrefs,
  matchesTableNameFilters,
  matchesTreeQuery,
  objectPinKey,
  saveSchemaTreePrefs,
  subscribeSchemaTreePrefs,
  tablePinKey,
} from "./schemaTreePrefs";
import type { SchemaTreePrefs } from "./schemaTreePrefs";
import type { DevTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbObjectNode,
  DbSchemaTree,
  DbTableNode,
} from "../../types/oxihelm";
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
 * 支持树内搜索、表名过滤规则、固定对象、隐藏系统库、表下字段/索引/外键/触发器子节点与拖拽引用。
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

interface ObjectGroupView {
  meta: (typeof OBJECT_TYPE_META)[number];
  items: DbObjectNode[];
}

interface DbView {
  db: DbDatabaseNode;
  dbKey: string;
  dbNameMatches: boolean;
  /* 搜索激活时强制展开（不依赖受控的 expandedDbs） */
  forceOpen: boolean;
  tablesOpen: boolean;
  viewsOpen: boolean;
  baseTables: DbTableNode[];
  views: DbTableNode[];
  objectGroups: ObjectGroupView[];
}

interface PinnedEntry {
  key: string;
  label: string;
  kind: "database" | "table" | "object";
  database: string;
  tableName?: string;
  tableType?: string;
  object?: DbObjectNode;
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
  const [prefs, setPrefs] = useState<SchemaTreePrefs>(() => loadSchemaTreePrefs(conn.id));
  const [query, setQuery] = useState("");
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setPrefs(loadSchemaTreePrefs(conn.id));
    setQuery("");
    setExpandedTables({});
  }, [conn.id]);

  useEffect(() => subscribeSchemaTreePrefs(() => setPrefs(loadSchemaTreePrefs(conn.id))), [conn.id]);

  const updatePrefs = (patch: Partial<SchemaTreePrefs>) => {
    setPrefs(saveSchemaTreePrefs(conn.id, patch));
  };

  const tree = schemasByConn[conn.id];
  if (!tree || conn.kind === "redis") return null;

  const clampMenuPos = (clientX: number, clientY: number) => ({
    x: Math.min(clientX, Math.max(12, window.innerWidth - 220)),
    y: Math.min(clientY, Math.max(12, window.innerHeight - 320)),
  });

  const queryActive = query.trim().length > 0;
  const pinSet = new Set(prefs.pinned);

  const visibleDbs: DbView[] = [];
  const pinnedEntries: PinnedEntry[] = [];

  for (const db of tree.databases) {
    if (prefs.hideSystemDbs && isSystemDb(conn.kind, db.name)) continue;
    const dbKey = `${conn.id}::${db.name}`;
    const dbNameMatches = matchesTreeQuery([db.name], query);
    const dbObjects = db.objects ?? [];
    const passes = (name: string) =>
      matchesTableNameFilters(name, prefs.includePatterns, prefs.excludePatterns);
    const baseTablesAll = db.tables.filter((t) => t.tableType !== "VIEW" && passes(t.name));
    const viewsAll = db.tables.filter((t) => t.tableType === "VIEW" && passes(t.name));
    const baseTables = queryActive
      ? baseTablesAll.filter((t) => dbNameMatches || matchesTreeQuery([t.name, t.comment], query))
      : baseTablesAll;
    const views = queryActive
      ? viewsAll.filter((t) => dbNameMatches || matchesTreeQuery([t.name, t.comment], query))
      : viewsAll;
    const objectGroups: ObjectGroupView[] = [];
    for (const meta of OBJECT_TYPE_META) {
      const matched = dbObjects.filter((obj) => obj.objectType.toUpperCase() === meta.objectType);
      const items = queryActive
        ? matched.filter((obj) => dbNameMatches || matchesTreeQuery([obj.name, obj.comment], query))
        : matched;
      if (queryActive && items.length === 0) continue;
      objectGroups.push({ meta, items });
    }
    const hasVisibleChild = baseTables.length > 0 || views.length > 0 || objectGroups.length > 0;
    if (queryActive && !dbNameMatches && !hasVisibleChild) continue;

    visibleDbs.push({
      db,
      dbKey,
      dbNameMatches,
      forceOpen: queryActive,
      tablesOpen: queryActive ? true : (expandedGroups[`${dbKey}::tables`] ?? true),
      viewsOpen: queryActive ? true : Boolean(expandedGroups[`${dbKey}::views`]),
      baseTables,
      views,
      objectGroups,
    });

    // 固定对象：仅收集当前过滤条件下仍可见的库/表/对象
    if (pinSet.has(databasePinKey(db.name))) {
      pinnedEntries.push({
        key: databasePinKey(db.name),
        label: db.name,
        kind: "database",
        database: db.name,
      });
    }
    for (const tbl of [...baseTablesAll, ...viewsAll]) {
      const key = tablePinKey(db.name, tbl.name);
      if (pinSet.has(key)) {
        pinnedEntries.push({
          key,
          label: `${db.name}.${tbl.name}`,
          kind: "table",
          database: db.name,
          tableName: tbl.name,
          tableType: tbl.tableType,
        });
      }
    }
    for (const obj of dbObjects) {
      const key = objectPinKey(db.name, obj.objectType, obj.name);
      if (pinSet.has(key)) {
        pinnedEntries.push({
          key,
          label: `${db.name}.${obj.name}`,
          kind: "object",
          database: db.name,
          object: obj,
        });
      }
    }
  }

  const openTrigger = (database: string, tableName: string, tableType: string | undefined, obj: DbObjectNode) => {
    if (openObjectDefinition) {
      openObjectDefinition(conn, database, obj);
    } else {
      openTableViewer(conn, database, tableName, tableType, "structure");
    }
  };

  const toggleTableChildren = (tableKey: string) => {
    setExpandedTables((prev) => ({ ...prev, [tableKey]: !prev[tableKey] }));
  };

  return (
    <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-2 pt-1">
      <SchemaTreeToolbar query={query} onQueryChange={setQuery} prefs={prefs} onUpdatePrefs={updatePrefs} />

      {pinnedEntries.length > 0 && (
        <div className="mb-1 space-y-0.5 px-1">
          <div className="flex items-center gap-1 text-2xs font-medium text-slate-400">
            <Star className="h-3 w-3 text-amber-400" />
            <span>固定</span>
            <span className="font-mono text-slate-600">{pinnedEntries.length}</span>
          </div>
          {pinnedEntries.map((entry) => (
            <button
              key={entry.key}
              type="button"
              data-pinned-entry={entry.key}
              title={`固定对象：${entry.label}（右键可取消固定）`}
              onClick={() => {
                if (entry.kind === "database") {
                  onSelectConnection(conn.id);
                  setActiveDbByConn((prev) => ({ ...prev, [conn.id]: entry.database }));
                } else if (entry.kind === "table" && entry.tableName) {
                  openTableViewer(conn, entry.database, entry.tableName, entry.tableType);
                } else if (entry.object) {
                  onSelectConnection(conn.id);
                  openObjectDefinition?.(conn, entry.database, entry.object);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const pos = clampMenuPos(e.clientX, e.clientY);
                if (entry.kind === "object" && entry.object) {
                  setSchemaContextMenu({
                    ...pos,
                    conn,
                    target: { kind: "object", database: entry.database, object: entry.object },
                  });
                } else if (entry.kind === "table" && entry.tableName) {
                  setSchemaContextMenu({
                    ...pos,
                    conn,
                    target: {
                      kind: "table",
                      database: entry.database,
                      tableName: entry.tableName,
                      tableType: entry.tableType ?? "TABLE",
                    },
                  });
                } else {
                  setSchemaContextMenu({
                    ...pos,
                    conn,
                    target: { kind: "database", database: entry.database },
                  });
                }
              }}
              className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
            >
              <Star className="h-3 w-3 shrink-0 text-amber-400" />
              <span className="truncate font-mono">{entry.label}</span>
            </button>
          ))}
        </div>
      )}

      {queryActive && visibleDbs.length === 0 && (
        <div className="px-2 py-1 text-2xs text-slate-500">未找到匹配节点（仅搜索已加载的对象）</div>
      )}

      {visibleDbs.map(({ db, dbKey, forceOpen, tablesOpen, viewsOpen, baseTables, views, objectGroups }) => {
        const isDbOpen = forceOpen || Boolean(expandedDbs[dbKey]);
        const isDbLoading = Boolean(loadingDbs[dbKey]);
        const isDbLoaded = Boolean(loadedDbs[dbKey]);
        const activeDb = (activeDbByConn[conn.id] ?? conn.database ?? "") === db.name;
        const dbObjects = db.objects ?? [];

        return (
          <div key={db.name}>
            <div
              draggable
              onDragStart={(e) =>
                setSchemaDragData(e.dataTransfer, {
                  kind: "database",
                  text: db.name,
                  database: db.name,
                })
              }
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
              title="双击展开/收起数据库，右键打开快捷菜单，可拖拽库名到 SQL 编辑器"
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
                        onClick={() => toggleGroup(`${dbKey}::tables`)}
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
                            baseTables.map((tbl) => (
                              <SchemaTableRow
                                key={tbl.name}
                                conn={conn}
                                database={db.name}
                                dbKey={dbKey}
                                tbl={tbl}
                                isView={false}
                                dbObjects={dbObjects}
                                expanded={Boolean(expandedTables[`${dbKey}::table::${tbl.name}`])}
                                isTabActive={
                                  conn.id === connection?.id &&
                                  activeTab?.kind === "table" &&
                                  activeTab.database === db.name &&
                                  activeTab.tableName === tbl.name
                                }
                                dbPrefs={dbPrefs}
                                onToggleChildren={() =>
                                  toggleTableChildren(`${dbKey}::table::${tbl.name}`)
                                }
                                openTableViewer={openTableViewer}
                                onOpenTrigger={(obj) =>
                                  openTrigger(db.name, tbl.name, tbl.tableType, obj)
                                }
                                setSchemaContextMenu={setSchemaContextMenu}
                              />
                            ))
                          )}
                        </div>
                      )}
                    </div>

                    {/* 视图分组 */}
                    <div>
                      <button
                        type="button"
                        onClick={() => toggleGroup(`${dbKey}::views`)}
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
                            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无视图</div>
                          ) : (
                            views.map((tbl) => (
                              <SchemaTableRow
                                key={tbl.name}
                                conn={conn}
                                database={db.name}
                                dbKey={dbKey}
                                tbl={tbl}
                                isView
                                dbObjects={dbObjects}
                                expanded={Boolean(expandedTables[`${dbKey}::table::${tbl.name}`])}
                                isTabActive={
                                  conn.id === connection?.id &&
                                  activeTab?.kind === "table" &&
                                  activeTab.database === db.name &&
                                  activeTab.tableName === tbl.name
                                }
                                dbPrefs={dbPrefs}
                                onToggleChildren={() =>
                                  toggleTableChildren(`${dbKey}::table::${tbl.name}`)
                                }
                                openTableViewer={openTableViewer}
                                onOpenTrigger={(obj) =>
                                  openTrigger(db.name, tbl.name, tbl.tableType, obj)
                                }
                                setSchemaContextMenu={setSchemaContextMenu}
                              />
                            ))
                          )}
                        </div>
                      )}
                    </div>

                    {/* 函数 / 存储过程 / 触发器 / 序列 / 事件分组（默认折叠，避免树过密） */}
                    {objectGroups.map(({ meta: { objectType, label, emptyText, icon: Icon, iconClass }, items }) => {
                      const groupKey = `${dbKey}::objects::${objectType}`;
                      const groupOpen = forceOpen ? true : Boolean(expandedGroups[groupKey]);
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
                            <span>{label} {items.length}</span>
                          </button>
                          {groupOpen && (
                            <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                              {items.length === 0 ? (
                                <div className="px-1.5 py-0.5 text-2xs text-slate-500">{emptyText}</div>
                              ) : (
                                items.map((obj) => (
                                  <button
                                    key={`${obj.objectType}::${obj.name}`}
                                    type="button"
                                    draggable
                                    onDragStart={(e) =>
                                      setSchemaDragData(e.dataTransfer, {
                                        kind: "object",
                                        text: obj.name,
                                        database: db.name,
                                        objectType: obj.objectType,
                                      })
                                    }
                                    onClick={() => openObjectDefinition?.(conn, db.name, obj)}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      const pos = clampMenuPos(e.clientX, e.clientY);
                                      setSchemaContextMenu({
                                        ...pos,
                                        conn,
                                        target: { kind: "object", database: db.name, object: obj },
                                      });
                                    }}
                                    title={obj.comment || obj.objectType}
                                    className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
                                  >
                                    <Icon className={`h-3 w-3 shrink-0 ${iconClass}`} />
                                    <span className="truncate font-mono">{obj.name}</span>
                                    {dbPrefs.showTableComments && obj.comment && (
                                      <span className="truncate text-2xs text-slate-500">{obj.comment}</span>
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
