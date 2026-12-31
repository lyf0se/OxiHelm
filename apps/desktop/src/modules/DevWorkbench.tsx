import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, FileText, GitBranch, Sparkles, X } from "lucide-react";
import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { isTauriRuntime, oxiBridge } from "../lib/bridge";
import { createImeGate } from "../lib/ime";
import { startPanelResizeDrag } from "../lib/resizeDrag";
import { appendSqlHistory, loadSqlHistory } from "../lib/sqlHistory";
import { loadSqlSnippets } from "../lib/sqlSnippets";
import { extractStatementAtCursor, splitSqlStatements } from "../lib/sqlSplit";
import {
  buildBatchRowInsertStatements,
  buildBatchRowUpdateStatements,
  buildRowWhereClause,
  buildTableDeleteSql,
  columnHasAutoDefault,
  isBinaryPlaceholder,
  isBinarySqlType,
  isBooleanSqlType,
  isCellDraftEqual,
  quoteColumnIdent,
  rowCellToInlineDraft,
} from "./devSqlMutation";
import {
  DB_KINDS,
  buildTableSelectSql,
  defaultSqlTabs,
  formatCompactServerVersion,
  getDefaultRedisDb,
  isSystemDb,
  nextQueryTabNumber,
  parseRedisKeyspace,
} from "./dev/helpers";
import { DB_PREFS_CHANGE_EVENT, loadDbPreferences } from "../lib/theme";
import { ConnectionSidebar } from "./dev/ConnectionSidebar";
import { EmptyWorkbenchState } from "./dev/EmptyWorkbenchState";
import {
  LocalDataFilePanel,
  isSupportedLocalDataFile,
} from "./dev/LocalDataFilePanel";
import type { LocalDataFileTab } from "./dev/LocalDataFilePanel";
import { MongoPanel } from "./dev/MongoPanel";
import { RedisPanel } from "./dev/RedisPanel";
import { SqlTabBar } from "./dev/SqlTabBar";
import { SqlEditorPanel } from "./dev/SqlEditorPanel";
import { SqlResultPanel } from "./dev/SqlResultPanel";
import { TableViewer } from "./dev/TableViewer";
import { TableContextMenu } from "./dev/TableContextMenu";
import { SchemaContextMenu } from "./dev/SchemaContextMenu";
import { OpenObjectDefinitionContext } from "./dev/SchemaTree";
import { DbObjectDefinitionModal } from "./dev/DbObjectDefinitionModal";
import { buildRenameObjectSql } from "./dev/renameSchemaObject";
import { SqlHistoryModal } from "./dev/SqlHistoryModal";
import { SqlSnippetsModal } from "./dev/SqlSnippetsModal";
import { TableDesignerModal } from "./dev/TableDesignerModal";
import { DataImportModal } from "./dev/DataImportModal";
import { ErDiagramModal } from "./dev/ErDiagramModal";
import { SchemaDiffModal } from "./dev/SchemaDiffModal";
import { DatabaseDocsModal } from "./dev/DatabaseDocsModal";
import { FieldLineageLoader } from "./dev/FieldLineageLoader";
import {
  buildExplainAiPrompt,
  extractSqlSuggestionsFromAiReply,
} from "./dev/ExplainPlanPanel";
import type { ExplainPanelState } from "./dev/ExplainPlanPanel";
import { SessionMonitorDrawer } from "./dev/SessionMonitorDrawer";
import { WorkbenchModals } from "./dev/WorkbenchModals";
import type { SqlEditorHandle } from "./dev/SqlCodeMirror";
import type { SqlResultEntry } from "./dev/SqlResultPanel";
import type { RedisKeyEditorSubmitPayload } from "../components/RedisKeyEditorModal";
import type { SqlHistoryEntry } from "../lib/sqlHistory";
import type { SqlSnippet } from "../lib/sqlSnippets";
import type {
  CellEditorDraft,
  PendingInsertFieldDraft,
  PendingInsertRowSpec,
  PendingRowEditsMap,
} from "./devSqlMutation";
import type { DevTab, SqlQueryTab, TableViewerTab } from "./dev/helpers";
import type { DbPreferences } from "../lib/theme";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbColumnMeta,
  DbObjectNode,
  DbSchemaTree,
  DbTableNode,
  DbTableStructure,
  DbTestResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyEntry,
  RiskAssessInput,
} from "../types/oxihelm";
import type {
  ActiveInlineCell,
  ColumnFilterState,
  DataImportModalState,
  InspectedCellState,
  PendingRiskState,
  RedisEditorState,
  RowEditorState,
  SchemaContextMenuState,
  SqlIoModalState,
  TableContextMenuState,
  TableDesignerState,
} from "./dev/types";

export { formatCompactServerVersion, parseRedisKeyspace };

/** 构造 CodeMirror SQL 字段补全项，附带数据库原生类型与注释提示。 */
function columnCompletion(col: DbColumnMeta): Completion {
  return {
    label: col.name,
    type: "property",
    detail: col.dataType || undefined,
    ...(col.comment ? { info: col.comment } : {}),
  };
}

/** 合并已打开表结构与全库批量列目录，保证任意表输入表名加点后都可补全字段。 */
export function buildCmSchema(
  schema: DbSchemaTree | null,
  tabs: DevTab[],
  activeDatabase: string,
  bulkColumnsByDb: Record<string, Record<string, DbColumnMeta[]>>,
): SQLNamespace {
  const openedColumns = new Map<string, Completion[]>();
  for (const tab of tabs) {
    if (tab.kind === "table" && tab.structure?.columns.length) {
      const cols = tab.structure.columns.map(columnCompletion);
      openedColumns.set(`${tab.database}.${tab.tableName}`, cols);
      openedColumns.set(tab.tableName, cols);
    }
  }

  const bulkColumns = new Map<string, Completion[]>();
  for (const [dbName, columnsByTable] of Object.entries(bulkColumnsByDb)) {
    for (const [tableName, columns] of Object.entries(columnsByTable ?? {})) {
      if (!columns?.length) continue;
      const cols = columns.map(columnCompletion);
      bulkColumns.set(`${dbName}.${tableName}`, cols);
      bulkColumns.set(tableName, cols);
    }
  }

  const mergeColumns = (preferred: Completion[], fallback: Completion[]): Completion[] => {
    if (!preferred.length) return fallback;
    const labels = new Set(preferred.map((c) => c.label));
    return [...preferred, ...fallback.filter((c) => !labels.has(c.label))];
  };

  const ns: Record<string, SQLNamespace> = {};
  if (schema) {
    for (const db of schema.databases) {
      const dbTables: Record<string, SQLNamespace> = {};
      for (const tbl of db.tables) {
        const qualified = `${db.name}.${tbl.name}`;
        const cols = mergeColumns(
          openedColumns.get(qualified) ?? openedColumns.get(tbl.name) ?? [],
          bulkColumns.get(qualified) ?? bulkColumns.get(tbl.name) ?? [],
        );
        dbTables[tbl.name] = cols;
        // 同时把当前活跃库的表提升到顶层，便于未写库前缀时直接补全表与字段
        if (!activeDatabase || db.name === activeDatabase) {
          ns[tbl.name] = cols;
        }
      }
      ns[db.name] = dbTables;
    }
  }
  return ns;
}

interface DevWorkbenchProps {
  connections: ConnectionSummary[];
  selectedConnId: string | null;
  openRequest?: { connId: string; tick: number } | null;
  onSelectConnection: (id: string) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  onNotify: (msg: string) => void;
}

/**
 * 开发工作台：
 * - 连接与数据库节点均支持双击打开/关闭及点击箭头展开/收起；
 * - 对象树按「表 N」「视图 N」及函数/存储过程/触发器/序列/事件分组展示，非预加载库在展开时懒加载；
 * - 点击具体表直接打开独立「表查看器」标签页，支持数据筛选、分页、表结构与 DDL 视图。
 */
export function DevWorkbench({
  connections,
  selectedConnId,
  openRequest,
  onSelectConnection,
  onOpenNewConnection,
  onEditConnection,
  onDeleteConnection,
  onNotify,
}: DevWorkbenchProps) {
  const [connQuery, setConnQuery] = useState("");
  const [activeDevConnId, setActiveDevConnId] = useState<string | null>(() => {
    const matched = connections.find((c) => c.id === selectedConnId && DB_KINDS.includes(c.kind));
    return matched?.id ?? null;
  });
  const [testInfoMap, setTestInfoMap] = useState<Record<string, DbTestResult>>({});
  const [openConns, setOpenConns] = useState<Record<string, boolean>>({});
  const [connectingConns, setConnectingConns] = useState<Record<string, boolean>>({});
  const [schemasByConn, setSchemasByConn] = useState<Record<string, DbSchemaTree>>({});
  /** 全库列目录懒加载缓存，键为 `${conn.id}::${database}`。 */
  const [bulkColumnsByDb, setBulkColumnsByDb] = useState<
    Record<string, Record<string, DbColumnMeta[]>>
  >({});
  const bulkLoadingRef = useRef<Set<string>>(new Set());
  const [loadedDbs, setLoadedDbs] = useState<Record<string, boolean>>({});
  const [loadingDbs, setLoadingDbs] = useState<Record<string, boolean>>({});
  const [expandedDbs, setExpandedDbs] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [activeDbByConn, setActiveDbByConn] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  // 按连接隔离保存的多标签页与多结果集状态
  const [tabsByConn, setTabsByConn] = useState<Record<string, DevTab[]>>({});
  const [activeTabByConn, setActiveTabByConn] = useState<Record<string, string>>({});
  const [queryResultsByConn, setQueryResultsByConn] = useState<Record<string, SqlResultEntry[]>>(
    {},
  );
  const [activeResultIdxByConn, setActiveResultIdxByConn] = useState<Record<string, number>>({});
  const [resultViewModeByConn, setResultViewModeByConn] = useState<
    Record<string, "results" | "explain">
  >({});
  const [explainStateByConn, setExplainStateByConn] = useState<
    Record<string, ExplainPanelState>
  >({});
  const [mongoTargetByConn, setMongoTargetByConn] = useState<
    Record<string, { database: string; collection: string }>
  >({});
  // M3.3 本地数据文件即拖即查临时标签页状态
  const [localFileTabs, setLocalFileTabs] = useState<LocalDataFileTab[]>([]);
  const [activeLocalFileId, setActiveLocalFileId] = useState<string | null>(null);
  const [isDraggingLocalFile, setIsDraggingLocalFile] = useState(false);
  const [openingLocalFile, setOpeningLocalFile] = useState(false);
  const localFileSessionsRef = useRef<string[]>([]);
  const [sessionMonitorOpen, setSessionMonitorOpen] = useState(false);
  const [erDiagramTarget, setErDiagramTarget] = useState<{
    conn: ConnectionSummary;
    database: string;
  } | null>(null);
  const [schemaDiffTarget, setSchemaDiffTarget] = useState<{
    conn: ConnectionSummary;
    database: string;
  } | null>(null);
  const [databaseDocsTarget, setDatabaseDocsTarget] = useState<{
    conn: ConnectionSummary;
    database: string;
  } | null>(null);
  const [fieldLineageTarget, setFieldLineageTarget] = useState<{
    conn: ConnectionSummary;
    database: string;
    focusTable?: string;
  } | null>(null);
  const [objectDefinitionTarget, setObjectDefinitionTarget] = useState<{
    conn: ConnectionSummary;
    database: string;
    object: DbObjectNode;
  } | null>(null);
  const [runningSql, setRunningSql] = useState(false);
  const [aiConverting, setAiConverting] = useState(false);
  const [aiDiagnosing, setAiDiagnosing] = useState(false);
  const [lastFailedSql, setLastFailedSql] = useState<{
    connId: string;
    sql: string;
    error: string;
  } | null>(null);
  const [jumpPageInput, setJumpPageInput] = useState<Record<string, string>>({});
  const sqlEditorRef = useRef<SqlEditorHandle | null>(null);
  const lastHandledOpenTickRef = useRef<number>(0);
  const tabSeqRef = useRef<number>(1);

  const [sidebarWidth, setSidebarWidth] = useState(264);
  const [editorHeight, setEditorHeight] = useState(210);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const editorBoxRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [dbPrefs, setDbPrefs] = useState<DbPreferences>(() => loadDbPreferences());

  useEffect(() => {
    const onPrefs = (e: Event) => {
      const custom = e as CustomEvent<DbPreferences>;
      if (custom.detail) setDbPrefs(custom.detail);
    };
    window.addEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
    return () => window.removeEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
  }, []);

  useEffect(() => {
    localFileSessionsRef.current = localFileTabs.map((t) => t.session.sessionId);
  }, [localFileTabs]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      for (const sid of localFileSessionsRef.current) {
        void oxiBridge.dbCloseLocalDataFile(sid);
      }
    };
  }, []);

  /** 打开本地 CSV / TSV / JSON / NDJSON / Parquet / SQLite 文件进入临时分析工作台。 */
  const handleOpenLocalDataFile = useCallback(
    async (filePath: string) => {
      const cleaned = filePath.trim();
      if (!cleaned) return;
      if (!isSupportedLocalDataFile(cleaned)) {
        onNotify("仅支持 .csv / .tsv / .json / .jsonl / .ndjson / .parquet / .sqlite / .db 文件");
        return;
      }
      setOpeningLocalFile(true);
      setError(null);
      try {
        const info = await oxiBridge.dbOpenLocalDataFile(cleaned);
        setLocalFileTabs((prev) => [
          ...prev,
          {
            session: info,
            sql: info.defaultSql,
            result: info.preview,
            running: false,
            error: null,
          },
        ]);
        setActiveLocalFileId(info.sessionId);
        onNotify(info.message);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setOpeningLocalFile(false);
      }
    },
    [onNotify],
  );

  const handlePickLocalDataFile = useCallback(async () => {
    const picked = await oxiBridge.pickOpenFile({
      title: "选择要即查的本地数据文件",
      filterName: "数据文件 (CSV/JSON/Parquet/SQLite)",
      filterSpec: "csv,tsv,json,jsonl,ndjson,parquet,pq,sqlite,sqlite3,db,db3",
    });
    if (picked) {
      await handleOpenLocalDataFile(picked);
    }
  }, [handleOpenLocalDataFile]);

  const handleCloseLocalDataTab = useCallback((sessionId: string) => {
    void oxiBridge.dbCloseLocalDataFile(sessionId);
    setLocalFileTabs((prev) => {
      const remaining = prev.filter((t) => t.session.sessionId !== sessionId);
      setActiveLocalFileId((cur) => {
        if (cur !== sessionId) return cur;
        return remaining[remaining.length - 1]?.session.sessionId ?? null;
      });
      return remaining;
    });
  }, []);

  // 监听 Tauri 2 窗口原生文件拖放事件，支持将本地 CSV / JSON / Parquet / SQLite 直接拖入工作台即查
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((evt) => {
          if (disposed) return;
          if (evt.payload.type === "over" || evt.payload.type === "enter") {
            setIsDraggingLocalFile(true);
          } else if (evt.payload.type === "leave") {
            setIsDraggingLocalFile(false);
          } else if (evt.payload.type === "drop") {
            setIsDraggingLocalFile(false);
            const supported = evt.payload.paths.filter(isSupportedLocalDataFile);
            if (supported.length === 0) {
              if (evt.payload.paths.length > 0) {
                onNotify("拖入的文件暂不支持即查，请拖入 CSV / JSON / Parquet / SQLite 文件");
              }
              return;
            }
            for (const p of supported.slice(0, 5)) {
              void handleOpenLocalDataFile(p);
            }
          }
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 非 Tauri Webview 环境忽略
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleOpenLocalDataFile, onNotify]);

  // Redis 状态（按连接 ID 隔离保活，切换 Postgres/MySQL 再切回时不清空已扫描键与命令结果）
  const [redisPattern, setRedisPattern] = useState("*");
  const [redisKeysByConn, setRedisKeysByConn] = useState<Record<string, RedisKeyEntry[]>>({});
  const [redisScannedByConn, setRedisScannedByConn] = useState<Record<string, boolean>>({});
  const [redisDbByConn, setRedisDbByConn] = useState<Record<string, number>>({});
  const [redisKeyspaceByConn, setRedisKeyspaceByConn] = useState<
    Record<string, Record<number, number>>
  >({});
  const [scanningRedis, setScanningRedis] = useState(false);
  const [selectedRedisKeyByConn, setSelectedRedisKeyByConn] = useState<
    Record<string, RedisKeyDetail | null>
  >({});
  const [redisViewMode, setRedisViewMode] = useState<"decoded" | "text" | "hex">("decoded");
  const [redisCmd, setRedisCmd] = useState("INFO server");
  const [runningRedisCmd, setRunningRedisCmd] = useState(false);
  const [redisCmdResultByConn, setRedisCmdResultByConn] = useState<
    Record<string, RedisCommandResult | null>
  >({});

  // 风控确认弹窗状态
  const [pendingRisk, setPendingRisk] = useState<PendingRiskState | null>(null);

  // 表数据新增 / 修改弹窗状态
  const [rowEditor, setRowEditor] = useState<RowEditorState | null>(null);
  const [rowEditorSubmitting, setRowEditorSubmitting] = useState(false);
  const [rowEditorError, setRowEditorError] = useState<string | null>(null);

  // 表数据行内新增、双击编辑与批量暂存状态
  const [pendingInsertsByTab, setPendingInsertsByTab] = useState<
    Record<string, PendingInsertRowSpec[]>
  >({});
  const [pendingEditsByTab, setPendingEditsByTab] = useState<
    Record<string, Record<number, PendingRowEditsMap>>
  >({});
  const [activeInlineCell, setActiveInlineCell] = useState<ActiveInlineCell | null>(null);
  const [showPendingSqlPreview, setShowPendingSqlPreview] = useState<Record<string, boolean>>({});
  const [committingTabId, setCommittingTabId] = useState<string | null>(null);
  const insertRowSeqRef = useRef(1);
  const imeGateRef = useRef(createImeGate(180));

  // SQL 查询历史（按连接持久化）与收藏片段库
  const [sqlHistoryOpen, setSqlHistoryOpen] = useState(false);
  const [sqlHistoryQuery, setSqlHistoryQuery] = useState("");
  const [sqlHistoryList, setSqlHistoryList] = useState<SqlHistoryEntry[]>([]);
  const [sqlSnippetsOpen, setSqlSnippetsOpen] = useState(false);
  const [sqlSnippets, setSqlSnippets] = useState<SqlSnippet[]>(() => loadSqlSnippets());
  const [tableDesigner, setTableDesigner] = useState<TableDesignerState | null>(null);

  // 表查看器当前页列值筛选（按 tabId -> colName -> 允许的值集合，空值记为 "__NULL__"）
  const [colFiltersByTab, setColFiltersByTab] = useState<
    Record<string, Record<string, string[]>>
  >({});
  const [activeColFilter, setActiveColFilter] = useState<ColumnFilterState | null>(null);

  // Redis 冒号分组树与图形化新增/编辑键状态
  const [redisDisplayMode, setRedisDisplayMode] = useState<"tree" | "flat">("tree");
  const [expandedRedisFolders, setExpandedRedisFolders] = useState<Record<string, boolean>>({});
  const [redisEditor, setRedisEditor] = useState<RedisEditorState | null>(null);
  const [redisEditorSubmitting, setRedisEditorSubmitting] = useState(false);
  const [redisEditorError, setRedisEditorError] = useState<string | null>(null);

  // SQL 流式导入 / 转储弹窗与可取消查询 ID
  const [sqlIoModal, setSqlIoModal] = useState<SqlIoModalState | null>(null);
  const [dataImportModal, setDataImportModal] = useState<DataImportModalState | null>(null);
  const activeQueryIdRef = useRef<string | null>(null);

  // 表数据行选中态（用于顶部「删除」按钮与右键菜单，无需占用额外操作列）
  const [selectedRowKeysByTab, setSelectedRowKeysByTab] = useState<Record<string, string[]>>({});
  const [selectionAnchorByTab, setSelectionAnchorByTab] = useState<Record<string, number>>({});
  const [tableContextMenu, setTableContextMenu] = useState<TableContextMenuState | null>(
    null,
  );
  const [schemaContextMenu, setSchemaContextMenu] = useState<SchemaContextMenuState | null>(
    null,
  );
  const [inspectedCell, setInspectedCell] = useState<InspectedCellState | null>(null);

  useEffect(() => {
    if (!tableContextMenu && !schemaContextMenu) return;
    const dismiss = () => {
      setTableContextMenu(null);
      setSchemaContextMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("mousedown", dismiss);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("mousedown", dismiss);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", dismiss);
    };
  }, [tableContextMenu, schemaContextMenu]);

  const tabsByConnRef = useRef(tabsByConn);
  tabsByConnRef.current = tabsByConn;

  const dbConnections = useMemo(() => {
    const q = connQuery.trim().toLowerCase();
    return connections.filter((c) => {
      if (!DB_KINDS.includes(c.kind)) return false;
      if (!q) return true;
      const basicMatch =
        c.name.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q);
      if (basicMatch) return true;
      const connSchema = schemasByConn[c.id];
      if (connSchema) {
        return connSchema.databases.some((db) =>
          db.tables.some(
            (t) =>
              t.name.toLowerCase().includes(q) ||
              (dbPrefs.showTableComments && t.comment
                ? t.comment.toLowerCase().includes(q)
                : false),
          ),
        );
      }
      return false;
    });
  }, [connections, connQuery, schemasByConn, dbPrefs.showTableComments]);

  // 当全局选中项切换为数据库/缓存连接时同步本地指针；切去运维 SSH 或 HTTP 连接时保留原开发连接与查询草稿
  useEffect(() => {
    if (!selectedConnId) return;
    const matched = connections.find((c) => c.id === selectedConnId && DB_KINDS.includes(c.kind));
    if (matched) {
      setActiveDevConnId(matched.id);
    }
  }, [selectedConnId, connections]);

  // 仅当开发连接被真正删除时清除本地选中指针
  useEffect(() => {
    const validIds = new Set(
      connections.filter((c) => DB_KINDS.includes(c.kind)).map((c) => c.id),
    );
    setActiveDevConnId((prev) => (prev && validIds.has(prev) ? prev : null));
  }, [connections]);

  const connection = useMemo(
    () =>
      connections.find(
        (c) =>
          c.id === activeDevConnId &&
          DB_KINDS.includes(c.kind),
      ) ?? null,
    [connections, activeDevConnId],
  );

  const connectedCount = useMemo(
    () => dbConnections.filter((c) => Boolean(openConns[c.id] && testInfoMap[c.id]?.ok)).length,
    [dbConnections, openConns, testInfoMap],
  );

  const currentSchema = connection ? schemasByConn[connection.id] ?? null : null;
  const currentTabs = useMemo(() => {
    if (!connection) return [];
    return tabsByConn[connection.id] ?? defaultSqlTabs(connection.kind);
  }, [connection, tabsByConn]);
  const activeTabId = connection
    ? activeTabByConn[connection.id] ?? currentTabs[0]?.id ?? "q-1"
    : "q-1";
  const activeTab = useMemo(
    () => currentTabs.find((t) => t.id === activeTabId) ?? currentTabs[0] ?? null,
    [currentTabs, activeTabId],
  );
  const activeDatabase = connection
    ? activeDbByConn[connection.id] ?? connection.database ?? ""
    : "";

  // 当前连接选定数据库或库表列表加载完成后，懒加载全库列目录并缓存（切换库/连接复用，失败静默降级）
  useEffect(() => {
    if (!connection || !activeDatabase || connection.kind === "redis") return;
    const dbKey = `${connection.id}::${activeDatabase}`;
    if (!loadedDbs[dbKey]) return;
    if (!currentSchema?.databases.some((db) => db.name === activeDatabase)) return;
    if (bulkColumnsByDb[dbKey] || bulkLoadingRef.current.has(dbKey)) return;
    bulkLoadingRef.current.add(dbKey);
    void Promise.resolve()
      .then(() => oxiBridge.dbTableColumnsBulk(connection.id, activeDatabase))
      .then((res) => {
        setBulkColumnsByDb((prev) =>
          prev[dbKey] ? prev : { ...prev, [dbKey]: res.columnsByTable ?? {} },
        );
      })
      .catch(() => {
        // 列目录获取失败不影响已打开表结构的补全
      })
      .finally(() => {
        bulkLoadingRef.current.delete(dbKey);
      });
  }, [connection, activeDatabase, loadedDbs, currentSchema, bulkColumnsByDb]);

  const queryResults = connection ? queryResultsByConn[connection.id] ?? [] : [];
  const activeResultIdx = connection ? activeResultIdxByConn[connection.id] ?? 0 : 0;
  const activeResultViewMode = connection
    ? resultViewModeByConn[connection.id] ?? "results"
    : "results";
  const currentExplainState = connection ? explainStateByConn[connection.id] ?? null : null;
  const sqlText = activeTab && activeTab.kind === "query" ? activeTab.sql : "";
  const testInfo = connection ? testInfoMap[connection.id] ?? null : null;
  const testing = connection ? Boolean(connectingConns[connection.id]) : false;
  const activeRedisDb =
    connection && connection.kind === "redis"
      ? redisDbByConn[connection.id] ?? getDefaultRedisDb(connection)
      : 0;
  const redisKeys = connection ? redisKeysByConn[connection.id] ?? [] : [];
  const redisScanned = connection ? Boolean(redisScannedByConn[connection.id]) : false;
  const redisKeyspace = connection ? redisKeyspaceByConn[connection.id] ?? {} : {};
  const selectedRedisKey = connection ? selectedRedisKeyByConn[connection.id] ?? null : null;
  const redisCmdResult = connection ? redisCmdResultByConn[connection.id] ?? null : null;

  const ensureConnTabs = useCallback(
    (conn: ConnectionSummary, prev: Record<string, DevTab[]>): DevTab[] => {
      return prev[conn.id] ?? defaultSqlTabs(conn.kind);
    },
    [],
  );

  const updateActiveSql = useCallback(
    (nextSql: string) => {
      if (!connection || !activeTab || activeTab.kind !== "query") return;
      const connId = connection.id;
      const targetTabId = activeTab.id;
      setTabsByConn((prev) => {
        const list = ensureConnTabs(connection, prev);
        return {
          ...prev,
          [connId]: list.map((t) =>
            t.id === targetTabId && t.kind === "query" ? { ...t, sql: nextSql } : t,
          ),
        };
      });
    },
    [connection, activeTab, ensureConnTabs],
  );

  const updateTableTab = useCallback(
    (
      conn: ConnectionSummary,
      tabId: string,
      updater: (tab: TableViewerTab) => TableViewerTab,
    ) => {
      setTabsByConn((prev) => {
        const list = ensureConnTabs(conn, prev);
        return {
          ...prev,
          [conn.id]: list.map((t) => (t.id === tabId && t.kind === "table" ? updater(t) : t)),
        };
      });
    },
    [ensureConnTabs],
  );

  // 切换连接时仅清空临时报错，完整保留每个 Redis 连接的逻辑库与已扫描键空间缓存
  useEffect(() => {
    setError(null);
  }, [connection?.id]);

  const loadSchemaForConn = useCallback(
    async (conn: ConnectionSummary, isInitialOpen: boolean) => {
      if (conn.kind === "redis") return;
      const tree = await oxiBridge.dbSchemaTree(conn.id);
      setSchemasByConn((prev) => ({ ...prev, [conn.id]: tree }));

      // 标记哪些库已预加载表列表；系统库或无表数据的库在首次展开时懒加载
      setLoadedDbs((prev) => {
        const next = { ...prev };
        for (const db of tree.databases) {
          const dbKey = `${conn.id}::${db.name}`;
          const preloaded =
            conn.kind === "sqlite" ||
            db.tables.length > 0 ||
            (!isSystemDb(conn.kind, db.name) && db.name === conn.database);
          next[dbKey] = preloaded;
        }
        return next;
      });

      if (isInitialOpen && tree.databases.length > 0) {
        // 优先展开连接默认库；否则展开首个已有表数据的非系统库，再不然展开首个库
        const targetDb =
          tree.databases.find((d) => conn.database && d.name === conn.database) ??
          tree.databases.find((d) => !isSystemDb(conn.kind, d.name) && d.tables.length > 0) ??
          (tree.databases.length === 1
            ? tree.databases[0]
            : tree.databases.find((d) => !isSystemDb(conn.kind, d.name)) ?? tree.databases[0]);

        if (targetDb) {
          const dbKey = `${conn.id}::${targetDb.name}`;
          setExpandedDbs((prev) => ({ ...prev, [dbKey]: true }));
          setExpandedGroups((prev) => ({
            ...prev,
            [`${dbKey}::tables`]: true,
          }));
          setActiveDbByConn((prev) => ({ ...prev, [conn.id]: prev[conn.id] ?? targetDb.name }));
        }
      }
    },
    [],
  );

  /** 读取 Redis 各逻辑库键数统计（只读 L0 命令，失败时静默降级）。 */
  const loadRedisKeyspaceForConn = useCallback(
    async (conn: ConnectionSummary): Promise<Record<number, number>> => {
      if (conn.kind !== "redis") return {};
      try {
        const res = await oxiBridge.redisExecuteCommand({
          connectionId: conn.id,
          command: "INFO keyspace",
          confirmed: false,
          confirmPhrase: null,
        });
        const parsed = parseRedisKeyspace(res?.output);
        setRedisKeyspaceByConn((prev) => ({ ...prev, [conn.id]: parsed }));
        return parsed;
      } catch {
        return {};
      }
    },
    [],
  );

  const handleScanRedisForConn = useCallback(
    async (
      conn: ConnectionSummary,
      dbOverride?: number,
      opts?: { silentNotify?: boolean; refreshKeyspace?: boolean },
    ): Promise<RedisKeyEntry[]> => {
      if (conn.kind !== "redis") return [];
      const targetDb =
        typeof dbOverride === "number"
          ? dbOverride
          : redisDbByConn[conn.id] ?? getDefaultRedisDb(conn);
      setScanningRedis(true);
      setError(null);
      try {
        if (opts?.refreshKeyspace) {
          void loadRedisKeyspaceForConn(conn);
        }
        const entries = await oxiBridge.redisScanKeys({
          connectionId: conn.id,
          pattern: redisPattern,
          count: 100,
          db: targetDb,
        });
        setRedisKeysByConn((prev) => ({ ...prev, [conn.id]: entries }));
        setRedisScannedByConn((prev) => ({ ...prev, [conn.id]: true }));
        if (!opts?.silentNotify) {
          onNotify(`db${targetDb} 扫描到 ${entries.length} 个 Redis 键`);
        }
        return entries;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return [];
      } finally {
        setScanningRedis(false);
      }
    },
    [redisDbByConn, redisPattern, loadRedisKeyspaceForConn, onNotify],
  );

  const handleSwitchRedisDb = useCallback(
    async (conn: ConnectionSummary, nextDb: number) => {
      if (conn.kind !== "redis") return;
      onSelectConnection(conn.id);
      setActiveDevConnId(conn.id);
      setRedisDbByConn((prev) => ({ ...prev, [conn.id]: nextDb }));
      setSelectedRedisKeyByConn((prev) => ({ ...prev, [conn.id]: null }));
      await handleScanRedisForConn(conn, nextDb, { refreshKeyspace: true });
    },
    [onSelectConnection, handleScanRedisForConn],
  );

  const openConnection = useCallback(
    async (conn: ConnectionSummary) => {
      onSelectConnection(conn.id);
      setConnectingConns((prev) => ({ ...prev, [conn.id]: true }));
      setError(null);
      try {
        const res = await oxiBridge.dbTestConnection(conn.id);
        setTestInfoMap((prev) => ({ ...prev, [conn.id]: res }));
        setOpenConns((prev) => ({ ...prev, [conn.id]: true }));
        onNotify(res.message);
        if (conn.kind === "redis") {
          const initialDb = redisDbByConn[conn.id] ?? getDefaultRedisDb(conn);
          setRedisDbByConn((prev) =>
            prev[conn.id] !== undefined ? prev : { ...prev, [conn.id]: initialDb },
          );
          const [keyspace, entries] = await Promise.all([
            loadRedisKeyspaceForConn(conn),
            handleScanRedisForConn(conn, initialDb, { silentNotify: true }),
          ]);
          // 若当前默认库为空且其他逻辑库存在键，自动切至首个非空库减少用户困惑
          if (entries.length === 0) {
            const firstNonEmpty = Object.entries(keyspace)
              .map(([idx, cnt]) => ({ idx: Number(idx), cnt }))
              .filter((item) => item.idx !== initialDb && item.cnt > 0)
              .sort((a, b) => a.idx - b.idx)[0];
            if (firstNonEmpty) {
              setRedisDbByConn((prev) => ({ ...prev, [conn.id]: firstNonEmpty.idx }));
              const switched = await handleScanRedisForConn(conn, firstNonEmpty.idx, {
                silentNotify: true,
              });
              onNotify(
                `db${initialDb} 暂无键，已自动切换至 db${firstNonEmpty.idx}（${switched.length} 键）`,
              );
            }
          }
        } else {
          await loadSchemaForConn(conn, true);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setConnectingConns((prev) => ({ ...prev, [conn.id]: false }));
      }
    },
    [
      onSelectConnection,
      redisDbByConn,
      loadRedisKeyspaceForConn,
      handleScanRedisForConn,
      loadSchemaForConn,
      onNotify,
    ],
  );

  const closeConnection = useCallback(
    (conn: ConnectionSummary) => {
      setOpenConns((prev) => ({ ...prev, [conn.id]: false }));
      setTestInfoMap((prev) => {
        const next = { ...prev };
        delete next[conn.id];
        return next;
      });
      setSchemasByConn((prev) => {
        const next = { ...prev };
        delete next[conn.id];
        return next;
      });
      setExpandedDbs((prev) => {
        const next: Record<string, boolean> = {};
        const prefix = `${conn.id}::`;
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(prefix)) next[k] = v;
        }
        return next;
      });
      setLoadedDbs((prev) => {
        const next: Record<string, boolean> = {};
        const prefix = `${conn.id}::`;
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(prefix)) next[k] = v;
        }
        return next;
      });
      setExpandedGroups((prev) => {
        const next: Record<string, boolean> = {};
        const prefix = `${conn.id}::`;
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(prefix)) next[k] = v;
        }
        return next;
      });
      if (conn.kind === "redis") {
        setRedisKeysByConn((prev) => {
          const next = { ...prev };
          delete next[conn.id];
          return next;
        });
        setRedisScannedByConn((prev) => {
          const next = { ...prev };
          delete next[conn.id];
          return next;
        });
        setRedisKeyspaceByConn((prev) => {
          const next = { ...prev };
          delete next[conn.id];
          return next;
        });
        setSelectedRedisKeyByConn((prev) => {
          const next = { ...prev };
          delete next[conn.id];
          return next;
        });
        setRedisCmdResultByConn((prev) => {
          const next = { ...prev };
          delete next[conn.id];
          return next;
        });
      }
      onNotify(`已关闭连接「${conn.name}」`);
    },
    [onNotify],
  );

  const toggleConnection = useCallback(
    (conn: ConnectionSummary) => {
      if (connectingConns[conn.id]) return;
      if (openConns[conn.id]) {
        closeConnection(conn);
      } else {
        void openConnection(conn);
      }
    },
    [connectingConns, openConns, closeConnection, openConnection],
  );

  // 从首页双击数据库进入「开发」时自动打开目标连接
  useEffect(() => {
    if (!openRequest || openRequest.tick === lastHandledOpenTickRef.current) return;
    const target = connections.find(
      (c) =>
        c.id === openRequest.connId &&
        DB_KINDS.includes(c.kind),
    );
    if (!target) return;
    lastHandledOpenTickRef.current = openRequest.tick;
    if (!openConns[target.id] && !connectingConns[target.id]) {
      void openConnection(target);
    }
  }, [openRequest, connections, openConns, connectingConns, openConnection]);

  const toggleDatabase = useCallback(
    async (conn: ConnectionSummary, dbName: string) => {
      const dbKey = `${conn.id}::${dbName}`;
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: dbName }));
      const currentlyOpen = Boolean(expandedDbs[dbKey]);
      if (currentlyOpen) {
        setExpandedDbs((prev) => ({ ...prev, [dbKey]: false }));
        return;
      }

      setExpandedDbs((prev) => ({ ...prev, [dbKey]: true }));
      setExpandedGroups((prev) => ({ ...prev, [`${dbKey}::tables`]: true }));

      if (!loadedDbs[dbKey] && !loadingDbs[dbKey]) {
        setLoadingDbs((prev) => ({ ...prev, [dbKey]: true }));
        setError(null);
        try {
          let tables: DbTableNode[];
          let objects: DbObjectNode[] | undefined;
          try {
            const node = await oxiBridge.dbListDatabaseObjects(conn.id, dbName);
            tables = node.tables;
            objects = node.objects;
          } catch {
            tables = await oxiBridge.dbListDatabaseTables(conn.id, dbName);
          }
          setSchemasByConn((prev) => {
            const tree = prev[conn.id];
            if (!tree) return prev;
            return {
              ...prev,
              [conn.id]: {
                databases: tree.databases.map((db) =>
                  db.name === dbName
                    ? { ...db, tables, objects: objects ?? db.objects }
                    : db,
                ),
              },
            };
          });
          setLoadedDbs((prev) => ({ ...prev, [dbKey]: true }));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setLoadingDbs((prev) => ({ ...prev, [dbKey]: false }));
        }
      }
    },
    [expandedDbs, loadedDbs, loadingDbs],
  );

  const toggleGroup = useCallback((groupKey: string) => {
    setExpandedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  }, []);

  const onOpenObjectDefinition = useCallback(
    (conn: ConnectionSummary, database: string, object: DbObjectNode) => {
      setObjectDefinitionTarget({ conn, database, object });
    },
    [],
  );

  const executeSqlStatementsDirect = async (
    conn: ConnectionSummary,
    statements: string[],
    dbName: string,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    setRunningSql(true);
    setResultViewModeByConn((prev) => ({ ...prev, [conn.id]: "results" }));
    setError(null);
    setLastFailedSql(null);
    const collected: SqlResultEntry[] = [];
    let totalElapsed = 0;

    try {
      for (let i = 0; i < statements.length; i += 1) {
        const stmt = statements[i];
        const startedAt = Date.now();
        const queryId = `sql-${startedAt}-${i}-${Math.random().toString(36).slice(2, 6)}`;
        activeQueryIdRef.current = queryId;
        try {
          const res = await oxiBridge.dbExecuteQuery(
            {
              connectionId: conn.id,
              database: dbName.trim() || null,
              sql: stmt,
              confirmed,
              confirmPhrase: confirmPhrase ?? null,
            },
            queryId,
          );
          totalElapsed += res.elapsedMs;
          collected.push({ id: queryId, sql: stmt, result: res });
          const nextHistory = appendSqlHistory({
            connectionId: conn.id,
            database: dbName.trim() || conn.database || "",
            sql: stmt,
            elapsedMs: res.elapsedMs,
            rowCount: res.rows.length,
            affectedRows: res.affectedRows,
            ok: true,
          });
          if (conn.id === connection?.id) {
            setSqlHistoryList(nextHistory);
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const prefix = statements.length > 1 ? `第 ${i + 1} 条语句失败：` : "";
          setError(`${prefix}${errMsg}`);
          setLastFailedSql({ connId: conn.id, sql: stmt, error: errMsg });
          const nextHistory = appendSqlHistory({
            connectionId: conn.id,
            database: dbName.trim() || conn.database || "",
            sql: stmt,
            elapsedMs: Date.now() - startedAt,
            rowCount: 0,
            affectedRows: 0,
            ok: false,
            errorMsg: errMsg,
          });
          if (conn.id === connection?.id) {
            setSqlHistoryList(nextHistory);
          }
          break;
        }
      }

      if (collected.length > 0) {
        setQueryResultsByConn((prev) => ({ ...prev, [conn.id]: collected }));
        setActiveResultIdxByConn((prev) => ({ ...prev, [conn.id]: collected.length - 1 }));
        if (collected.length === 1) {
          const first = collected[0].result;
          onNotify(`${first.message}（${first.elapsedMs} ms）`);
        } else {
          onNotify(`已顺序执行 ${collected.length} 条语句（总耗时 ${totalElapsed} ms）`);
        }
        if (confirmed) {
          await loadSchemaForConn(conn, false);
        }
      }
      return collected.length > 0;
    } finally {
      activeQueryIdRef.current = null;
      setRunningSql(false);
    }
  };

  const handleRunSql = async (overrideSql?: string, mode: "current" | "all" = "current") => {
    if (!connection) return;
    const editor = sqlEditorRef.current;
    let statements: string[] = [];

    if (overrideSql !== undefined) {
      const trimmed = overrideSql.trim();
      if (trimmed) statements = [trimmed];
    } else if (mode === "all") {
      statements = splitSqlStatements(sqlText).map((s) => s.sql);
    } else {
      const selected = editor?.getSelectedText().trim() ?? "";
      if (selected) {
        statements = splitSqlStatements(selected).map((s) => s.sql);
      } else {
        const cursorOffset = editor?.getCursorOffset() ?? sqlText.length;
        const single = extractStatementAtCursor(sqlText, cursorOffset).trim();
        if (single) statements = [single];
      }
    }

    if (statements.length === 0) {
      setError("请输入要执行的 SQL 语句");
      return;
    }

    // 逐条评估风控并取最高风险级别（L2 > L1 > L0），严禁绕过服务端确认
    const riskRank = { l0_read_only: 0, l1_write_change: 1, l2_destructive: 2 } as const;
    let highestReq: RiskAssessInput | null = null;
    let highestAssessment: Awaited<ReturnType<typeof oxiBridge.assessCommandRisk>> | null = null;

    for (const stmt of statements) {
      const req: RiskAssessInput = {
        domain: "sql",
        command: stmt,
        env: connection.env,
        targetName: connection.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (
        !highestAssessment ||
        riskRank[assessment.level] > riskRank[highestAssessment.level] ||
        (assessment.requiresConfirmation && !highestAssessment.requiresConfirmation)
      ) {
        highestReq = req;
        highestAssessment = assessment;
      }
    }

    if (highestReq && highestAssessment?.requiresConfirmation) {
      const previewReq: RiskAssessInput =
        statements.length > 1
          ? { ...highestReq, command: statements.join(";\n") }
          : highestReq;
      setPendingRisk({
        req: previewReq,
        assessment: highestAssessment,
        run: async (phrase) => {
          await executeSqlStatementsDirect(connection, statements, activeDatabase, true, phrase);
        },
      });
      return;
    }

    await executeSqlStatementsDirect(connection, statements, activeDatabase, false);
  };

  const executeTableQueryDirect = useCallback(
    async (
      conn: ConnectionSummary,
      tabId: string,
      database: string,
      sql: string,
      confirmed: boolean,
      confirmPhrase?: string,
    ) => {
      updateTableTab(conn, tabId, (t) => ({ ...t, loading: true, lastSql: sql }));
      setError(null);
      try {
        const res = await oxiBridge.dbExecuteQuery({
          connectionId: conn.id,
          database: database.trim() || null,
          sql,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        updateTableTab(conn, tabId, (t) => ({ ...t, loading: false, result: res, lastSql: sql }));
        setPendingInsertsByTab((prev) => {
          if (!prev[tabId]) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        });
        setPendingEditsByTab((prev) => {
          if (!prev[tabId]) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        });
        setSelectedRowKeysByTab((prev) => {
          if (!prev[tabId]) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        });
        setColFiltersByTab((prev) => {
          if (!prev[tabId]) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        });
        setActiveColFilter((prev) => (prev && prev.tabId === tabId ? null : prev));
        setActiveInlineCell((prev) => (prev && prev.tabId === tabId ? null : prev));
      } catch (err) {
        updateTableTab(conn, tabId, (t) => ({ ...t, loading: false }));
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [updateTableTab],
  );

  const runTableQuery = useCallback(
    async (conn: ConnectionSummary, snapshot: TableViewerTab) => {
      if (snapshot.whereClause.includes(";") || snapshot.orderByClause.includes(";")) {
        setError("WHERE / ORDER BY 筛选条件不允许包含分号 `;`");
        return;
      }
      const sql = buildTableSelectSql(
        conn.kind,
        snapshot.database,
        snapshot.tableName,
        snapshot.whereClause,
        snapshot.orderByClause,
        snapshot.page,
        snapshot.pageSize,
      );
      const req: RiskAssessInput = {
        domain: "sql",
        command: sql,
        env: conn.env,
        targetName: conn.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        setPendingRisk({
          req,
          assessment,
          run: (phrase) =>
            executeTableQueryDirect(conn, snapshot.id, snapshot.database, sql, true, phrase),
        });
        return;
      }
      await executeTableQueryDirect(conn, snapshot.id, snapshot.database, sql, false);
    },
    [executeTableQueryDirect],
  );

  const loadTableStructure = useCallback(
    async (conn: ConnectionSummary, tabId: string, database: string, tableName: string) => {
      updateTableTab(conn, tabId, (t) => ({ ...t, loadingStructure: true }));
      try {
        const structure = await oxiBridge.dbTableStructure(conn.id, database || null, tableName);
        updateTableTab(conn, tabId, (t) => ({ ...t, structure, loadingStructure: false }));
        return structure;
      } catch (err) {
        updateTableTab(conn, tabId, (t) => ({ ...t, loadingStructure: false }));
        onNotify(`加载表结构失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [updateTableTab, onNotify],
  );

  /** 确保增删改前已拿到表结构元数据（主键、可空性、默认值与字段类型）。 */
  const ensureTableStructureForMutation = useCallback(
    async (conn: ConnectionSummary, tab: TableViewerTab): Promise<DbTableStructure | null> => {
      if (tab.structure) return tab.structure;
      return loadTableStructure(conn, tab.id, tab.database, tab.tableName);
    },
    [loadTableStructure],
  );

  /** 刷新指定表查看器标签页的最新分页数据。 */
  const refreshTableTabById = useCallback(
    (conn: ConnectionSummary, tabId: string) => {
      const list = tabsByConnRef.current[conn.id] ?? [];
      const latest = list.find(
        (t): t is TableViewerTab => t.kind === "table" && t.id === tabId,
      );
      if (latest) {
        void runTableQuery(conn, latest);
      }
    },
    [runTableQuery],
  );

  /** 在表格顶部直接插入一条行内可编辑新记录（无需弹窗，填写完毕后点击提交）。 */
  const handleOpenInsertRow = useCallback(
    async (conn: ConnectionSummary, tab: TableViewerTab) => {
      if (tab.isView) {
        onNotify("视图为只读对象，不支持直接新增记录");
        return;
      }
      const structure = await ensureTableStructureForMutation(conn, tab);
      const colMetaMap = new Map<string, DbColumnMeta>();
      for (const col of structure?.columns ?? []) {
        colMetaMap.set(col.name, col);
      }
      const gridColumns =
        tab.result && tab.result.columns.length > 0
          ? tab.result.columns
          : (structure?.columns.map((c) => c.name) ?? []);
      if (gridColumns.length === 0) {
        onNotify("未能获取表字段列表，请先刷新表结构后重试");
        return;
      }

      const fields: Record<string, PendingInsertFieldDraft> = {};
      let firstFocusIdx = -1;
      gridColumns.forEach((col, idx) => {
        const meta = colMetaMap.get(col);
        const hasDefault = columnHasAutoDefault(conn.kind, meta);
        const isNull = !hasDefault && meta?.nullable === true;
        const initBoolVal =
          !hasDefault && !isNull && isBooleanSqlType(meta?.dataType) ? "false" : "";
        fields[col] = {
          value: initBoolVal,
          isNull,
          useDefault: hasDefault,
        };
        if (
          firstFocusIdx === -1 &&
          !hasDefault &&
          !isBinarySqlType(meta?.dataType)
        ) {
          firstFocusIdx = idx;
        }
      });
      if (firstFocusIdx === -1) {
        firstFocusIdx = gridColumns.findIndex((c) => !isBinarySqlType(colMetaMap.get(c)?.dataType));
        if (firstFocusIdx === -1) firstFocusIdx = 0;
      }

      const tempId = `new-${Date.now()}-${insertRowSeqRef.current++}`;
      setPendingInsertsByTab((prev) => ({
        ...prev,
        [tab.id]: [...(prev[tab.id] ?? []), { tempId, fields }],
      }));
      const focusCol = gridColumns[firstFocusIdx];
      const focusDraft = fields[focusCol];
      setActiveInlineCell({
        kind: "insert",
        tabId: tab.id,
        tempId,
        colIndex: firstFocusIdx,
        colName: focusCol,
        value: focusDraft.value,
        isNull: focusDraft.isNull,
        useDefault: focusDraft.useDefault,
      });
    },
    [ensureTableStructureForMutation, onNotify],
  );

  /** 打开「修改数据记录」弹窗（双击单元格时可自动聚焦目标字段）。 */
  const handleOpenEditRow = useCallback(
    async (
      conn: ConnectionSummary,
      tab: TableViewerTab,
      row: unknown[],
      focusColumn?: string | null,
    ) => {
      if (tab.isView) {
        onNotify("视图为只读对象，不支持直接修改记录");
        return;
      }
      const resultColumns = tab.result?.columns ?? [];
      if (resultColumns.length === 0) {
        onNotify("当前结果集缺少列信息，无法编辑该行");
        return;
      }
      const structure = await ensureTableStructureForMutation(conn, tab);
      const colMetaMap = new Map<string, DbColumnMeta>();
      for (const col of structure?.columns ?? []) {
        colMetaMap.set(col.name, col);
      }
      setRowEditorError(null);
      setRowEditorSubmitting(false);
      setRowEditor({
        mode: "edit",
        conn,
        tabId: tab.id,
        database: tab.database,
        tableName: tab.tableName,
        columns: resultColumns,
        colMetaMap,
        originalRow: row,
        originalColumns: resultColumns,
        structure,
        focusColumn: focusColumn ?? null,
      });
    },
    [ensureTableStructureForMutation, onNotify],
  );

  /** 提交新增 / 修改 SQL（统一走本地风险评估与风控复核，成功后自动刷新当前表）。 */
  const handleSubmitRowEditor = useCallback(
    async (sql: string) => {
      if (!rowEditor) return;
      const snapshot = rowEditor;
      setRowEditorError(null);

      const executeMutation = async (confirmed: boolean, confirmPhrase?: string) => {
        setRowEditorSubmitting(true);
        setRowEditorError(null);
        try {
          const res = await oxiBridge.dbExecuteQuery({
            connectionId: snapshot.conn.id,
            database: snapshot.database || null,
            sql,
            confirmed,
            confirmPhrase,
          });
          setRowEditor(null);
          const actionLabel = snapshot.mode === "insert" ? "新增成功" : "修改成功";
          onNotify(`${actionLabel}，影响 ${res.affectedRows} 行（${res.elapsedMs} ms）`);
          refreshTableTabById(snapshot.conn, snapshot.tabId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setRowEditorError(msg);
          onNotify(`${snapshot.mode === "insert" ? "新增" : "修改"}失败：${msg}`);
        } finally {
          setRowEditorSubmitting(false);
        }
      };

      const req: RiskAssessInput = {
        domain: "sql",
        command: sql,
        env: snapshot.conn.env,
        targetName: snapshot.conn.name,
      };
      try {
        const assessment = await oxiBridge.assessCommandRisk(req);
        if (assessment.requiresConfirmation) {
          setPendingRisk({
            req,
            assessment,
            run: (phrase) => executeMutation(true, phrase),
          });
          return;
        }
        await executeMutation(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRowEditorError(msg);
        onNotify(`风控评估失败：${msg}`);
      }
    },
    [rowEditor, onNotify, refreshTableTabById],
  );

  /** 批量删除多条表格记录（支持同时移除新增草稿行 + 经一次风控复核逐条 DELETE 既有行）。 */
  const handleDeleteRowSelection = useCallback(
    async (conn: ConnectionSummary, tab: TableViewerTab, keys: string[]) => {
      if (tab.isView) {
        onNotify("视图为只读对象，不支持直接删除记录");
        return;
      }
      if (keys.length === 0) return;

      const insertTempIds = keys
        .filter((k) => k.startsWith("new:"))
        .map((k) => k.slice(4));
      const existingIndices = Array.from(
        new Set(
          keys
            .filter((k) => k.startsWith("row:"))
            .map((k) => Number(k.slice(4)))
            .filter((n) => Number.isInteger(n) && n >= 0),
        ),
      ).sort((a, b) => a - b);

      // 新增草稿行尚未入库，直接移除即可
      if (insertTempIds.length > 0) {
        const removeSet = new Set(insertTempIds);
        setPendingInsertsByTab((prev) => {
          const list = prev[tab.id];
          if (!list) return prev;
          const remaining = list.filter((r) => !removeSet.has(r.tempId));
          const next = { ...prev };
          if (remaining.length === 0) delete next[tab.id];
          else next[tab.id] = remaining;
          return next;
        });
        setActiveInlineCell((cur) =>
          cur && cur.kind === "insert" && cur.tabId === tab.id && removeSet.has(cur.tempId)
            ? null
            : cur,
        );
        setSelectedRowKeysByTab((prev) => {
          const cur = prev[tab.id];
          if (!cur) return prev;
          const nextKeys = cur.filter((k) => !k.startsWith("new:") || !removeSet.has(k.slice(4)));
          const next = { ...prev };
          if (nextKeys.length === 0) delete next[tab.id];
          else next[tab.id] = nextKeys;
          return next;
        });
        if (existingIndices.length === 0) {
          onNotify(`已移除 ${insertTempIds.length} 条新增草稿行`);
          return;
        }
      }

      const resultColumns = tab.result?.columns ?? [];
      const resultRows = tab.result?.rows ?? [];
      if (resultColumns.length === 0 || existingIndices.length === 0) return;

      const structure = await ensureTableStructureForMutation(conn, tab);
      const deleteSqls: { rowIndex: number; sql: string }[] = [];
      let skippedCount = 0;
      for (const rowIndex of existingIndices) {
        const row = resultRows[rowIndex];
        if (!row) continue;
        const whereInfo = buildRowWhereClause(conn.kind, resultColumns, row, structure);
        if (!whereInfo) {
          skippedCount += 1;
          continue;
        }
        const sql = buildTableDeleteSql(
          conn.kind,
          tab.database,
          tab.tableName,
          whereInfo.clause,
          whereInfo.usedPrimaryKey,
        );
        if (sql) {
          deleteSqls.push({ rowIndex, sql });
        }
      }

      if (deleteSqls.length === 0) {
        onNotify("所选行缺少主键且无可精确匹配的列，无法安全生成 DELETE 条件");
        return;
      }

      const combinedSql = deleteSqls.map((d) => d.sql).join("\n");

      const executeDeleteBatch = async (confirmed: boolean, confirmPhrase?: string) => {
        try {
          const res = await oxiBridge.dbExecuteBatchTx({
            connectionId: conn.id,
            database: tab.database || null,
            statements: deleteSqls.map((d) => d.sql),
            confirmed,
            confirmPhrase,
          });
          setSelectedRowKeysByTab((prev) => {
            if (!prev[tab.id]) return prev;
            const next = { ...prev };
            delete next[tab.id];
            return next;
          });
          const skipNote = skippedCount > 0 ? `（另有 ${skippedCount} 行缺少定位条件未删除）` : "";
          onNotify(
            `删除成功（原子事务），共影响 ${res.totalAffectedRows} 行（${res.elapsedMs} ms）${skipNote}`,
          );
          refreshTableTabById(conn, tab.id);
        } catch (err) {
          onNotify(`删除失败：${err instanceof Error ? err.message : String(err)}`);
        }
      };

      const req: RiskAssessInput = {
        domain: "sql",
        command: combinedSql,
        env: conn.env,
        targetName: conn.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        setPendingRisk({
          req,
          assessment,
          run: (phrase) => executeDeleteBatch(true, phrase),
        });
        return;
      }
      await executeDeleteBatch(false);
    },
    [ensureTableStructureForMutation, onNotify, refreshTableTabById],
  );

  /** 单击行号或单元格更新行选中态（支持普通单选、Ctrl 多选与 Shift 连续多选）。 */
  const handleSelectTableRow = useCallback(
    (
      tabId: string,
      rowKey: string,
      existingRowIndex: number | null,
      e?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
    ) => {
      const isCtrl = Boolean(e && (e.ctrlKey || e.metaKey));
      const isShift = Boolean(e && e.shiftKey);

      setSelectedRowKeysByTab((prev) => {
        const cur = prev[tabId] ?? [];
        if (isShift && existingRowIndex !== null) {
          const anchor = selectionAnchorByTab[tabId] ?? existingRowIndex;
          const start = Math.min(anchor, existingRowIndex);
          const end = Math.max(anchor, existingRowIndex);
          const rangeKeys: string[] = [];
          for (let i = start; i <= end; i += 1) {
            rangeKeys.push(`row:${i}`);
          }
          return { ...prev, [tabId]: rangeKeys };
        }
        if (isCtrl) {
          const exists = cur.includes(rowKey);
          const nextKeys = exists ? cur.filter((k) => k !== rowKey) : [...cur, rowKey];
          return { ...prev, [tabId]: nextKeys };
        }
        return { ...prev, [tabId]: [rowKey] };
      });

      if (!isShift && existingRowIndex !== null) {
        setSelectionAnchorByTab((prev) => ({ ...prev, [tabId]: existingRowIndex }));
      }
    },
    [selectionAnchorByTab],
  );

  /** 将当前正在输入的行内单元格状态合并到指定表页的既有行修改映射中。 */
  const mergeActiveInlineIntoPending = useCallback(
    (
      tabId: string,
      base: Record<number, PendingRowEditsMap>,
      active: typeof activeInlineCell,
    ): Record<number, PendingRowEditsMap> => {
      if (!active || active.kind !== "existing" || active.tabId !== tabId) return base;
      const draft: CellEditorDraft = { value: active.value, isNull: active.isNull };
      const next: Record<number, PendingRowEditsMap> = { ...base };
      const existingRow = base[active.rowIndex] ? { ...base[active.rowIndex] } : {};
      if (isCellDraftEqual(draft, active.originalDraft)) {
        delete existingRow[active.colName];
        if (Object.keys(existingRow).length === 0) {
          delete next[active.rowIndex];
        } else {
          next[active.rowIndex] = existingRow;
        }
      } else {
        existingRow[active.colName] = draft;
        next[active.rowIndex] = existingRow;
      }
      return next;
    },
    [],
  );

  /** 将当前正在输入的新增行单元格状态合并到指定表页的待提交新增行列表中。 */
  const mergeActiveInlineIntoInserts = useCallback(
    (
      tabId: string,
      base: PendingInsertRowSpec[],
      active: typeof activeInlineCell,
    ): PendingInsertRowSpec[] => {
      if (!active || active.kind !== "insert" || active.tabId !== tabId) return base;
      return base.map((row) =>
        row.tempId === active.tempId
          ? {
              ...row,
              fields: {
                ...row.fields,
                [active.colName]: {
                  value: active.value,
                  isNull: active.isNull,
                  useDefault: active.useDefault,
                },
              },
            }
          : row,
      );
    },
    [],
  );

  /** 将当前活动行内单元格写入暂存区（既有行修改或新增行草稿）并退出输入态。 */
  const commitActiveInlineCell = useCallback(
    (cell: typeof activeInlineCell) => {
      if (!cell) return;
      if (cell.kind === "existing") {
        setPendingEditsByTab((prev) => {
          const merged = mergeActiveInlineIntoPending(cell.tabId, prev[cell.tabId] ?? {}, cell);
          if (Object.keys(merged).length === 0) {
            if (!prev[cell.tabId]) return prev;
            const next = { ...prev };
            delete next[cell.tabId];
            return next;
          }
          return { ...prev, [cell.tabId]: merged };
        });
        setActiveInlineCell((cur) =>
          cur &&
          cur.kind === "existing" &&
          cur.tabId === cell.tabId &&
          cur.rowIndex === cell.rowIndex &&
          cur.colIndex === cell.colIndex
            ? null
            : cur,
        );
      } else {
        setPendingInsertsByTab((prev) => {
          const curList = prev[cell.tabId];
          if (!curList) return prev;
          return {
            ...prev,
            [cell.tabId]: mergeActiveInlineIntoInserts(cell.tabId, curList, cell),
          };
        });
        setActiveInlineCell((cur) =>
          cur &&
          cur.kind === "insert" &&
          cur.tabId === cell.tabId &&
          cur.tempId === cell.tempId &&
          cur.colIndex === cell.colIndex
            ? null
            : cur,
        );
      }
    },
    [mergeActiveInlineIntoPending, mergeActiveInlineIntoInserts],
  );

  /** 打开右侧单元格详情与 JSON / 时间戳查看器。 */
  const handleOpenCellInspector = useCallback(
    (
      tab: TableViewerTab,
      rowIndex: number,
      colIndex: number,
      colName: string,
      originalRaw: unknown,
      meta?: DbColumnMeta,
    ) => {
      const originalDraft = rowCellToInlineDraft(originalRaw);
      const pendingDraft = pendingEditsByTab[tab.id]?.[rowIndex]?.[colName];
      const current = pendingDraft ?? originalDraft;
      setInspectedCell({
        tabId: tab.id,
        rowIndex,
        colIndex,
        colName,
        originalRaw,
        currentValue: current.value,
        currentIsNull: current.isNull,
        meta,
      });
    },
    [pendingEditsByTab],
  );

  /** 将单元格详情抽屉中的编辑暂存至本行待提交变更，保持与行内编辑一致的事务提交与风控。 */
  const handleStageInspectorEdit = useCallback(
    (
      tabId: string,
      rowIndex: number,
      colName: string,
      originalRaw: unknown,
      nextValue: string,
      nextIsNull: boolean,
    ) => {
      const originalDraft = rowCellToInlineDraft(originalRaw);
      const nextDraft: CellEditorDraft = { value: nextValue, isNull: nextIsNull };
      setPendingEditsByTab((prev) => {
        const tabMap = { ...(prev[tabId] ?? {}) };
        const rowMap = { ...(tabMap[rowIndex] ?? {}) };
        if (isCellDraftEqual(originalDraft, nextDraft)) {
          delete rowMap[colName];
        } else {
          rowMap[colName] = nextDraft;
        }
        if (Object.keys(rowMap).length === 0) {
          delete tabMap[rowIndex];
        } else {
          tabMap[rowIndex] = rowMap;
        }
        const nextAll = { ...prev };
        if (Object.keys(tabMap).length === 0) {
          delete nextAll[tabId];
        } else {
          nextAll[tabId] = tabMap;
        }
        return nextAll;
      });
      setInspectedCell((cur) =>
        cur && cur.tabId === tabId && cur.rowIndex === rowIndex && cur.colName === colName
          ? { ...cur, currentValue: nextValue, currentIsNull: nextIsNull }
          : cur,
      );
      onNotify(`已暂存第 ${rowIndex + 1} 行「${colName}」修改，点击上方「提交变更」落库`);
    },
    [onNotify],
  );

  /** 双击既有行单元格进入行内编辑态（跳过只读视图与二进制占位列）。 */
  const handleStartInlineEdit = useCallback(
    (
      tab: TableViewerTab,
      rowIndex: number,
      colIndex: number,
      colName: string,
      originalCell: unknown,
      meta?: DbColumnMeta,
    ) => {
      if (tab.isView) return;
      if (isBinaryPlaceholder(originalCell) || isBinarySqlType(meta?.dataType)) {
        onNotify("二进制列（bytea / blob）暂不支持行内文本编辑");
        return;
      }
      const originalDraft = rowCellToInlineDraft(originalCell);
      const pendingDraft = pendingEditsByTab[tab.id]?.[rowIndex]?.[colName];
      const initDraft = pendingDraft ?? originalDraft;
      setActiveInlineCell({
        kind: "existing",
        tabId: tab.id,
        rowIndex,
        colIndex,
        colName,
        value: initDraft.value,
        isNull: initDraft.isNull,
        originalDraft,
      });
    },
    [pendingEditsByTab, onNotify],
  );

  /** 点击或双击新增行单元格进入行内录入态。 */
  const handleStartInsertCellEdit = useCallback(
    (
      tab: TableViewerTab,
      insertRow: PendingInsertRowSpec,
      colIndex: number,
      colName: string,
      meta?: DbColumnMeta,
    ) => {
      if (tab.isView) return;
      if (isBinarySqlType(meta?.dataType)) {
        onNotify("二进制列（bytea / blob）暂不支持行内文本录入");
        return;
      }
      const field = insertRow.fields[colName] ?? {
        value: "",
        isNull: meta?.nullable === true,
        useDefault: false,
      };
      setActiveInlineCell({
        kind: "insert",
        tabId: tab.id,
        tempId: insertRow.tempId,
        colIndex,
        colName,
        value: field.value,
        isNull: field.isNull,
        useDefault: field.useDefault,
      });
    },
    [onNotify],
  );

  /** 移除一条尚未提交的行内新增草稿行。 */
  const handleRemovePendingInsertRow = useCallback((tabId: string, tempId: string) => {
    setActiveInlineCell((cur) =>
      cur && cur.kind === "insert" && cur.tabId === tabId && cur.tempId === tempId ? null : cur,
    );
    setPendingInsertsByTab((prev) => {
      const list = prev[tabId];
      if (!list) return prev;
      const filtered = list.filter((r) => r.tempId !== tempId);
      const next = { ...prev };
      if (filtered.length === 0) {
        delete next[tabId];
      } else {
        next[tabId] = filtered;
      }
      return next;
    });
  }, []);

  /** 撤销单行或整张表的未提交行内新增与修改。 */
  const handleDiscardPendingEdits = useCallback((tabId: string, rowIndex?: number) => {
    setActiveInlineCell((cur) => {
      if (!cur || cur.tabId !== tabId) return cur;
      if (rowIndex === undefined) return null;
      if (cur.kind === "existing" && cur.rowIndex === rowIndex) return null;
      return cur;
    });
    if (rowIndex === undefined) {
      setPendingInsertsByTab((prev) => {
        if (!prev[tabId]) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
    }
    setPendingEditsByTab((prev) => {
      const tabMap = prev[tabId];
      if (!tabMap) return prev;
      if (rowIndex === undefined) {
        const next = { ...prev };
        delete next[tabId];
        return next;
      }
      if (!tabMap[rowIndex]) return prev;
      const nextTabMap = { ...tabMap };
      delete nextTabMap[rowIndex];
      const next = { ...prev };
      if (Object.keys(nextTabMap).length === 0) {
        delete next[tabId];
      } else {
        next[tabId] = nextTabMap;
      }
      return next;
    });
    if (rowIndex === undefined) {
      setShowPendingSqlPreview((prev) => ({ ...prev, [tabId]: false }));
    }
  }, []);

  /** 统一提交当前表页全部暂存的行内新增与单元格修改（一次风控复核后依次落库并自动刷新）。 */
  const handleCommitPendingEdits = useCallback(
    async (conn: ConnectionSummary, tab: TableViewerTab) => {
      if (committingTabId === tab.id) return;
      const activeForTab =
        activeInlineCell && activeInlineCell.tabId === tab.id ? activeInlineCell : null;
      const effectiveInserts = mergeActiveInlineIntoInserts(
        tab.id,
        pendingInsertsByTab[tab.id] ?? [],
        activeForTab,
      );
      const effectivePending = mergeActiveInlineIntoPending(
        tab.id,
        pendingEditsByTab[tab.id] ?? {},
        activeForTab,
      );
      if (activeForTab) {
        commitActiveInlineCell(activeForTab);
      }
      if (effectiveInserts.length === 0 && Object.keys(effectivePending).length === 0) return;

      const structure = await ensureTableStructureForMutation(conn, tab);
      const gridColumns =
        tab.result && tab.result.columns.length > 0
          ? tab.result.columns
          : (structure?.columns.map((c) => c.name) ?? []);
      if (gridColumns.length === 0) {
        onNotify("当前表缺少列元数据，无法提交变更");
        return;
      }

      const insertItems = buildBatchRowInsertStatements(
        conn.kind,
        tab.database,
        tab.tableName,
        gridColumns,
        effectiveInserts,
        structure,
      );
      const updatePlan =
        tab.result && tab.result.columns.length > 0
          ? buildBatchRowUpdateStatements(
              conn.kind,
              tab.database,
              tab.tableName,
              tab.result.columns,
              tab.result.rows,
              effectivePending,
              structure,
            )
          : { items: [], errors: [], totalChanges: 0, hasNonPkFallback: false };

      type BatchOp =
        | { kind: "insert"; tempId: string; label: string; sql: string }
        | { kind: "update"; rowIndex: number; label: string; sql: string };

      const ops: BatchOp[] = [
        ...insertItems.map((it, idx) => ({
          kind: "insert" as const,
          tempId: it.tempId,
          label: `新增第 ${idx + 1} 行`,
          sql: it.sql,
        })),
        ...updatePlan.items.map((it) => ({
          kind: "update" as const,
          rowIndex: it.rowIndex,
          label: `第 ${(tab.page - 1) * tab.pageSize + it.rowIndex + 1} 行`,
          sql: it.sql,
        })),
      ];

      if (ops.length === 0) {
        onNotify(updatePlan.errors[0]?.reason ?? "没有可提交的有效变更");
        return;
      }

      const combinedSql = ops.map((op) => op.sql).join("\n");

      const executeBatch = async (confirmed: boolean, confirmPhrase?: string) => {
        setCommittingTabId(tab.id);
        try {
          const res = await oxiBridge.dbExecuteBatchTx({
            connectionId: conn.id,
            database: tab.database || null,
            statements: ops.map((op) => op.sql),
            confirmed,
            confirmPhrase,
          });

          setPendingInsertsByTab((prev) => {
            if (!prev[tab.id]) return prev;
            const next = { ...prev };
            delete next[tab.id];
            return next;
          });
          setPendingEditsByTab((prev) => {
            if (!prev[tab.id]) return prev;
            const next = { ...prev };
            delete next[tab.id];
            return next;
          });
          setShowPendingSqlPreview((prev) => ({ ...prev, [tab.id]: false }));

          const parts: string[] = [];
          if (insertItems.length > 0) parts.push(`新增 ${insertItems.length} 行`);
          if (updatePlan.items.length > 0) {
            parts.push(`更新 ${updatePlan.items.length} 行（${updatePlan.totalChanges} 处修改）`);
          }
          const skippedNote =
            updatePlan.errors.length > 0
              ? `（另有 ${updatePlan.errors.length} 行缺少定位条件未提交）`
              : "";
          onNotify(
            `提交成功（原子事务）：${parts.join("，")}，共影响 ${res.totalAffectedRows} 行（${res.elapsedMs} ms）${skippedNote}`,
          );
          refreshTableTabById(conn, tab.id);
        } catch (err) {
          onNotify(`提交失败（已自动回滚）：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setCommittingTabId(null);
        }
      };

      const req: RiskAssessInput = {
        domain: "sql",
        command: combinedSql,
        env: conn.env,
        targetName: conn.name,
      };
      try {
        const assessment = await oxiBridge.assessCommandRisk(req);
        if (assessment.requiresConfirmation) {
          setPendingRisk({
            req,
            assessment,
            run: (phrase) => executeBatch(true, phrase),
          });
          return;
        }
        await executeBatch(false);
      } catch (err) {
        onNotify(`风控评估失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [
      committingTabId,
      activeInlineCell,
      pendingInsertsByTab,
      pendingEditsByTab,
      mergeActiveInlineIntoInserts,
      mergeActiveInlineIntoPending,
      commitActiveInlineCell,
      ensureTableStructureForMutation,
      onNotify,
      refreshTableTabById,
    ],
  );

  /** 强制刷新指定数据库的表与视图列表（供对象树右键菜单调用）。 */
  const handleRefreshDatabaseTables = useCallback(
    async (conn: ConnectionSummary, dbName: string) => {
      const dbKey = `${conn.id}::${dbName}`;
      setExpandedDbs((prev) => ({ ...prev, [dbKey]: true }));
      setLoadingDbs((prev) => ({ ...prev, [dbKey]: true }));
      setError(null);
      try {
        const tables = await oxiBridge.dbListDatabaseTables(conn.id, dbName);
        setSchemasByConn((prev) => {
          const tree = prev[conn.id];
          if (!tree) return prev;
          return {
            ...prev,
            [conn.id]: {
              databases: tree.databases.map((db) =>
                db.name === dbName ? { ...db, tables } : db,
              ),
            },
          };
        });
        setLoadedDbs((prev) => ({ ...prev, [dbKey]: true }));
        onNotify(`已刷新 ${dbName} 表列表（${tables.length} 项）`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingDbs((prev) => ({ ...prev, [dbKey]: false }));
      }
    },
    [onNotify],
  );

  const openTableViewer = useCallback(
    (
      conn: ConnectionSummary,
      database: string,
      tableName: string,
      tableType = "TABLE",
      initialViewMode: "data" | "structure" | "ddl" = "data",
    ) => {
      const isView = tableType.toUpperCase() === "VIEW";
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      if (conn.kind === "mongodb") {
        setMongoTargetByConn((prev) => ({
          ...prev,
          [conn.id]: { database, collection: tableName },
        }));
        return;
      }

      const existing = (tabsByConn[conn.id] ?? []).find(
        (t): t is TableViewerTab =>
          t.kind === "table" && t.database === database && t.tableName === tableName,
      );
      if (existing) {
        setActiveTabByConn((prev) => ({ ...prev, [conn.id]: existing.id }));
        if (existing.isView !== isView || existing.viewMode !== initialViewMode) {
          updateTableTab(conn, existing.id, (t) => ({
            ...t,
            isView,
            viewMode: initialViewMode,
          }));
        }
        if (!existing.result && !existing.loading) {
          void runTableQuery(conn, existing);
        }
        if (!existing.structure && !existing.loadingStructure) {
          void loadTableStructure(conn, existing.id, database, tableName);
        }
        return;
      }

      const tabId = `tbl-${database}-${tableName}-${Date.now()}`;
      const newTab: TableViewerTab = {
        id: tabId,
        kind: "table",
        title: tableName,
        database,
        tableName,
        isView,
        whereClause: "",
        orderByClause: "",
        page: 1,
        pageSize: 100,
        viewMode: initialViewMode,
        result: null,
        structure: null,
        loading: true,
        loadingStructure: true,
        lastSql: buildTableSelectSql(conn.kind, database, tableName, "", "", 1, 100),
      };

      setTabsByConn((prev) => ({
        ...prev,
        [conn.id]: [...ensureConnTabs(conn, prev), newTab],
      }));
      setActiveTabByConn((prev) => ({ ...prev, [conn.id]: tabId }));

      void runTableQuery(conn, newTab);
      void loadTableStructure(conn, tabId, database, tableName);
    },
    [
      onSelectConnection,
      tabsByConn,
      ensureConnTabs,
      updateTableTab,
      runTableQuery,
      loadTableStructure,
    ],
  );

  const handleNewQueryTab = useCallback(
    (prefillSql = "") => {
      if (!connection) return;
      const id = `q-${Date.now()}-${tabSeqRef.current++}`;
      setTabsByConn((prev) => {
        const list = ensureConnTabs(connection, prev);
        const tab: SqlQueryTab = {
          id,
          kind: "query",
          title: `查询 ${nextQueryTabNumber(list)}`,
          sql: prefillSql,
        };
        return {
          ...prev,
          [connection.id]: [...list, tab],
        };
      });
      setActiveTabByConn((prev) => ({ ...prev, [connection.id]: id }));
    },
    [connection, ensureConnTabs],
  );

  /** 在指定连接的指定数据库中新建查询标签页（供对象树右键菜单调用）。 */
  const handleNewQueryInDatabase = useCallback(
    (conn: ConnectionSummary, database: string, prefillSql = "") => {
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      const id = `q-${Date.now()}-${tabSeqRef.current++}`;
      setTabsByConn((prev) => {
        const list = ensureConnTabs(conn, prev);
        const tabNum = nextQueryTabNumber(list);
        return {
          ...prev,
          [conn.id]: [
            ...list,
            {
              id,
              kind: "query",
              title: `查询 ${tabNum}`,
              sql: prefillSql,
            },
          ],
        };
      });
      setActiveTabByConn((prev) => ({ ...prev, [conn.id]: id }));
    },
    [onSelectConnection, ensureConnTabs],
  );

  /** 对象树右键触发的高危 DDL/清空表操作：强制经服务端风控评估与口令确认弹窗，成功后刷新对象树。 */
  const handleRunSchemaDangerSql = useCallback(
    async (conn: ConnectionSummary, database: string, sql: string) => {
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      const req: RiskAssessInput = {
        domain: "sql",
        command: sql,
        env: conn.env,
        targetName: conn.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      const execConfirmed = async (phrase?: string) => {
        await executeSqlStatementsDirect(conn, [sql], database, true, phrase);
        await loadSchemaForConn(conn, false);
      };
      if (assessment.requiresConfirmation) {
        setPendingRisk({
          req,
          assessment,
          run: execConfirmed,
        });
        return;
      }
      await execConfirmed();
    },
    [onSelectConnection, loadSchemaForConn],
  );

  /** 表/视图重命名（L1）：按方言生成安全 DDL，经 oxihelm-core 风控确认后执行并同步对象树与已打开标签。 */
  const handleRenameSchemaObject = useCallback(
    async (
      conn: ConnectionSummary,
      database: string,
      tableName: string,
      tableType: string,
      newName: string,
    ) => {
      let sql: string;
      try {
        sql = buildRenameObjectSql({
          kind: conn.kind,
          database,
          tableName,
          newName,
          isView: tableType.toUpperCase() === "VIEW",
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      const req: RiskAssessInput = {
        domain: "sql",
        command: sql,
        env: conn.env,
        targetName: conn.name,
      };
      try {
        const assessment = await oxiBridge.assessCommandRisk(req);
        const execConfirmed = async (phrase?: string) => {
          const ok = await executeSqlStatementsDirect(conn, [sql], database, true, phrase);
          if (!ok) return;
          setTabsByConn((prev) => {
            const list = prev[conn.id];
            if (!list) return prev;
            return {
              ...prev,
              [conn.id]: list.map((t) =>
                t.kind === "table" && t.database === database && t.tableName === tableName
                  ? { ...t, title: newName, tableName: newName, structure: null }
                  : t,
              ),
            };
          });
          await handleRefreshDatabaseTables(conn, database);
          for (const tab of tabsByConn[conn.id] ?? []) {
            if (tab.kind !== "table" || tab.database !== database || tab.tableName !== tableName) {
              continue;
            }
            void loadTableStructure(conn, tab.id, database, newName);
            void runTableQuery(conn, { ...tab, tableName: newName });
          }
        };
        if (assessment.requiresConfirmation) {
          setPendingRisk({ req, assessment, run: execConfirmed });
          return;
        }
        await execConfirmed();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      onSelectConnection,
      handleRefreshDatabaseTables,
      tabsByConn,
      loadTableStructure,
      runTableQuery,
    ],
  );

  /** 打开「可视化新建表」设计器。 */
  const handleOpenCreateTable = useCallback(
    (conn: ConnectionSummary, database: string) => {
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      setTableDesigner({ mode: "create", conn, database, structure: null });
    },
    [onSelectConnection],
  );

  /** 加载最新表结构并打开「编辑表结构」设计器。 */
  const handleOpenAlterTable = useCallback(
    async (conn: ConnectionSummary, database: string, tableName: string) => {
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));
      try {
        const structure = await oxiBridge.dbTableStructure(conn.id, database || null, tableName);
        setTableDesigner({ mode: "alter", conn, database, structure });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [onSelectConnection],
  );

  /** 执行表结构设计器生成的 DDL：逐条评估风险并经风控确认弹窗后顺序执行，刷新对象树与表结构。 */
  const handleExecuteDesignerDdl = useCallback(
    async (
      conn: ConnectionSummary,
      database: string,
      statements: string[],
      targetTable: string,
    ) => {
      if (statements.length === 0) return;
      const riskRank = { l0_read_only: 0, l1_write_change: 1, l2_destructive: 2 } as const;
      let highestReq: RiskAssessInput | null = null;
      let highestAssessment: Awaited<ReturnType<typeof oxiBridge.assessCommandRisk>> | null = null;

      for (const stmt of statements) {
        const req: RiskAssessInput = {
          domain: "sql",
          command: stmt,
          env: conn.env,
          targetName: conn.name,
        };
        const assessment = await oxiBridge.assessCommandRisk(req);
        if (
          !highestAssessment ||
          riskRank[assessment.level] > riskRank[highestAssessment.level] ||
          (assessment.requiresConfirmation && !highestAssessment.requiresConfirmation)
        ) {
          highestReq = req;
          highestAssessment = assessment;
        }
      }

      const runConfirmed = async (phrase?: string) => {
        await executeSqlStatementsDirect(conn, statements, database, true, phrase);
        await handleRefreshDatabaseTables(conn, database);
        const openedTab = (tabsByConn[conn.id] ?? []).find(
          (t): t is TableViewerTab =>
            t.kind === "table" && t.database === database && t.tableName === targetTable,
        );
        if (openedTab) {
          void loadTableStructure(conn, openedTab.id, database, targetTable);
        }
      };

      if (highestReq && highestAssessment?.requiresConfirmation) {
        setPendingRisk({
          req: { ...highestReq, command: statements.join("\n") },
          assessment: highestAssessment,
          run: runConfirmed,
        });
        return;
      }
      await runConfirmed();
    },
    [handleRefreshDatabaseTables, tabsByConn, loadTableStructure],
  );

  const handleCloseTab = useCallback(
    (id: string) => {
      if (!connection) return;
      const list = tabsByConn[connection.id] ?? defaultSqlTabs(connection.kind);
      if (list.length <= 1) return;
      const closedIdx = list.findIndex((t) => t.id === id);
      const next = list.filter((t) => t.id !== id);
      setTabsByConn((prev) => ({ ...prev, [connection.id]: next }));
      setPendingInsertsByTab((prev) => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setPendingEditsByTab((prev) => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setSelectedRowKeysByTab((prev) => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setActiveInlineCell((cur) => (cur && cur.tabId === id ? null : cur));
      if (activeTabId === id) {
        const fallbackIdx = closedIdx >= 0 ? Math.min(closedIdx, next.length - 1) : next.length - 1;
        setActiveTabByConn((prev) => ({
          ...prev,
          [connection.id]: next[fallbackIdx].id,
        }));
      }
    },
    [connection, tabsByConn, activeTabId],
  );

  const handleAiConvertSql = async () => {
    if (!connection) return;
    const natural = sqlText.trim();
    if (!natural) {
      setError("请先在编辑器中输入自然语言需求，再点击「AI 生成 SQL」");
      return;
    }
    setAiConverting(true);
    setError(null);
    try {
      const schemaHint = currentSchema
        ? currentSchema.databases
            .slice(0, 3)
            .map((d) => `${d.name}(${d.tables.map((t) => t.name).slice(0, 12).join(",")})`)
            .join("; ")
        : "";
      const reply = await oxiBridge.aiChat({
        messages: [
          {
            role: "user",
            content: `请将以下需求转换为适用于 ${connection.kind.toUpperCase()} 的标准 SQL 语句，仅给出可直接执行的 SQL 代码块：${natural}`,
          },
        ],
        connectionId: connection.id,
        extraContext: schemaHint || null,
      });
      const sqlAction = reply.actions.find((a) => a.domain === "sql");
      const codeMatch = reply.reply.match(/```(?:sql)?\s*([\s\S]*?)```/i);
      const generated = (sqlAction?.command ?? codeMatch?.[1] ?? reply.reply).trim();
      updateActiveSql(generated);
      onNotify("AI 已生成 SQL 并回填编辑器，请复核后执行");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiConverting(false);
    }
  };

  /** 当 SQL 执行报错时，一键携带错误详情与当前库表 Schema 请求 AI 诊断并回填修复后的 SQL。 */
  const handleAiDiagnoseSql = async () => {
    if (!connection || !lastFailedSql || lastFailedSql.connId !== connection.id) return;
    setAiDiagnosing(true);
    try {
      const schemaHint = currentSchema
        ? currentSchema.databases
            .slice(0, 3)
            .map((d) => `${d.name}(${d.tables.map((t) => t.name).slice(0, 12).join(",")})`)
            .join("; ")
        : "";
      const reply = await oxiBridge.aiChat({
        messages: [
          {
            role: "user",
            content: `以下 ${connection.kind.toUpperCase()} SQL 执行报错，请定位原因并给出修复后的可执行 SQL 代码块：\n\n报错信息：${lastFailedSql.error}\n\n原始 SQL：\n\`\`\`sql\n${lastFailedSql.sql}\n\`\`\``,
          },
        ],
        connectionId: connection.id,
        extraContext: schemaHint || null,
      });
      const sqlAction = reply.actions.find((a) => a.domain === "sql");
      const codeMatch = reply.reply.match(/```(?:sql)?\s*([\s\S]*?)```/i);
      const fixedSql = (sqlAction?.command ?? codeMatch?.[1] ?? "").trim();
      if (fixedSql) {
        updateActiveSql(fixedSql);
        setError(null);
        setLastFailedSql(null);
        onNotify("AI 已诊断并回填修复后的 SQL，请复核后执行");
      } else {
        onNotify(reply.reply.slice(0, 120) || "AI 未返回可直接执行的修复 SQL");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiDiagnosing(false);
    }
  };

  /** 对选中文本或光标所在单条查询运行 EXPLAIN 执行计划可视化。 */
  const handleExplainSql = async (overrideSql?: string) => {
    if (!connection) return;
    const editor = sqlEditorRef.current;
    let targetSql = "";
    if (overrideSql !== undefined) {
      targetSql = overrideSql.trim();
    } else {
      const selected = editor?.getSelectedText().trim() ?? "";
      if (selected) {
        targetSql = selected;
      } else {
        const cursorOffset = editor?.getCursorOffset() ?? sqlText.length;
        targetSql = extractStatementAtCursor(sqlText, cursorOffset).trim();
      }
    }

    if (!targetSql) {
      setError("请先在编辑器中输入或选中要分析执行计划的 SELECT / WITH 查询语句");
      return;
    }

    const connId = connection.id;
    setError(null);
    setResultViewModeByConn((prev) => ({ ...prev, [connId]: "explain" }));
    setExplainStateByConn((prev) => ({
      ...prev,
      [connId]: {
        loading: true,
        sourceSql: targetSql,
        result: null,
        error: null,
        aiLoading: false,
        aiReply: null,
        aiSuggestions: [],
        aiError: null,
        inspectedTables: [],
      },
    }));

    try {
      const res = await oxiBridge.dbExplainQuery({
        connectionId: connId,
        database: activeDatabase.trim() || null,
        sql: targetSql,
      });
      setExplainStateByConn((prev) => ({
        ...prev,
        [connId]: {
          loading: false,
          sourceSql: targetSql,
          result: res,
          error: null,
          aiLoading: false,
          aiReply: null,
          aiSuggestions: [],
          aiError: null,
          inspectedTables: [],
        },
      }));
      onNotify(
        res.hasFullTableScan
          ? `执行计划已生成（耗时 ${res.elapsedMs}ms），检测到全表扫描风险`
          : `执行计划已生成（耗时 ${res.elapsedMs}ms）`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExplainStateByConn((prev) => ({
        ...prev,
        [connId]: {
          loading: false,
          sourceSql: targetSql,
          result: null,
          error: msg,
          aiLoading: false,
          aiReply: null,
          aiSuggestions: [],
          aiError: null,
          inspectedTables: [],
        },
      }));
    }
  };

  /** 一键将 EXPLAIN 执行计划 + 涉及表的字段与索引元数据发给 AI 助手，生成建索引与改写建议。 */
  const handleAiOptimizeExplain = async () => {
    if (!connection) return;
    const connId = connection.id;
    const cur = explainStateByConn[connId];
    if (!cur?.result) return;

    setExplainStateByConn((prev) => ({
      ...prev,
      [connId]: {
        ...prev[connId],
        aiLoading: true,
        aiError: null,
      },
    }));

    try {
      const tableNames = cur.result.involvedTables.slice(0, 6);
      const dbTarget = activeDatabase.trim() || connection.database || null;
      const settled = await Promise.allSettled(
        tableNames.map((tbl) => oxiBridge.dbTableStructure(connId, dbTarget, tbl)),
      );
      const structures: DbTableStructure[] = [];
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value.columns.length > 0) {
          structures.push(item.value);
        }
      }

      const { prompt, extraContext } = buildExplainAiPrompt({
        engine: cur.result.engine || connection.kind,
        sourceSql: cur.sourceSql,
        explain: cur.result,
        structures,
      });

      const reply = await oxiBridge.aiChat({
        messages: [{ role: "user", content: prompt }],
        connectionId: connId,
        extraContext,
      });
      const suggestions = extractSqlSuggestionsFromAiReply(reply.reply, reply.actions);

      setExplainStateByConn((prev) => ({
        ...prev,
        [connId]: {
          ...prev[connId],
          aiLoading: false,
          aiReply: reply.reply,
          aiSuggestions: suggestions,
          aiError: null,
          inspectedTables: structures.map((s) => s.table),
        },
      }));
      onNotify(
        suggestions.length > 0
          ? `AI 优化建议已生成，提取到 ${suggestions.length} 条可操作 SQL`
          : "AI 优化建议已生成",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExplainStateByConn((prev) => ({
        ...prev,
        [connId]: {
          ...prev[connId],
          aiLoading: false,
          aiError: msg,
        },
      }));
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制${label}`);
    } catch {
      onNotify(`复制失败，请手动选中${label}`);
    }
  };

  const handleSortByColumn = (tab: TableViewerTab, colName: string) => {
    if (!connection) return;
    const colIdent = quoteColumnIdent(connection.kind, colName);
    const cur = tab.orderByClause.trim();
    const isAsc = cur.toLowerCase() === `${colIdent.toLowerCase()} asc` || cur.toLowerCase() === `${colName.toLowerCase()} asc`;
    const nextOrder = isAsc ? `${colIdent} DESC` : `${colIdent} ASC`;
    const nextTab: TableViewerTab = { ...tab, orderByClause: nextOrder, page: 1 };
    updateTableTab(connection, tab.id, () => nextTab);
    void runTableQuery(connection, nextTab);
  };

  const executeRedisDirect = async (
    cmdText: string,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    if (!connection) return;
    const conn = connection;
    const targetDb = activeRedisDb;
    setRunningRedisCmd(true);
    setError(null);
    try {
      const res = await oxiBridge.redisExecuteCommand({
        connectionId: conn.id,
        command: cmdText,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
        db: targetDb,
      });
      setRedisCmdResultByConn((prev) => ({ ...prev, [conn.id]: res }));
      onNotify(`Redis 命令执行完成（${res.elapsedMs} ms）`);
      if (confirmed) {
        await Promise.all([
          loadRedisKeyspaceForConn(conn),
          handleScanRedisForConn(conn, targetDb, { silentNotify: true }),
        ]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRedisCmd(false);
    }
  };

  const handleRunRedisCmd = async (overrideCmd?: string) => {
    if (!connection) return;
    const cmdText = (overrideCmd ?? redisCmd).trim();
    if (!cmdText) {
      setError("请输入 Redis 命令");
      return;
    }
    if (overrideCmd) {
      setRedisCmd(overrideCmd);
    }
    const req: RiskAssessInput = {
      domain: "redis",
      command: cmdText,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      setPendingRisk({
        req,
        assessment,
        run: (phrase) => executeRedisDirect(cmdText, true, phrase),
      });
      return;
    }
    await executeRedisDirect(cmdText, false);
  };

  // 同步当前活跃连接的 SQL 查询历史列表
  useEffect(() => {
    if (!connection || connection.kind === "redis") {
      setSqlHistoryList([]);
      return;
    }
    setSqlHistoryList(loadSqlHistory(connection.id));
  }, [connection]);

  const handleSelectRedisKey = async (key: string) => {
    if (!connection) return;
    const connId = connection.id;
    setError(null);
    try {
      const detail = await oxiBridge.redisKeyDetail(connId, key, activeRedisDb);
      setSelectedRedisKeyByConn((prev) => ({ ...prev, [connId]: detail }));
      // 依据后端识别出的值格式自动切换到最易读的默认视图
      if (detail.decodedValue !== undefined && detail.decodedValue !== null) {
        setRedisViewMode("decoded");
      } else if (detail.valueFormat === "binary" && detail.hexDump) {
        setRedisViewMode("hex");
      } else {
        setRedisViewMode("text");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /** 提交 Redis 图形化新增或编辑键（经 Rust 风控确认后写入并刷新列表与详情）。 */
  const handleSubmitRedisKeyEditor = useCallback(
    async (payload: RedisKeyEditorSubmitPayload) => {
      if (!redisEditor) return;
      const snapshot = redisEditor;
      setRedisEditorError(null);

      const cmdSummary =
        payload.keyType === "hash"
          ? `HSET ${payload.key} ...`
          : payload.keyType === "list"
            ? `RPUSH ${payload.key} ...`
            : payload.keyType === "set"
              ? `SADD ${payload.key} ...`
              : payload.keyType === "zset"
                ? `ZADD ${payload.key} ...`
                : `SET ${payload.key} ...`;

      const executeSave = async (confirmed: boolean, confirmPhrase?: string) => {
        setRedisEditorSubmitting(true);
        setRedisEditorError(null);
        try {
          const detail = await oxiBridge.redisSaveKey({
            connectionId: snapshot.conn.id,
            db: snapshot.dbIndex,
            key: payload.key,
            keyType: payload.keyType,
            value: payload.value,
            ttlSecs: payload.ttlSecs,
            preserveTtl: payload.preserveTtl,
            confirmed,
            confirmPhrase,
          });
          setRedisEditor(null);
          setSelectedRedisKeyByConn((prev) => ({ ...prev, [snapshot.conn.id]: detail }));
          if (detail.decodedValue !== undefined && detail.decodedValue !== null) {
            setRedisViewMode("decoded");
          } else {
            setRedisViewMode("text");
          }
          onNotify(
            snapshot.mode === "create"
              ? `已新增 Redis 键 ${payload.key}`
              : `已更新 Redis 键 ${payload.key}`,
          );
          await handleScanRedisForConn(snapshot.conn, snapshot.dbIndex, {
            refreshKeyspace: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setRedisEditorError(msg);
          onNotify(`保存 Redis 键失败：${msg}`);
        } finally {
          setRedisEditorSubmitting(false);
        }
      };

      const req: RiskAssessInput = {
        domain: "redis",
        command: cmdSummary,
        env: snapshot.conn.env,
        targetName: snapshot.conn.name,
      };
      try {
        const assessment = await oxiBridge.assessCommandRisk(req);
        if (assessment.requiresConfirmation) {
          setPendingRisk({
            req,
            assessment,
            run: (phrase) => executeSave(true, phrase),
          });
          return;
        }
        await executeSave(false);
      } catch (err) {
        setRedisEditorError(err instanceof Error ? err.message : String(err));
      }
    },
    [redisEditor, onNotify],
  );

  /** 图形化删除指定 Redis 键（强制经 Rust 服务端风控复核并刷新键列表）。 */
  const handleDeleteRedisKey = useCallback(
    async (conn: ConnectionSummary, dbIndex: number, key: string) => {
      const executeDelete = async (confirmed: boolean, confirmPhrase?: string) => {
        try {
          await oxiBridge.redisDeleteKey({
            connectionId: conn.id,
            db: dbIndex,
            key,
            confirmed,
            confirmPhrase,
          });
          setSelectedRedisKeyByConn((prev) => {
            if (prev[conn.id]?.key !== key) return prev;
            return { ...prev, [conn.id]: null };
          });
          onNotify(`已删除 Redis 键 ${key}`);
          await handleScanRedisForConn(conn, dbIndex, { refreshKeyspace: true });
        } catch (err) {
          onNotify(`删除 Redis 键失败：${err instanceof Error ? err.message : String(err)}`);
        }
      };

      const req: RiskAssessInput = {
        domain: "redis",
        command: `DEL ${key}`,
        env: conn.env,
        targetName: conn.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        setPendingRisk({
          req,
          assessment,
          run: (phrase) => executeDelete(true, phrase),
        });
        return;
      }
      await executeDelete(false);
    },
    [onNotify],
  );

  /** 聚合当前连接的库/表对象树、已打开表结构与全库列目录，供 CodeMirror 6 提供表名与字段补全。 */
  const cmSchema = useMemo<SQLNamespace>(() => {
    const bulkColumnsForConn: Record<string, Record<string, DbColumnMeta[]>> = {};
    if (connection) {
      const prefix = `${connection.id}::`;
      for (const [dbKey, columnsByTable] of Object.entries(bulkColumnsByDb)) {
        if (dbKey.startsWith(prefix)) {
          bulkColumnsForConn[dbKey.slice(prefix.length)] = columnsByTable;
        }
      }
    }
    return buildCmSchema(currentSchema, currentTabs, activeDatabase, bulkColumnsForConn);
  }, [connection, currentSchema, currentTabs, activeDatabase, bulkColumnsByDb]);

  const firstDbConn = dbConnections[0] ?? null;

  const activeTableTriggers =
    connection && activeTab?.kind === "table"
      ? (schemasByConn[connection.id]?.databases.find((d) => d.name === activeTab.database)
          ?.objects ?? []
        ).filter(
          (obj) =>
            obj.objectType === "TRIGGER" &&
            (obj.parentTable === activeTab.tableName ||
              obj.parentTable === `${activeTab.database}.${activeTab.tableName}` ||
              (obj.definition?.includes(activeTab.tableName) ?? false)),
        )
      : [];

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 拖入本地数据文件时的沉浸式高亮浮层 */}
      {(isDraggingLocalFile || openingLocalFile) && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-canvas/75 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-panel/95 px-8 py-6 text-center shadow-2xl">
            <FileSpreadsheet className="h-9 w-9 text-accent" />
            <div className="text-sm font-semibold text-slate-100">
              {openingLocalFile
                ? "正在装载本地数据文件至临时查询引擎..."
                : "松手即查本地数据文件"}
            </div>
            <div className="text-xs text-slate-400">
              支持 .csv / .tsv / .json / .ndjson / .parquet / .sqlite（只读临时分析，不改动原文件）
            </div>
          </div>
        </div>
      )}

      {/* 左侧中性冷瓷融合连接与对象树侧栏 */}
      <OpenObjectDefinitionContext.Provider value={onOpenObjectDefinition}>
        <ConnectionSidebar
          onSelectConnection={(id) => {
            setActiveLocalFileId(null);
            onSelectConnection(id);
          }}
          onOpenNewConnection={onOpenNewConnection}
          onEditConnection={onEditConnection}
          onDeleteConnection={onDeleteConnection}
          connQuery={connQuery}
          setConnQuery={setConnQuery}
          testInfoMap={testInfoMap}
          openConns={openConns}
          connectingConns={connectingConns}
          schemasByConn={schemasByConn}
          loadedDbs={loadedDbs}
          loadingDbs={loadingDbs}
          expandedDbs={expandedDbs}
          expandedGroups={expandedGroups}
          activeDbByConn={activeDbByConn}
          setActiveDbByConn={setActiveDbByConn}
          sidebarWidth={sidebarWidth}
          sidebarAsideRef={sidebarAsideRef}
          dbPrefs={dbPrefs}
          redisKeysByConn={redisKeysByConn}
          redisDbByConn={redisDbByConn}
          redisKeyspaceByConn={redisKeyspaceByConn}
          dbConnections={dbConnections}
          connection={connection}
          connectedCount={connectedCount}
          activeTab={activeTab}
          testing={testing}
          loadSchemaForConn={loadSchemaForConn}
          handleSwitchRedisDb={handleSwitchRedisDb}
          toggleConnection={toggleConnection}
          toggleDatabase={toggleDatabase}
          toggleGroup={toggleGroup}
          openTableViewer={openTableViewer}
          setSchemaContextMenu={setSchemaContextMenu}
          onPickLocalFile={handlePickLocalDataFile}
          localFilesCount={localFileTabs.length}
          onActivateLocalFiles={() => {
            if (localFileTabs.length > 0) {
              setActiveLocalFileId(localFileTabs[0].session.sessionId);
            }
          }}
        />
      </OpenObjectDefinitionContext.Provider>

      {/* 可拖拽侧栏分割条 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整连接栏宽度"
        title="拖动调整宽度"
        onMouseDown={(e) => {
          dragCleanupRef.current?.();
          dragCleanupRef.current = startPanelResizeDrag({
            event: e,
            axis: "x",
            startSize: sidebarWidth,
            min: 210,
            max: 420,
            targetEl: sidebarAsideRef.current,
            onCommit: setSidebarWidth,
          });
        }}
        className="relative w-px shrink-0 cursor-col-resize bg-slate-800 before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-y-0 after:-left-px after:z-10 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
      />

      {/* 右侧主工作区 */}
      {activeLocalFileId && localFileTabs.length > 0 ? (
        <LocalDataFilePanel
          tabs={localFileTabs}
          activeSessionId={activeLocalFileId}
          dbPrefs={dbPrefs}
          onSelectTab={setActiveLocalFileId}
          onCloseTab={handleCloseLocalDataTab}
          onUpdateTab={(sid, updater) =>
            setLocalFileTabs((prev) =>
              prev.map((t) => (t.session.sessionId === sid ? updater(t) : t)),
            )
          }
          onPickLocalFile={handlePickLocalDataFile}
          onReturnToConnections={connection ? () => setActiveLocalFileId(null) : undefined}
          onNotify={onNotify}
        />
      ) : !connection ? (
        <EmptyWorkbenchState
          onOpenNewConnection={onOpenNewConnection}
          firstDbConn={firstDbConn}
          openConnection={openConnection}
          onPickLocalFile={handlePickLocalDataFile}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {error && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {activeTab?.kind === "query" &&
                  lastFailedSql &&
                  lastFailedSql.connId === connection.id && (
                    <button
                      type="button"
                      disabled={aiDiagnosing}
                      onClick={() => void handleAiDiagnoseSql()}
                      className="inline-flex items-center gap-1 rounded-md border border-accent/45 bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>{aiDiagnosing ? "诊断中..." : "AI 诊断修复"}</span>
                    </button>
                  )}
                <button
                  type="button"
                  title="关闭错误提示"
                  onClick={() => setError(null)}
                  className="rounded p-0.5 text-red-400/80 hover:bg-red-500/20 hover:text-red-300"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {connection.kind === "redis" ? (
            /* ========================== Redis 工作台 ========================== */
            <RedisPanel
              openConns={openConns}
              redisPattern={redisPattern}
              setRedisPattern={setRedisPattern}
              scanningRedis={scanningRedis}
              redisViewMode={redisViewMode}
              setRedisViewMode={setRedisViewMode}
              redisCmd={redisCmd}
              setRedisCmd={setRedisCmd}
              runningRedisCmd={runningRedisCmd}
              redisDisplayMode={redisDisplayMode}
              setRedisDisplayMode={setRedisDisplayMode}
              expandedRedisFolders={expandedRedisFolders}
              setExpandedRedisFolders={setExpandedRedisFolders}
              setRedisEditor={setRedisEditor}
              setRedisEditorError={setRedisEditorError}
              imeGateRef={imeGateRef}
              connection={connection}
              testInfo={testInfo}
              testing={testing}
              activeRedisDb={activeRedisDb}
              redisKeys={redisKeys}
              redisScanned={redisScanned}
              redisKeyspace={redisKeyspace}
              selectedRedisKey={selectedRedisKey}
              redisCmdResult={redisCmdResult}
              handleScanRedisForConn={handleScanRedisForConn}
              handleSwitchRedisDb={handleSwitchRedisDb}
              openConnection={openConnection}
              handleCopyText={handleCopyText}
              handleRunRedisCmd={handleRunRedisCmd}
              handleSelectRedisKey={handleSelectRedisKey}
              handleDeleteRedisKey={handleDeleteRedisKey}
            />
          ) : connection.kind === "mongodb" ? (
            /* ========================== MongoDB 文档工作台 ========================== */
            <MongoPanel
              connection={connection}
              schema={currentSchema}
              testInfo={testInfo}
              testing={testing}
              selectedTarget={mongoTargetByConn[connection.id] ?? null}
              onSelectTarget={(target) =>
                setMongoTargetByConn((prev) => ({ ...prev, [connection.id]: target }))
              }
              onReconnect={openConnection}
              onCopyText={handleCopyText}
              onNotify={onNotify}
              onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
            />
          ) : (
            /* ===================== SQL 查询与表查看器多标签工作台 ===================== */
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* 第 1 层：多标签页栏（查询 / 表查看器） + 连接上下文与只读工具入口 */}
              <div className="flex shrink-0 items-stretch border-b border-slate-800 bg-elevated/40 [&>div]:flex-1 [&>div]:border-b-0">
                <SqlTabBar
                  setActiveDbByConn={setActiveDbByConn}
                  setActiveTabByConn={setActiveTabByConn}
                  connection={connection}
                  currentSchema={currentSchema}
                  currentTabs={currentTabs}
                  activeTab={activeTab}
                  activeDatabase={activeDatabase}
                  testInfo={testInfo}
                  testing={testing}
                  openConnection={openConnection}
                  handleNewQueryTab={handleNewQueryTab}
                  handleCloseTab={handleCloseTab}
                  onOpenSessionMonitor={() => setSessionMonitorOpen(true)}
                  onOpenErDiagram={() =>
                    setErDiagramTarget({ conn: connection, database: activeDatabase })
                  }
                  onOpenSchemaDiff={() =>
                    setSchemaDiffTarget({ conn: connection, database: activeDatabase })
                  }
                />
                <button
                  type="button"
                  title="按当前库表结构一键生成数据字典文档（Markdown / HTML / DBML，只读）"
                  onClick={() =>
                    setDatabaseDocsTarget({ conn: connection, database: activeDatabase })
                  }
                  className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
                >
                  <FileText className="h-3 w-3 text-accent" />
                  <span>数据库文档</span>
                </button>
                <button
                  type="button"
                  title="查看字段血缘与表依赖影响（只读）"
                  onClick={() =>
                    setFieldLineageTarget({
                      conn: connection,
                      database: activeDatabase,
                      focusTable: activeTab?.kind === "table" ? activeTab.tableName : undefined,
                    })
                  }
                  className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
                >
                  <GitBranch className="h-3 w-3 text-accent" />
                  <span>字段血缘</span>
                </button>
              </div>

              {activeTab?.kind === "table" ? (
                <TableViewer
                  conn={connection}
                  tab={activeTab}
                  jumpPageInput={jumpPageInput}
                  setJumpPageInput={setJumpPageInput}
                  dbPrefs={dbPrefs}
                  pendingInsertsByTab={pendingInsertsByTab}
                  pendingEditsByTab={pendingEditsByTab}
                  activeInlineCell={activeInlineCell}
                  setActiveInlineCell={setActiveInlineCell}
                  showPendingSqlPreview={showPendingSqlPreview}
                  setShowPendingSqlPreview={setShowPendingSqlPreview}
                  committingTabId={committingTabId}
                  imeGateRef={imeGateRef}
                  colFiltersByTab={colFiltersByTab}
                  setColFiltersByTab={setColFiltersByTab}
                  activeColFilter={activeColFilter}
                  setActiveColFilter={setActiveColFilter}
                  selectedRowKeysByTab={selectedRowKeysByTab}
                  setTableContextMenu={setTableContextMenu}
                  setSqlIoModal={setSqlIoModal}
                  updateTableTab={updateTableTab}
                  runTableQuery={runTableQuery}
                  loadTableStructure={loadTableStructure}
                  handleOpenInsertRow={handleOpenInsertRow}
                  handleDeleteRowSelection={handleDeleteRowSelection}
                  handleSelectTableRow={handleSelectTableRow}
                  mergeActiveInlineIntoPending={mergeActiveInlineIntoPending}
                  mergeActiveInlineIntoInserts={mergeActiveInlineIntoInserts}
                  commitActiveInlineCell={commitActiveInlineCell}
                  handleStartInlineEdit={handleStartInlineEdit}
                  handleStartInsertCellEdit={handleStartInsertCellEdit}
                  handleDiscardPendingEdits={handleDiscardPendingEdits}
                  handleCommitPendingEdits={handleCommitPendingEdits}
                  handleNewQueryTab={handleNewQueryTab}
                  handleCopyText={handleCopyText}
                  handleSortByColumn={handleSortByColumn}
                  inspectedCell={inspectedCell}
                  setInspectedCell={setInspectedCell}
                  handleStageInspectorEdit={handleStageInspectorEdit}
                  onEditTableStructure={(c, db, tbl) => void handleOpenAlterTable(c, db, tbl)}
                  onOpenDataImport={(c, db, tbl, st) =>
                    setDataImportModal({ conn: c, database: db, tableName: tbl, structure: st })
                  }
                  tableTriggers={activeTableTriggers}
                />
              ) : (
                <>
                  <SqlEditorPanel
                    onNotify={onNotify}
                    runningSql={runningSql}
                    explainingSql={Boolean(currentExplainState?.loading)}
                    aiConverting={aiConverting}
                    sqlEditorRef={sqlEditorRef}
                    editorHeight={editorHeight}
                    editorBoxRef={editorBoxRef}
                    dbPrefs={dbPrefs}
                    cmSchema={cmSchema}
                    setSqlHistoryOpen={setSqlHistoryOpen}
                    setSqlHistoryQuery={setSqlHistoryQuery}
                    sqlHistoryList={sqlHistoryList}
                    snippetsCount={sqlSnippets.length}
                    onOpenSnippets={() => setSqlSnippetsOpen(true)}
                    setSqlIoModal={setSqlIoModal}
                    activeQueryIdRef={activeQueryIdRef}
                    connection={connection}
                    activeDatabase={activeDatabase}
                    sqlText={sqlText}
                    updateActiveSql={updateActiveSql}
                    handleRunSql={handleRunSql}
                    handleExplainSql={handleExplainSql}
                    handleAiConvertSql={handleAiConvertSql}
                  />

                  {/* 编辑器与结果区上下拖拽分割条 */}
                  <div
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label="调整编辑器高度"
                    title="拖动调整编辑器高度"
                    onMouseDown={(e) => {
                      dragCleanupRef.current?.();
                      dragCleanupRef.current = startPanelResizeDrag({
                        event: e,
                        axis: "y",
                        startSize: editorHeight,
                        min: 110,
                        max: 480,
                        targetEl: editorBoxRef.current,
                        onCommit: setEditorHeight,
                      });
                    }}
                    className="relative h-px shrink-0 cursor-row-resize bg-slate-800 before:absolute before:inset-x-0 before:-top-1.5 before:-bottom-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-x-0 after:-top-px after:z-10 after:h-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
                  />

                  <SqlResultPanel
                    dbPrefs={dbPrefs}
                    results={queryResults}
                    activeResultIndex={activeResultIdx}
                    onSelectResultIndex={(idx) =>
                      setActiveResultIdxByConn((prev) => ({ ...prev, [connection.id]: idx }))
                    }
                    activeView={activeResultViewMode}
                    onChangeView={(view) =>
                      setResultViewModeByConn((prev) => ({ ...prev, [connection.id]: view }))
                    }
                    explainState={currentExplainState}
                    onRequestAiOptimizeExplain={handleAiOptimizeExplain}
                    onCopyText={handleCopyText}
                    onApplyExplainSql={(suggestedSql) => {
                      updateActiveSql(suggestedSql);
                      onNotify("已将优化 SQL 填入编辑器，请复核后执行");
                    }}
                    onOpenExplainSqlInNewTab={(suggestedSql) => {
                      handleNewQueryTab(suggestedSql);
                      onNotify("已在新查询标签打开优化 SQL");
                    }}
                    onCloseExplain={() => {
                      setResultViewModeByConn((prev) => ({
                        ...prev,
                        [connection.id]: "results",
                      }));
                      setExplainStateByConn((prev) => {
                        const next = { ...prev };
                        delete next[connection.id];
                        return next;
                      });
                    }}
                  />
                </>
              )}
            </div>
          )}
        </div>
      )}

      {schemaContextMenu && (
        <SchemaContextMenu
          menu={schemaContextMenu}
          setMenu={setSchemaContextMenu}
          onOpenTableViewer={openTableViewer}
          onRefreshDatabase={handleRefreshDatabaseTables}
          onNewQueryInDatabase={handleNewQueryInDatabase}
          onOpenSqlIo={(mode, conn, database, initialTables) =>
            setSqlIoModal({ mode, conn, database, initialTables })
          }
          onRunDangerSql={handleRunSchemaDangerSql}
          onCopyText={handleCopyText}
          onRenameObject={handleRenameSchemaObject}
          onCreateTable={handleOpenCreateTable}
          onDesignTable={handleOpenAlterTable}
          onOpenDataImport={(c, db, tbl) =>
            setDataImportModal({ conn: c, database: db, tableName: tbl })
          }
          onOpenErDiagram={(c, db) => setErDiagramTarget({ conn: c, database: db })}
          onOpenSchemaDiff={(c, db) => setSchemaDiffTarget({ conn: c, database: db })}
        />
      )}

      {erDiagramTarget && (
        <ErDiagramModal
          connection={erDiagramTarget.conn}
          database={erDiagramTarget.database}
          onClose={() => setErDiagramTarget(null)}
          onNotify={onNotify}
          onLocateTable={(c, db, tbl) => openTableViewer(c, db, tbl, "TABLE", "data")}
        />
      )}

      {schemaDiffTarget && (
        <SchemaDiffModal
          connections={connections}
          initialSourceConn={schemaDiffTarget.conn}
          initialSourceDb={schemaDiffTarget.database}
          onClose={() => setSchemaDiffTarget(null)}
          onNotify={onNotify}
          onCopyText={handleCopyText}
          onOpenSqlInNewTab={(targetConn, targetDb, sql) =>
            handleNewQueryInDatabase(targetConn, targetDb, sql)
          }
          onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
        />
      )}

      {databaseDocsTarget && (
        <DatabaseDocsModal
          connection={databaseDocsTarget.conn}
          database={databaseDocsTarget.database}
          onClose={() => setDatabaseDocsTarget(null)}
          onNotify={onNotify}
        />
      )}

      {fieldLineageTarget && (
        <FieldLineageLoader
          connection={fieldLineageTarget.conn}
          database={fieldLineageTarget.database}
          focusTable={fieldLineageTarget.focusTable}
          onClose={() => setFieldLineageTarget(null)}
          onJumpToTable={(tableName) => {
            setFieldLineageTarget(null);
            openTableViewer(fieldLineageTarget.conn, fieldLineageTarget.database, tableName);
          }}
        />
      )}

      {sessionMonitorOpen && connection && connection.kind !== "redis" && (
        <SessionMonitorDrawer
          connection={connection}
          activeDatabase={activeDatabase}
          onClose={() => setSessionMonitorOpen(false)}
          onNotify={onNotify}
          onCopyText={handleCopyText}
          onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
          onExplainSessionQuery={(sessionSql) => {
            handleNewQueryTab(sessionSql);
            void handleExplainSql(sessionSql);
          }}
        />
      )}

      {dataImportModal && (
        <DataImportModal
          connection={dataImportModal.conn}
          database={dataImportModal.database}
          tableName={dataImportModal.tableName}
          initialStructure={dataImportModal.structure}
          onClose={() => setDataImportModal(null)}
          onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
          onSuccess={(msg) => {
            onNotify(msg);
            const targetConn = dataImportModal.conn;
            const targetDb = dataImportModal.database;
            const targetTbl = dataImportModal.tableName;
            void handleRefreshDatabaseTables(targetConn, targetDb);
            const openedTab = (tabsByConn[targetConn.id] ?? []).find(
              (t): t is TableViewerTab =>
                t.kind === "table" && t.database === targetDb && t.tableName === targetTbl,
            );
            if (openedTab) {
              void runTableQuery(targetConn, openedTab);
            }
          }}
        />
      )}

      {objectDefinitionTarget && (
        <DbObjectDefinitionModal
          conn={objectDefinitionTarget.conn}
          database={objectDefinitionTarget.database}
          object={objectDefinitionTarget.object}
          onCopyText={handleCopyText}
          onClose={() => setObjectDefinitionTarget(null)}
        />
      )}

      {tableDesigner && (
        <TableDesignerModal
          mode={tableDesigner.mode}
          conn={tableDesigner.conn}
          database={tableDesigner.database}
          initialStructure={tableDesigner.structure}
          onExecuteDdl={handleExecuteDesignerDdl}
          onCopyText={handleCopyText}
          onClose={() => setTableDesigner(null)}
        />
      )}

      {tableContextMenu && (
        <TableContextMenu
          selectedRowKeysByTab={selectedRowKeysByTab}
          tableContextMenu={tableContextMenu}
          setTableContextMenu={setTableContextMenu}
          handleOpenEditRow={handleOpenEditRow}
          handleDeleteRowSelection={handleDeleteRowSelection}
          handleStartInlineEdit={handleStartInlineEdit}
          handleRemovePendingInsertRow={handleRemovePendingInsertRow}
          handleDiscardPendingEdits={handleDiscardPendingEdits}
          handleCopyText={handleCopyText}
          handleOpenCellInspector={handleOpenCellInspector}
        />
      )}

      {sqlHistoryOpen && connection && (
        <SqlHistoryModal
          setSqlHistoryOpen={setSqlHistoryOpen}
          sqlHistoryQuery={sqlHistoryQuery}
          setSqlHistoryQuery={setSqlHistoryQuery}
          sqlHistoryList={sqlHistoryList}
          setSqlHistoryList={setSqlHistoryList}
          connection={connection}
          activeTab={activeTab}
          updateActiveSql={updateActiveSql}
          handleNewQueryTab={handleNewQueryTab}
        />
      )}

      {sqlSnippetsOpen && connection && (
        <SqlSnippetsModal
          snippets={sqlSnippets}
          setSnippets={setSqlSnippets}
          currentSql={sqlText}
          onInsertSql={(snippetSql) => {
            if (activeTab?.kind === "query" && sqlEditorRef.current) {
              sqlEditorRef.current.insertAtCursor(snippetSql);
            } else {
              handleNewQueryTab(snippetSql);
            }
          }}
          onOpenInNewTab={(snippetSql) => handleNewQueryTab(snippetSql)}
          onCopyText={handleCopyText}
          onClose={() => setSqlSnippetsOpen(false)}
          onNotify={onNotify}
        />
      )}

      <WorkbenchModals
        onNotify={onNotify}
        schemasByConn={schemasByConn}
        redisEditor={redisEditor}
        setRedisEditor={setRedisEditor}
        redisEditorSubmitting={redisEditorSubmitting}
        redisEditorError={redisEditorError}
        setRedisEditorError={setRedisEditorError}
        pendingRisk={pendingRisk}
        setPendingRisk={setPendingRisk}
        rowEditor={rowEditor}
        setRowEditor={setRowEditor}
        rowEditorSubmitting={rowEditorSubmitting}
        rowEditorError={rowEditorError}
        setRowEditorError={setRowEditorError}
        sqlIoModal={sqlIoModal}
        setSqlIoModal={setSqlIoModal}
        loadSchemaForConn={loadSchemaForConn}
        handleSubmitRowEditor={handleSubmitRowEditor}
        handleCopyText={handleCopyText}
        handleSubmitRedisKeyEditor={handleSubmitRedisKeyEditor}
      />
    </div>
  );
}
