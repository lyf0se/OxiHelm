import { ChevronDown, ChevronRight, Database, Pencil, PlugZap, RefreshCw, Star, Trash2, Unplug } from "lucide-react";
import { ConnectionBrandIcon } from "../../components/SoftwareBrandIcon";
import { DB_KIND_STYLE, getDefaultRedisDb } from "./helpers";
import { SchemaTree } from "./SchemaTree";
import type { DevTab } from "./helpers";
import type { DbPreferences } from "../../lib/theme";
import type {
  ConnectionSummary,
  DbSchemaTree,
  DbTestResult,
  RedisKeyEntry,
} from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/** 连接卡片的共享上下文（由 ConnectionSidebar 汇总父级 props 与侧栏偏好操作）。 */
export interface ConnectionCardContext {
  connection: ConnectionSummary | null;
  activeTab: DevTab | null;
  dbPrefs: DbPreferences;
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
  redisKeysByConn: Record<string, RedisKeyEntry[]>;
  redisDbByConn: Record<string, number>;
  redisKeyspaceByConn: Record<string, Record<number, number>>;
  pinnedIds: string[];
  groupByConn: Record<string, string>;
  groupOptions: Array<{ id: string; label: string }>;
  onSelectConnection: (id: string) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  toggleConnection: (conn: ConnectionSummary) => void;
  loadSchemaForConn: (conn: ConnectionSummary, isInitialOpen: boolean) => Promise<void>;
  handleSwitchRedisDb: (conn: ConnectionSummary, nextDb: number) => Promise<void>;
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
  onTogglePin: (connId: string) => void;
  onAssignGroup: (connId: string, groupId: string | null) => void;
}

/** 单个连接卡片（置顶、分组选择、连接动作、Redis 逻辑库/对象树）。 */
export function ConnectionSidebarCard({ conn, ctx }: { conn: ConnectionSummary; ctx: ConnectionCardContext }) {
  const active = conn.id === ctx.connection?.id;
  const style = DB_KIND_STYLE[conn.kind] ?? DB_KIND_STYLE.mysql;
  const isOpen = Boolean(ctx.openConns[conn.id]);
  const isConnecting = Boolean(ctx.connectingConns[conn.id]);
  const isConnected = Boolean(isOpen && ctx.testInfoMap[conn.id]?.ok);
  const pinned = ctx.pinnedIds.includes(conn.id);
  const assignedGroup = ctx.groupByConn[conn.id] ?? "";

  return (
    <div className="space-y-0.5">
      <div
        onClick={() => ctx.onSelectConnection(conn.id)}
        onDoubleClick={() => ctx.toggleConnection(conn)}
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
              ctx.toggleConnection(conn);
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
                <span className="shrink-0 rounded bg-red-500/15 px-1 py-0.5 text-2xs font-bold leading-tight text-red-400">
                  PROD
                </span>
              )}
              {conn.readOnly && (
                <span
                  title="只读连接：服务端强制禁止写入与 DDL"
                  className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-2xs font-bold leading-tight text-amber-400"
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

        <div className="pointer-events-none absolute right-1.5 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-lg border border-slate-700/80 bg-panel/95 px-1 py-0.5 opacity-0 shadow-sm backdrop-blur-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          <select
            aria-label={`将 ${conn.name} 移动到分组`}
            title="移动到分组"
            value={assignedGroup}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              e.stopPropagation();
              ctx.onAssignGroup(conn.id, e.target.value || null);
            }}
            className="max-w-[72px] rounded border border-slate-700 bg-panel px-0.5 py-0.5 text-2xs text-slate-300"
          >
            <option value="">未分组</option>
            {ctx.groupOptions.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onTogglePin(conn.id);
            }}
            className={`rounded p-1 hover:bg-panel ${pinned ? "text-amber-400" : "text-slate-400 hover:text-slate-100"}`}
            title={pinned ? "取消置顶" : "置顶连接"}
            aria-label={pinned ? `取消置顶 ${conn.name}` : `置顶 ${conn.name}`}
          >
            <Star className={`h-3 w-3 ${pinned ? "fill-current" : ""}`} />
          </button>
          {isOpen && conn.kind !== "redis" && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void ctx.loadSchemaForConn(conn, false);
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
              ctx.toggleConnection(conn);
            }}
            className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
            title={isOpen ? "断开连接" : "打开连接"}
          >
            {isOpen ? <Unplug className="h-3 w-3" /> : <PlugZap className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onEditConnection(conn);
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
              ctx.onDeleteConnection(conn);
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
              const ks = ctx.redisKeyspaceByConn[conn.id] ?? {};
              const curDb = ctx.redisDbByConn[conn.id] ?? getDefaultRedisDb(conn);
              const visibleDbs = Array.from(
                new Set([0, curDb, ...Object.entries(ks).filter(([, cnt]) => cnt > 0).map(([idx]) => Number(idx))]),
              ).sort((a, b) => a - b);
              return visibleDbs.map((dbIdx) => {
                const count = ks[dbIdx];
                const selected = conn.id === ctx.connection?.id && curDb === dbIdx;
                return (
                  <button
                    key={dbIdx}
                    type="button"
                    onClick={() => void ctx.handleSwitchRedisDb(conn, dbIdx)}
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
                      {count ?? (selected ? (ctx.redisKeysByConn[conn.id]?.length ?? 0) : 0)}
                    </span>
                  </button>
                );
              });
            })()}
          </div>
        ) : (
          <SchemaTree
            conn={conn}
            onSelectConnection={ctx.onSelectConnection}
            schemasByConn={ctx.schemasByConn}
            loadedDbs={ctx.loadedDbs}
            loadingDbs={ctx.loadingDbs}
            expandedDbs={ctx.expandedDbs}
            expandedGroups={ctx.expandedGroups}
            activeDbByConn={ctx.activeDbByConn}
            setActiveDbByConn={ctx.setActiveDbByConn}
            dbPrefs={ctx.dbPrefs}
            connection={ctx.connection}
            activeTab={ctx.activeTab}
            toggleDatabase={ctx.toggleDatabase}
            toggleGroup={ctx.toggleGroup}
            openTableViewer={ctx.openTableViewer}
            setSchemaContextMenu={ctx.setSchemaContextMenu}
          />
        ))}
    </div>
  );
}
