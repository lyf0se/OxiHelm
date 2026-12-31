import {
  ChevronDown,
  ChevronRight,
  Database,
  FolderOpen,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Trash2,
  Unplug,
} from "lucide-react";
import { ConnectionBrandIcon } from "../../components/SoftwareBrandIcon";
import { Button, SearchInput } from "../../components/ui";
import { DB_KIND_STYLE, getDefaultRedisDb } from "./helpers";
import { SchemaTree } from "./SchemaTree";
import type { DevTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbSchemaTree,
  DbTestResult,
  RedisKeyEntry,
} from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction, RefObject } from "react";

/**
 * 左侧连接列表与对象树侧栏（搜索、连接状态、Redis 逻辑库切换）。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface ConnectionSidebarProps {
  onSelectConnection: (id: string) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  connQuery: string;
  setConnQuery: Dispatch<SetStateAction<string>>;
  testInfoMap: Record<string, DbTestResult>;
  openConns: Record<string, boolean>;
  connectingConns: Record<string, boolean>;
  schemasByConn: Record<string, DbSchemaTree>;
  loadedDbs: Record<string, boolean>;
  loadingDbs: Record<string, boolean>;
  expandedDbs: Record<string, boolean>;
  expandedGroups: Record<string, boolean>;
  activeDbByConn: Record<string, string>;
  setActiveDbByConn: Dispatch<SetStateAction<Record<string, string>>>;
  sidebarWidth: number;
  sidebarAsideRef: RefObject<HTMLElement | null>;
  dbPrefs: DbPreferences;
  redisKeysByConn: Record<string, RedisKeyEntry[]>;
  redisDbByConn: Record<string, number>;
  redisKeyspaceByConn: Record<string, Record<number, number>>;
  dbConnections: ConnectionSummary[];
  connection: ConnectionSummary | null;
  connectedCount: number;
  activeTab: DevTab | null;
  testing: boolean;
  loadSchemaForConn: (conn: ConnectionSummary, isInitialOpen: boolean) => Promise<void>;
  handleSwitchRedisDb: (conn: ConnectionSummary, nextDb: number) => Promise<void>;
  toggleConnection: (conn: ConnectionSummary) => void;
  toggleDatabase: (conn: ConnectionSummary, dbName: string) => Promise<void>;
  toggleGroup: (groupKey: string) => void;
  openTableViewer: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType?: string,
    initialViewMode?: "data" | "structure" | "ddl",
  ) => void;
  setSchemaContextMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
  onPickLocalFile?: () => Promise<void>;
  localFilesCount?: number;
  onActivateLocalFiles?: () => void;
}

export function ConnectionSidebar({
  onSelectConnection,
  onOpenNewConnection,
  onEditConnection,
  onDeleteConnection,
  connQuery,
  setConnQuery,
  testInfoMap,
  openConns,
  connectingConns,
  schemasByConn,
  loadedDbs,
  loadingDbs,
  expandedDbs,
  expandedGroups,
  activeDbByConn,
  setActiveDbByConn,
  sidebarWidth,
  sidebarAsideRef,
  dbPrefs,
  redisKeysByConn,
  redisDbByConn,
  redisKeyspaceByConn,
  dbConnections,
  connection,
  connectedCount,
  activeTab,
  testing,
  loadSchemaForConn,
  handleSwitchRedisDb,
  toggleConnection,
  toggleDatabase,
  toggleGroup,
  openTableViewer,
  setSchemaContextMenu,
  onPickLocalFile,
  localFilesCount = 0,
  onActivateLocalFiles,
}: ConnectionSidebarProps) {
  return (
    <aside
      ref={sidebarAsideRef}
      style={{ width: sidebarWidth }}
      className="flex shrink-0 flex-col bg-canvas/35"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2.5">
        <SearchInput
          value={connQuery}
          onChange={setConnQuery}
          placeholder="搜索连接、表名或注释"
          containerClassName="min-w-0 flex-1"
        />
        <Button
          variant="primary"
          size="sm"
          icon={<Plus className="h-3.5 w-3.5" />}
          onClick={() => onOpenNewConnection("mysql")}
        >
          新建
        </Button>
        {onPickLocalFile && (
          <button
            type="button"
            title="打开本地 CSV / JSON / Parquet / SQLite 文件即查（也支持直接拖入工作台）"
            aria-label="打开本地数据文件"
            onClick={() => {
              if (localFilesCount > 0 && onActivateLocalFiles) {
                onActivateLocalFiles();
              } else {
                void onPickLocalFile();
              }
            }}
            className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-panel text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            {localFilesCount > 0 && (
              <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-0.5 font-mono text-[9px] font-bold text-accent-fg">
                {localFilesCount}
              </span>
            )}
          </button>
        )}
      </div>

      <div className="flex items-center justify-between px-3 py-1.5 text-2xs font-medium text-slate-400">
        <span className="tabular-nums">
          连接 · {dbConnections.length} · 已连接 {connectedCount}
        </span>
        {connection && connection.kind !== "redis" && openConns[connection.id] && (
          <button
            type="button"
            title="刷新对象树"
            disabled={testing}
            onClick={() => void loadSchemaForConn(connection, false)}
            className="cursor-pointer rounded p-1 text-slate-400 transition-colors hover:bg-elevated hover:text-slate-100"
          >
            <RefreshCw className={`h-3 w-3 ${testing ? "animate-spin" : ""}`} />
          </button>
        )}
      </div>

      <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3 text-xs">
        {dbConnections.length === 0 ? (
          <div className="mt-4 rounded-xl border border-slate-800/80 bg-panel/60 px-3 py-6 text-center text-xs text-slate-400">
            点击新建添加连接
          </div>
        ) : (
          dbConnections.map((conn) => {
            const active = conn.id === connection?.id;
            const style = DB_KIND_STYLE[conn.kind] ?? DB_KIND_STYLE.mysql;
            const isOpen = Boolean(openConns[conn.id]);
            const isConnecting = Boolean(connectingConns[conn.id]);
            const isConnected = Boolean(isOpen && testInfoMap[conn.id]?.ok);

            return (
              <div key={conn.id} className="space-y-0.5">
                <div
                  onClick={() => onSelectConnection(conn.id)}
                  onDoubleClick={() => toggleConnection(conn)}
                  title={isOpen ? "双击关闭连接" : "双击打开连接"}
                  className={`group relative flex cursor-pointer select-none items-center justify-between overflow-hidden rounded-xl border bg-panel px-2 py-2 transition ${
                    active
                      ? "border-accent-border bg-accent-soft/45 shadow-2xs"
                      : "border-slate-800/75 hover:border-slate-700"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full"
                    style={{ backgroundColor: conn.color || (isConnected ? "#10b981" : style.bg) }}
                  />
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 pl-1">
                    <button
                      type="button"
                      aria-label={isOpen ? `关闭连接 ${conn.name}` : `打开连接 ${conn.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleConnection(conn);
                      }}
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-elevated hover:text-slate-100"
                    >
                      {isConnecting ? (
                        <RefreshCw className="h-3 w-3 animate-spin text-accent" />
                      ) : isOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>

                    <span className="relative shrink-0">
                      <ConnectionBrandIcon kind={conn.kind} size="sm" accentColor={conn.color} />
                      <span
                        className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-panel ${
                          isConnected ? "bg-emerald-500" : "bg-slate-400"
                        }`}
                      />
                    </span>

                    <div className="min-w-0 flex-1 leading-tight">
                      <div className="flex items-center gap-1">
                        <span className="truncate font-semibold text-slate-100">{conn.name}</span>
                        {conn.env === "prod" && (
                          <span className="shrink-0 rounded bg-red-500/15 px-1 py-0.5 text-[9px] font-bold text-red-400">
                            PROD
                          </span>
                        )}
                        {conn.readOnly && (
                          <span
                            title="只读连接：服务端强制禁止写入与 DDL"
                            className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-bold text-amber-400"
                          >
                            只读
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-2xs text-slate-500">
                        {conn.host}
                        {conn.port > 0 ? `:${conn.port}` : ""}
                      </div>
                    </div>
                  </div>

                  <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover:flex">
                    {isOpen && conn.kind !== "redis" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadSchemaForConn(conn, false);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                        title="刷新对象树"
                      >
                        <RefreshCw className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleConnection(conn);
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                      title={isOpen ? "断开连接" : "打开连接"}
                    >
                      {isOpen ? (
                        <Unplug className="h-3 w-3" />
                      ) : (
                        <PlugZap className="h-3 w-3" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEditConnection(conn);
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                      title="编辑连接"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteConnection(conn);
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                      title="删除连接"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {isOpen &&
                  (conn.kind === "redis" ? (
                    <div className="mt-1 space-y-0.5 pl-4">
                      {(() => {
                        const ks = redisKeyspaceByConn[conn.id] ?? {};
                        const curDb = redisDbByConn[conn.id] ?? getDefaultRedisDb(conn);
                        const visibleDbs = Array.from(
                          new Set([
                            0,
                            curDb,
                            ...Object.entries(ks)
                              .filter(([, cnt]) => cnt > 0)
                              .map(([idx]) => Number(idx)),
                          ]),
                        ).sort((a, b) => a - b);
                        return visibleDbs.map((dbIdx) => {
                          const count = ks[dbIdx];
                          const selected = conn.id === connection?.id && curDb === dbIdx;
                          return (
                            <button
                              key={dbIdx}
                              type="button"
                              onClick={() => void handleSwitchRedisDb(conn, dbIdx)}
                              className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left font-mono text-xs transition ${
                                selected
                                  ? "bg-accent-soft font-semibold text-accent"
                                  : "text-slate-400 hover:bg-elevated/60 hover:text-slate-100"
                              }`}
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <Database className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                                <span>db{dbIdx}</span>
                              </span>
                              <span className="text-2xs tabular-nums text-slate-500">
                                {count ?? (selected ? (redisKeysByConn[conn.id]?.length ?? 0) : 0)}
                              </span>
                            </button>
                          );
                        });
                      })()}
                    </div>
                  ) : (
                    <SchemaTree conn={conn} onSelectConnection={onSelectConnection} schemasByConn={schemasByConn} loadedDbs={loadedDbs} loadingDbs={loadingDbs} expandedDbs={expandedDbs} expandedGroups={expandedGroups} activeDbByConn={activeDbByConn} setActiveDbByConn={setActiveDbByConn} dbPrefs={dbPrefs} connection={connection} activeTab={activeTab} toggleDatabase={toggleDatabase} toggleGroup={toggleGroup} openTableViewer={openTableViewer} setSchemaContextMenu={setSchemaContextMenu} />
                  ))}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
