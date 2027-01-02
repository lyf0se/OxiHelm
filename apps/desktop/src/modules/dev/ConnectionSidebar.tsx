import { useEffect, useMemo, useState } from "react";
import { FolderOpen, FolderPlus, Plus, RefreshCw, Upload } from "lucide-react";
import { Button, SearchInput } from "../../components/ui";
import { ConnectionGroupSection } from "./ConnectionGroupSection";
import { ConnectionSidebarCard } from "./ConnectionSidebarCard";
import { ExternalConnectionImportModal } from "./ExternalConnectionImportModal";
import {
  assignConnectionGroup,
  buildSidebarTree,
  flattenGroups,
  loadSidebarPrefs,
  MAX_GROUP_NAME_LEN,
  pruneEmptyGroups,
  saveSidebarPrefs,
  toggleCollapsedGroup,
  togglePinnedConn,
  withNewGroup,
  withoutGroup,
} from "./connectionSidebarModel";
import type { ConnectionSidebarPrefs } from "./connectionSidebarModel";
import type { ConnectionCardContext } from "./ConnectionSidebarCard";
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
 * 左侧连接列表与对象树侧栏（搜索、置顶、嵌套分组、连接状态、Redis 逻辑库切换）。
 *
 * 置顶与分组偏好持久化在 localStorage；状态与副作用仍由 DevWorkbench 统一编排。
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
  /** 外部客户端配置导入成功后刷新连接列表（由 DevWorkbench 注入）。 */
  onRefreshConnections?: () => Promise<void> | void;
}

export function ConnectionSidebar(props: ConnectionSidebarProps) {
  const {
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
    onRefreshConnections,
  } = props;

  const [importExternalOpen, setImportExternalOpen] = useState(false);
  const [prefs, setPrefs] = useState<ConnectionSidebarPrefs>(() => loadSidebarPrefs());
  const [addingRootGroup, setAddingRootGroup] = useState(false);
  const [rootGroupName, setRootGroupName] = useState("");
  const [rootGroupError, setRootGroupError] = useState<string | null>(null);

  useEffect(() => {
    saveSidebarPrefs(prefs);
  }, [prefs]);

  const tree = useMemo(() => buildSidebarTree(dbConnections, prefs), [dbConnections, prefs]);
  const searchActive = connQuery.trim().length > 0;
  // 搜索过滤时隐藏没有任何匹配连接的分组（避免计数为 0 的空分组干扰），并强制展开命中分组
  const visibleGroups = useMemo(
    () => (searchActive ? pruneEmptyGroups(tree.groups) : tree.groups),
    [searchActive, tree.groups],
  );
  const groupOptions = useMemo(
    () => flattenGroups(prefs).map((g) => ({ id: g.id, label: `${"　".repeat(g.depth)}${g.name}` })),
    [prefs],
  );

  const addGroup = (name: string, parentId: string | null): boolean => {
    const created = withNewGroup(prefs, name, parentId);
    if (!created) return false;
    setPrefs(created.prefs);
    return true;
  };

  const ctx: ConnectionCardContext = {
    connection,
    activeTab,
    dbPrefs,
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
    redisKeysByConn,
    redisDbByConn,
    redisKeyspaceByConn,
    pinnedIds: prefs.pinnedIds,
    groupByConn: prefs.groupByConn,
    groupOptions,
    onSelectConnection,
    onEditConnection,
    onDeleteConnection,
    toggleConnection,
    loadSchemaForConn,
    handleSwitchRedisDb,
    toggleDatabase,
    toggleGroup,
    openTableViewer,
    setSchemaContextMenu,
    onTogglePin: (connId) => setPrefs((prev) => togglePinnedConn(prev, connId)),
    onAssignGroup: (connId, groupId) => setPrefs((prev) => assignConnectionGroup(prev, connId, groupId)),
  };

  const submitRootGroup = () => {
    const trimmed = rootGroupName.trim();
    if (!trimmed) {
      setRootGroupError("分组名称不能为空");
      return;
    }
    if (addGroup(trimmed, null)) {
      setRootGroupName("");
      setRootGroupError(null);
      setAddingRootGroup(false);
    } else {
      setRootGroupError("无法创建分组（名称重复或已达最大嵌套层级）");
    }
  };

  return (
    <aside
      ref={sidebarAsideRef}
      style={{ width: sidebarWidth }}
      className="flex shrink-0 flex-col bg-canvas/35"
    >
      <div className="shrink-0 space-y-2 border-b border-slate-800 p-2.5">
        <div className="flex items-center justify-between gap-1.5">
          <Button
            variant="primary"
            size="sm"
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => onOpenNewConnection("mysql")}
          >
            新建
          </Button>
          <div className="flex items-center gap-1">
            <button
              type="button"
              title="导入外部客户端配置（Navicat / DBeaver / DataGrip）"
              aria-label="导入外部客户端配置"
              onClick={() => setImportExternalOpen(true)}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-panel text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
            >
              <Upload className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="新建连接分组"
              aria-label="新建分组"
              onClick={() => {
                setAddingRootGroup((v) => !v);
                setRootGroupError(null);
              }}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-panel text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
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
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-0.5 font-mono text-2xs font-bold leading-none tabular-nums text-accent-fg">
                    {localFilesCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
        <SearchInput
          value={connQuery}
          onChange={setConnQuery}
          placeholder="搜索连接、拼音首字母或表名"
          containerClassName="w-full"
        />
      </div>

      {addingRootGroup && (
        <form
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-800 px-2.5 py-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            submitRootGroup();
          }}
        >
          <input
            autoFocus
            aria-label="分组名称"
            placeholder="分组名称"
            maxLength={MAX_GROUP_NAME_LEN}
            value={rootGroupName}
            onChange={(e) => {
              setRootGroupName(e.target.value);
              if (rootGroupError) setRootGroupError(null);
            }}
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated px-2 py-1 text-xs text-slate-100 outline-none focus:border-accent"
          />
          <button type="submit" className="rounded-lg bg-accent px-2 py-1 text-xs text-accent-fg">
            确定
          </button>
          {rootGroupError && (
            <span role="alert" className="w-full text-2xs text-red-400">
              {rootGroupError}
            </span>
          )}
        </form>
      )}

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

      <div className="flex-1 space-y-1.5 overflow-y-auto px-2 pb-3 text-xs">
        {dbConnections.length === 0 ? (
          <div className="mt-4 rounded-xl border border-slate-800/80 bg-panel/60 px-3 py-6 text-center text-xs text-slate-400">
            点击新建添加连接
          </div>
        ) : (
          <>
            {tree.pinned.length > 0 && (
              <div className="space-y-1" data-testid="pinned-connections">
                <div className="px-1 text-2xs font-medium text-amber-400/90">
                  置顶连接 · {tree.pinned.length}
                </div>
                {tree.pinned.map((conn) => (
                  <ConnectionSidebarCard key={conn.id} conn={conn} ctx={ctx} />
                ))}
              </div>
            )}
            {visibleGroups.map((node) => (
              <ConnectionGroupSection
                key={node.group.id}
                node={node}
                ctx={ctx}
                collapsedGroupIds={prefs.collapsedGroupIds}
                onToggleCollapse={(groupId) => setPrefs((prev) => toggleCollapsedGroup(prev, groupId))}
                onAddGroup={addGroup}
                onDeleteGroup={(groupId) => setPrefs((prev) => withoutGroup(prev, groupId))}
                searchActive={searchActive}
              />
            ))}
            {tree.ungrouped.length > 0 && (
              <div className="space-y-1" data-testid="ungrouped-connections">
                {(visibleGroups.length > 0 || tree.pinned.length > 0) && (
                  <div className="px-1 text-2xs font-medium text-slate-500">未分组</div>
                )}
                {tree.ungrouped.map((conn) => (
                  <ConnectionSidebarCard key={conn.id} conn={conn} ctx={ctx} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
      {importExternalOpen && (
        <ExternalConnectionImportModal
          onClose={() => setImportExternalOpen(false)}
          onRefreshConnections={onRefreshConnections}
        />
      )}
    </aside>
  );
}
