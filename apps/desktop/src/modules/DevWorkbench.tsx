import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  Eye,
  Filter,
  Folder,
  FolderOpen,
  FolderTree,
  Hash,
  History,
  Key,
  List,
  Pencil,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Table2,
  TerminalSquare,
  Trash2,
  Unplug,
  Upload,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import {
  RedisKeyEditorModal,
  type RedisKeyEditorSubmitPayload,
} from "../components/RedisKeyEditorModal";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import { SqlIoModal } from "../components/SqlIoModal";
import { TableRowEditorModal } from "../components/TableRowEditorModal";
import { oxiBridge } from "../lib/bridge";
import { createImeGate } from "../lib/ime";
import { startPanelResizeDrag } from "../lib/resizeDrag";
import {
  appendSqlHistory,
  clearSqlHistory,
  deleteSqlHistoryItem,
  loadSqlHistory,
  type SqlHistoryEntry,
} from "../lib/sqlHistory";
import {
  buildRedisKeyTree,
  type RedisTreeNode,
} from "./redisTree";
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
  quoteTableIdent,
  rowCellToInlineDraft,
  type CellEditorDraft,
  type PendingInsertFieldDraft,
  type PendingInsertRowSpec,
  type PendingRowEditsMap,
} from "./devSqlMutation";
import {
  DB_PREFS_CHANGE_EVENT,
  loadDbPreferences,
  type DbPreferences,
  type SqlKeywordCase,
} from "../lib/theme";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbColumnMeta,
  DbQueryResult,
  DbSchemaTree,
  DbTableStructure,
  DbTestResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyEntry,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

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

interface SqlQueryTab {
  id: string;
  kind: "query";
  title: string;
  sql: string;
}

interface TableViewerTab {
  id: string;
  kind: "table";
  title: string;
  database: string;
  tableName: string;
  isView?: boolean;
  whereClause: string;
  orderByClause: string;
  page: number;
  pageSize: number;
  viewMode: "data" | "structure" | "ddl";
  result: DbQueryResult | null;
  structure: DbTableStructure | null;
  loading: boolean;
  loadingStructure: boolean;
  lastSql: string;
}

type DevTab = SqlQueryTab | TableViewerTab;

const DB_KINDS: ConnectionKind[] = [
  "mysql",
  "mariadb",
  "sqlite",
  "redis",
  "postgres",
  "mongodb",
  "sqlserver",
  "oracle",
];

const DB_KIND_STYLE: Record<string, { badge: string; bg: string }> = {
  mysql: { badge: "MySQL", bg: "#00618A" },
  mariadb: { badge: "MariaDB", bg: "#003545" },
  postgres: { badge: "PG", bg: "#336791" },
  sqlite: { badge: "SQLite", bg: "#0284C7" },
  redis: { badge: "Redis", bg: "#DC382D" },
  mongodb: { badge: "MongoDB", bg: "#13AA52" },
  sqlserver: { badge: "SQL Server", bg: "#CC2927" },
  oracle: { badge: "Oracle", bg: "#F80000" },
};

const REDIS_TYPE_BADGE: Record<string, string> = {
  string: "bg-accent-soft text-accent",
  hash: "bg-blue-500/15 text-blue-400",
  list: "bg-amber-500/15 text-amber-400",
  set: "bg-purple-500/15 text-purple-400",
  zset: "bg-pink-500/15 text-pink-400",
};

function formatCellValue(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function escapeCsvField(raw: string): string {
  if (raw.includes(",") || raw.includes('"') || raw.includes("\n") || raw.includes("\r")) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function exportResultCsv(res: DbQueryResult, prefix: string): void {
  if (res.columns.length === 0) return;
  const header = res.columns.map(escapeCsvField).join(",");
  const lines = res.rows.map((row) =>
    row
      .map((cell) => escapeCsvField(cell === null || cell === undefined ? "" : formatCellValue(cell)))
      .join(","),
  );
  triggerDownload(
    `${prefix}_${Date.now()}.csv`,
    [header, ...lines].join("\n"),
    "text/csv;charset=utf-8",
  );
}

function exportResultJson(res: DbQueryResult, prefix: string): void {
  if (res.columns.length === 0) return;
  const objects = res.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    res.columns.forEach((col, i) => {
      obj[col] = row[i];
    });
    return obj;
  });
  triggerDownload(
    `${prefix}_${Date.now()}.json`,
    JSON.stringify(objects, null, 2),
    "application/json;charset=utf-8",
  );
}

function defaultSqlForKind(kind: ConnectionKind): string {
  if (kind === "sqlite") {
    return "SELECT name, type FROM sqlite_master WHERE type IN ('table','view');";
  }
  if (kind === "mysql" || kind === "mariadb") {
    return "SELECT VERSION() AS version, DATABASE() AS current_db;";
  }
  if (kind === "postgres") {
    return "SELECT version() AS version, current_database() AS current_db;";
  }
  return "SELECT 1 AS ping;";
}

function defaultSqlTabs(kind: ConnectionKind): DevTab[] {
  return [{ id: "q-1", kind: "query", title: "查询 1", sql: defaultSqlForKind(kind) }];
}

/** 提取现有查询标签的最大递增序号，避免关闭前序标签后出现重复编号。 */
function nextQueryTabNumber(tabs: DevTab[]): number {
  let maxNum = 0;
  for (const t of tabs) {
    if (t.kind !== "query") continue;
    const m = t.title.match(/^查询\s*(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return maxNum + 1;
}

function isSystemDb(kind: ConnectionKind, dbName: string): boolean {
  const lower = dbName.toLowerCase();
  if (kind === "mysql" || kind === "mariadb") {
    return ["information_schema", "performance_schema", "mysql", "sys"].includes(lower);
  }
  if (kind === "postgres") {
    return ["template0", "template1"].includes(lower);
  }
  return false;
}

/** 构造表查看器分页查询 SQL；无附加条件且首屏时保持简洁 SELECT ... LIMIT 形式。 */
function buildTableSelectSql(
  kind: ConnectionKind,
  database: string,
  tableName: string,
  whereClause: string,
  orderByClause: string,
  page: number,
  pageSize: number,
): string {
  const ident = quoteTableIdent(kind, database, tableName);
  const cleanWhere = whereClause.trim();
  const cleanOrder = orderByClause.trim();
  const safePage = Math.max(1, page);
  const safeSize = Math.min(500, Math.max(1, pageSize));
  const offset = (safePage - 1) * safeSize;

  let sql = `SELECT * FROM ${ident}`;
  if (cleanWhere) {
    sql += ` WHERE ${cleanWhere}`;
  }
  if (cleanOrder) {
    sql += ` ORDER BY ${cleanOrder}`;
  }
  sql += ` LIMIT ${safeSize}`;
  if (offset > 0) {
    sql += ` OFFSET ${offset}`;
  }
  return `${sql};`;
}

const SQL_KEYWORDS = [
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "ON",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "DISTINCT",
  "COUNT",
  "SUM",
  "AVG",
  "MAX",
  "MIN",
  "AND",
  "OR",
  "NOT",
  "NULL",
  "IS",
  "IN",
  "LIKE",
  "BETWEEN",
  "SHOW",
  "DESC",
  "EXPLAIN",
  "CREATE",
  "ALTER",
  "DROP",
];

const REDIS_DB_INDICES = Array.from({ length: 16 }, (_, idx) => idx);

/**
 * 将各数据库引擎原始版本字符串提炼为紧凑徽标文案（如 PostgreSQL 18.6 完整编译横幅 → v18.6），
 * 防止超长版本横幅挤压左侧 SQL 多标签栏，完整信息保留在 title 悬浮提示中。
 */
export function formatCompactServerVersion(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const pgMatch = trimmed.match(/^PostgreSQL\s+(\d+(?:\.\d+)*)/i);
  if (pgMatch) return `v${pgMatch[1]}`;
  const leadingVer = trimmed.match(/^v?(\d+(?:\.\d+)*)/i);
  if (leadingVer) return `v${leadingVer[1]}`;
  return trimmed.length > 20 ? `${trimmed.slice(0, 20)}…` : trimmed;
}

/** 解析 Redis `INFO keyspace` 输出中的各逻辑库键数量（如 `db0:keys=12,expires=1`）。 */
export function parseRedisKeyspace(output: unknown): Record<number, number> {
  if (typeof output !== "string" || !output.trim()) return {};
  const counts: Record<number, number> = {};
  for (const line of output.split(/\r?\n/)) {
    const m = line.trim().match(/^db(\d+):keys=(\d+)/i);
    if (m) {
      counts[Number(m[1])] = Number(m[2]);
    }
  }
  return counts;
}

/** 读取 Redis 连接配置的默认逻辑库索引（0–15，非法或空值回退 db0）。 */
function getDefaultRedisDb(conn: ConnectionSummary): number {
  const parsed = conn.database ? Number.parseInt(conn.database.trim(), 10) : 0;
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 15 ? parsed : 0;
}

/** 依据结果集样本推断列类型徽标（用于表结构未返回前的兜底显示）。 */
function inferColumnType(rows: unknown[][], colIdx: number): string {
  const limit = Math.min(rows.length, 20);
  for (let i = 0; i < limit; i++) {
    const val = rows[i]?.[colIdx];
    if (val === null || val === undefined) continue;
    if (typeof val === "boolean") return "BOOL";
    if (typeof val === "number") return Number.isInteger(val) ? "INT" : "FLOAT";
    if (typeof val === "object") return "JSON";
    if (typeof val === "string") {
      if (/^-?\d+$/.test(val.trim())) return "INT";
      if (/^-?\d+\.\d+$/.test(val.trim())) return "FLOAT";
      return "TEXT";
    }
    return "TEXT";
  }
  return "NULL";
}

/** 提取光标位置前的最后一个标识符前缀，供自动补全匹配。 */
function extractPrefixAtCursor(text: string, cursor: number): { start: number; prefix: string } {
  const before = text.slice(0, cursor);
  const m = before.match(/([a-zA-Z_][a-zA-Z0-9_]*)$/);
  if (!m) return { start: cursor, prefix: "" };
  return { start: cursor - m[1].length, prefix: m[1] };
}

/** 轻量 SQL 关键字分行格式化，遵循数据库偏好设置。 */
function simpleFormatSql(
  raw: string,
  keywordCase: SqlKeywordCase = "upper",
  indentSpaces = 2,
): string {
  const pad = " ".repeat(indentSpaces);
  const applyCase = (kw: string) =>
    keywordCase === "upper"
      ? kw.toUpperCase()
      : keywordCase === "lower"
        ? kw.toLowerCase()
        : kw;
  let formatted = raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(
      /\s+(FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|VALUES|SET)\s+/gi,
      (_, kw: string) => `\n${applyCase(kw)}\n${pad}`,
    )
    .replace(/^(SELECT)\s+/i, (_, kw: string) => `${applyCase(kw)}\n${pad}`);
  if (keywordCase !== "preserve") {
    formatted = formatted.replace(/\b(select|as|and|or|on|in|desc|asc)\b/gi, (m) =>
      applyCase(m),
    );
  }
  return formatted.replace(/,\s*/g, `,\n${pad}`);
}

/**
 * 开发工作台：
 * - 连接与数据库节点均支持双击打开/关闭及点击箭头展开/收起；
 * - 对象树按「表 N」「视图 N」分级展示，非预加载库在展开时懒加载；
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
  const [loadedDbs, setLoadedDbs] = useState<Record<string, boolean>>({});
  const [loadingDbs, setLoadingDbs] = useState<Record<string, boolean>>({});
  const [expandedDbs, setExpandedDbs] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [activeDbByConn, setActiveDbByConn] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  // 按连接隔离保存的多标签页与查询结果状态
  const [tabsByConn, setTabsByConn] = useState<Record<string, DevTab[]>>({});
  const [activeTabByConn, setActiveTabByConn] = useState<Record<string, string>>({});
  const [queryResultByConn, setQueryResultByConn] = useState<Record<string, DbQueryResult | null>>(
    {},
  );
  const [runningSql, setRunningSql] = useState(false);
  const [aiConverting, setAiConverting] = useState(false);
  const [jumpPageInput, setJumpPageInput] = useState<Record<string, string>>({});
  const sqlInputRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const lastHandledOpenTickRef = useRef<number>(0);
  const tabSeqRef = useRef<number>(1);

  const [sidebarWidth, setSidebarWidth] = useState(264);
  const [editorHeight, setEditorHeight] = useState(210);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const editorBoxRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [dbPrefs, setDbPrefs] = useState<DbPreferences>(() => loadDbPreferences());
  const [cursorLine, setCursorLine] = useState(0);
  const [editorScrollTop, setEditorScrollTop] = useState(0);
  const [manualSuggestOpen, setManualSuggestOpen] = useState(false);
  const [suggestDismissed, setSuggestDismissed] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);

  useEffect(() => {
    const onPrefs = (e: Event) => {
      const custom = e as CustomEvent<DbPreferences>;
      if (custom.detail) setDbPrefs(custom.detail);
    };
    window.addEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
    return () => window.removeEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
  }, []);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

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
  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (confirmPhrase?: string) => Promise<void>;
  } | null>(null);

  // 表数据新增 / 修改弹窗状态
  const [rowEditor, setRowEditor] = useState<{
    mode: "insert" | "edit";
    conn: ConnectionSummary;
    tabId: string;
    database: string;
    tableName: string;
    columns: string[];
    colMetaMap: Map<string, DbColumnMeta>;
    originalRow?: unknown[];
    originalColumns?: string[];
    structure: DbTableStructure | null;
    focusColumn?: string | null;
  } | null>(null);
  const [rowEditorSubmitting, setRowEditorSubmitting] = useState(false);
  const [rowEditorError, setRowEditorError] = useState<string | null>(null);

  // 表数据行内新增、双击编辑与批量暂存状态
  const [pendingInsertsByTab, setPendingInsertsByTab] = useState<
    Record<string, PendingInsertRowSpec[]>
  >({});
  const [pendingEditsByTab, setPendingEditsByTab] = useState<
    Record<string, Record<number, PendingRowEditsMap>>
  >({});
  const [activeInlineCell, setActiveInlineCell] = useState<
    | {
        kind: "existing";
        tabId: string;
        rowIndex: number;
        colIndex: number;
        colName: string;
        value: string;
        isNull: boolean;
        originalDraft: CellEditorDraft;
      }
    | {
        kind: "insert";
        tabId: string;
        tempId: string;
        colIndex: number;
        colName: string;
        value: string;
        isNull: boolean;
        useDefault: boolean;
      }
    | null
  >(null);
  const [showPendingSqlPreview, setShowPendingSqlPreview] = useState<Record<string, boolean>>({});
  const [committingTabId, setCommittingTabId] = useState<string | null>(null);
  const insertRowSeqRef = useRef(1);
  const imeGateRef = useRef(createImeGate(180));

  // SQL 查询历史（按连接持久化）
  const [sqlHistoryOpen, setSqlHistoryOpen] = useState(false);
  const [sqlHistoryQuery, setSqlHistoryQuery] = useState("");
  const [sqlHistoryList, setSqlHistoryList] = useState<SqlHistoryEntry[]>([]);

  // 表查看器当前页列值筛选（按 tabId -> colName -> 允许的值集合，空值记为 "__NULL__"）
  const [colFiltersByTab, setColFiltersByTab] = useState<
    Record<string, Record<string, string[]>>
  >({});
  const [activeColFilter, setActiveColFilter] = useState<{
    tabId: string;
    colName: string;
    colIndex: number;
    search: string;
  } | null>(null);

  // Redis 冒号分组树与图形化新增/编辑键状态
  const [redisDisplayMode, setRedisDisplayMode] = useState<"tree" | "flat">("tree");
  const [expandedRedisFolders, setExpandedRedisFolders] = useState<Record<string, boolean>>({});
  const [redisEditor, setRedisEditor] = useState<{
    mode: "create" | "edit";
    conn: ConnectionSummary;
    dbIndex: number;
    detail?: RedisKeyDetail | null;
  } | null>(null);
  const [redisEditorSubmitting, setRedisEditorSubmitting] = useState(false);
  const [redisEditorError, setRedisEditorError] = useState<string | null>(null);

  // SQL 流式导入 / 转储弹窗与可取消查询 ID
  const [sqlIoModal, setSqlIoModal] = useState<{
    mode: "dump" | "import";
    conn: ConnectionSummary;
    database: string;
    initialTables?: string[];
  } | null>(null);
  const activeQueryIdRef = useRef<string | null>(null);

  // 表数据行选中态（用于顶部「删除」按钮与右键菜单，无需占用额外操作列）
  const [selectedRowKeysByTab, setSelectedRowKeysByTab] = useState<Record<string, string[]>>({});
  const [selectionAnchorByTab, setSelectionAnchorByTab] = useState<Record<string, number>>({});
  const [tableContextMenu, setTableContextMenu] = useState<{
    x: number;
    y: number;
    conn: ConnectionSummary;
    tab: TableViewerTab;
    target:
      | {
          kind: "existing";
          rowIndex: number;
          colIndex: number;
          colName: string;
          cellText: string;
          cellRaw: unknown;
          meta?: DbColumnMeta;
          row: unknown[];
          hasPending: boolean;
        }
      | {
          kind: "insert";
          tempId: string;
        };
  } | null>(null);

  useEffect(() => {
    if (!tableContextMenu) return;
    const dismiss = () => setTableContextMenu(null);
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
  }, [tableContextMenu]);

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
  const queryResult = connection ? queryResultByConn[connection.id] ?? null : null;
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

  const executeSqlDirect = async (
    conn: ConnectionSummary,
    targetSql: string,
    dbName: string,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    setRunningSql(true);
    setError(null);
    const startedAt = Date.now();
    const queryId = `sql-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
    activeQueryIdRef.current = queryId;
    try {
      const res = await oxiBridge.dbExecuteQuery(
        {
          connectionId: conn.id,
          database: dbName.trim() || null,
          sql: targetSql,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        },
        queryId,
      );
      setQueryResultByConn((prev) => ({ ...prev, [conn.id]: res }));
      const nextHistory = appendSqlHistory({
        connectionId: conn.id,
        database: dbName.trim() || conn.database || "",
        sql: targetSql,
        elapsedMs: res.elapsedMs,
        rowCount: res.rows.length,
        affectedRows: res.affectedRows,
        ok: true,
      });
      if (conn.id === connection?.id) {
        setSqlHistoryList(nextHistory);
      }
      onNotify(`${res.message}（${res.elapsedMs} ms）`);
      if (confirmed) {
        await loadSchemaForConn(conn, false);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setError(errMsg);
      const nextHistory = appendSqlHistory({
        connectionId: conn.id,
        database: dbName.trim() || conn.database || "",
        sql: targetSql,
        elapsedMs: Date.now() - startedAt,
        rowCount: 0,
        affectedRows: 0,
        ok: false,
        errorMsg: errMsg,
      });
      if (conn.id === connection?.id) {
        setSqlHistoryList(nextHistory);
      }
    } finally {
      if (activeQueryIdRef.current === queryId) {
        activeQueryIdRef.current = null;
      }
      setRunningSql(false);
    }
  };

  const handleRunSql = async (overrideSql?: string) => {
    if (!connection) return;
    const el = sqlInputRef.current;
    const selected =
      !overrideSql && el && el.selectionStart !== el.selectionEnd
        ? el.value.slice(el.selectionStart, el.selectionEnd)
        : "";
    const targetSql = (overrideSql ?? (selected || sqlText)).trim();
    if (!targetSql) {
      setError("请输入要执行的 SQL 语句");
      return;
    }

    const req: RiskAssessInput = {
      domain: "sql",
      command: targetSql,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      setPendingRisk({
        req,
        assessment,
        run: (phrase) => executeSqlDirect(connection, targetSql, activeDatabase, true, phrase),
      });
      return;
    }
    await executeSqlDirect(connection, targetSql, activeDatabase, false);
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

  const openTableViewer = useCallback(
    (conn: ConnectionSummary, database: string, tableName: string, tableType = "TABLE") => {
      const isView = tableType.toUpperCase() === "VIEW";
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));

      const existing = (tabsByConn[conn.id] ?? []).find(
        (t): t is TableViewerTab =>
          t.kind === "table" && t.database === database && t.tableName === tableName,
      );
      if (existing) {
        setActiveTabByConn((prev) => ({ ...prev, [conn.id]: existing.id }));
        if (existing.isView !== isView) {
          updateTableTab(conn, existing.id, (t) => ({ ...t, isView }));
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
        viewMode: "data",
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

  const completionInfo = useMemo(() => {
    const activeAuto = dbPrefs.autoComplete && !suggestDismissed;
    if (!activeAuto && !manualSuggestOpen) {
      return { start: cursorPos, prefix: "", items: [] as string[] };
    }
    const { start, prefix } = extractPrefixAtCursor(sqlText, cursorPos);
    if (!prefix && !manualSuggestOpen) return { start, prefix, items: [] as string[] };
    const lowerPrefix = prefix.toLowerCase();
    const candidates = new Set<string>();
    if (currentSchema) {
      for (const db of currentSchema.databases) {
        candidates.add(db.name);
        for (const tbl of db.tables) {
          candidates.add(tbl.name);
        }
      }
    }
    for (const kw of SQL_KEYWORDS) {
      candidates.add(dbPrefs.formatKeywordCase === "lower" ? kw.toLowerCase() : kw);
    }
    const items = Array.from(candidates)
      .filter((c) =>
        lowerPrefix
          ? c.toLowerCase().startsWith(lowerPrefix) && c.toLowerCase() !== lowerPrefix
          : true,
      )
      .slice(0, 6);
    return { start, prefix, items };
  }, [
    sqlText,
    cursorPos,
    dbPrefs.autoComplete,
    dbPrefs.formatKeywordCase,
    suggestDismissed,
    manualSuggestOpen,
    currentSchema,
  ]);

  const applyCompletion = (suggestion: string) => {
    const before = sqlText.slice(0, completionInfo.start);
    const after = sqlText.slice(cursorPos);
    const next = `${before}${suggestion}${after}`;
    const nextCursor = before.length + suggestion.length;
    updateActiveSql(next);
    setManualSuggestOpen(false);
    setSuggestDismissed(true);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      if (sqlInputRef.current) {
        sqlInputRef.current.focus();
        sqlInputRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const firstDbConn = dbConnections[0] ?? null;

  /** 渲染单个连接下的对象树（库节点支持双击开关与懒加载，表/视图分组显示）。 */
  const renderSchemaTree = (conn: ConnectionSummary) => {
    const tree = schemasByConn[conn.id];
    if (!tree || conn.kind === "redis") return null;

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
                title="双击展开/收起数据库"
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
                  <span className="ml-auto shrink-0 pr-1 text-[10px] text-slate-500">
                    {db.tables.length}
                  </span>
                )}
              </div>

              {isDbOpen && (
                <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
                  {isDbLoading ? (
                    <div className="px-2 py-1 text-[10px] text-slate-500">加载表列表中...</div>
                  ) : (
                    <>
                      {/* 表分组 */}
                      <div>
                        <button
                          type="button"
                          onClick={() => toggleGroup(tablesGroupKey)}
                          className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-slate-300 hover:bg-elevated"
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
                              <div className="px-1.5 py-0.5 text-[10px] text-slate-500">暂无表</div>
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
                                    title={tbl.comment || tbl.tableType}
                                    className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition ${
                                      isTabActive
                                        ? "bg-accent-soft font-semibold text-accent"
                                        : "text-slate-300 hover:bg-elevated hover:text-slate-100"
                                    }`}
                                  >
                                    <Table2 className="h-3 w-3 shrink-0 text-accent" />
                                    <span className="truncate font-mono">{tbl.name}</span>
                                    {dbPrefs.showTableComments && tbl.comment && (
                                      <span className="truncate text-[10px] text-slate-500">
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
                          className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-slate-300 hover:bg-elevated"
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
                              <div className="px-1.5 py-0.5 text-[10px] text-slate-500">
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
                                    title={tbl.comment || tbl.tableType}
                                    className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition ${
                                      isTabActive
                                        ? "bg-accent-soft font-semibold text-accent"
                                        : "text-slate-300 hover:bg-elevated hover:text-slate-100"
                                    }`}
                                  >
                                    <Eye className="h-3 w-3 shrink-0 text-purple-400" />
                                    <span className="truncate font-mono">{tbl.name}</span>
                                    {dbPrefs.showTableComments && tbl.comment && (
                                      <span className="truncate text-[10px] text-slate-500">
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
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  /** 渲染独立表查看器标签页（面包屑、筛选栏、数据网格、分页栏及结构/DDL 视图）。 */
  const renderTableViewer = (conn: ConnectionSummary, tab: TableViewerTab) => {
    const colMetaMap = new Map<string, DbColumnMeta>();
    for (const col of tab.structure?.columns ?? []) {
      colMetaMap.set(col.name, col);
    }
    const colCount = tab.structure?.columns.length || tab.result?.columns.length || 0;
    const rowStart =
      tab.result && tab.result.rows.length > 0 ? (tab.page - 1) * tab.pageSize + 1 : 0;
    const rowEnd = tab.result ? (tab.page - 1) * tab.pageSize + tab.result.rows.length : 0;
    const hasFilter = Boolean(tab.whereClause.trim() || tab.orderByClause.trim());
    const hasMore = Boolean(tab.result && tab.result.rows.length >= tab.pageSize);
    const jumpVal = jumpPageInput[tab.id] ?? String(tab.page);
    const gridColumns =
      tab.result && tab.result.columns.length > 0
        ? tab.result.columns
        : (tab.structure?.columns.map((c) => c.name) ?? []);
    const tabInsertsBase = pendingInsertsByTab[tab.id] ?? [];
    const tabPendingBase = pendingEditsByTab[tab.id] ?? {};
    const activeCellInTab =
      activeInlineCell && activeInlineCell.tabId === tab.id ? activeInlineCell : null;
    const effectiveInserts = mergeActiveInlineIntoInserts(
      tab.id,
      tabInsertsBase,
      activeCellInTab,
    );
    const effectivePending = mergeActiveInlineIntoPending(tab.id, tabPendingBase, activeCellInTab);
    const pendingInsertCount = effectiveInserts.length;
    const pendingRowCount = Object.keys(effectivePending).length;
    const pendingCellCount = Object.values(effectivePending).reduce(
      (sum, rowMap) => sum + Object.keys(rowMap).length,
      0,
    );
    const totalPendingOps = pendingInsertCount + pendingCellCount;
    const isCommittingTab = committingTabId === tab.id;
    const previewInsertItems =
      pendingInsertCount > 0 && gridColumns.length > 0
        ? buildBatchRowInsertStatements(
            conn.kind,
            tab.database,
            tab.tableName,
            gridColumns,
            effectiveInserts,
            tab.structure,
          )
        : [];
    const previewPlan =
      pendingCellCount > 0 && tab.result && tab.result.columns.length > 0
        ? buildBatchRowUpdateStatements(
            conn.kind,
            tab.database,
            tab.tableName,
            tab.result.columns,
            tab.result.rows,
            effectivePending,
            tab.structure,
          )
        : null;
    const previewSqlStatements = [
      ...previewInsertItems.map((it) => it.sql),
      ...(previewPlan ? previewPlan.items.map((it) => it.sql) : []),
    ];
    const previewSqlText = previewSqlStatements.join("\n");
    const sqlPreviewOpen = Boolean(showPendingSqlPreview[tab.id]);
    const selectedKeys = selectedRowKeysByTab[tab.id] ?? [];
    const selectedKeySet = new Set(selectedKeys);
    const selectedCount = selectedKeys.length;
    const tabColFilters = colFiltersByTab[tab.id] ?? {};
    const activeColFilterEntries = Object.entries(tabColFilters).filter(
      ([, vals]) => vals.length > 0,
    );
    const cellToFilterToken = (val: unknown): string =>
      val === null || val === undefined ? "__NULL__" : formatCellValue(val);
    const indexedRows = (tab.result?.rows ?? [])
      .map((row, rIdx) => ({ row, rIdx }))
      .filter(({ row }) => {
        if (activeColFilterEntries.length === 0) return true;
        return activeColFilterEntries.every(([colName, allowed]) => {
          const idx = gridColumns.indexOf(colName);
          if (idx < 0) return true;
          return allowed.includes(cellToFilterToken(row[idx]));
        });
      });

    return (
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && totalPendingOps > 0) {
            e.preventDefault();
            void handleCommitPendingEdits(conn, tab);
            return;
          }
          if (e.key === "Delete" && !tab.isView && selectedCount > 0) {
            const tag = (e.target as HTMLElement | null)?.tagName;
            if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
              e.preventDefault();
              void handleDeleteRowSelection(conn, tab, selectedKeys);
            }
          }
        }}
      >
        {/* 面包屑与视图切换栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <Table2 className="h-4 w-4 shrink-0 text-accent" />
            <span className="truncate text-slate-400">{conn.name}</span>
            <span className="text-slate-500">&gt;</span>
            <span className="truncate font-mono text-slate-400">{tab.database || "main"}</span>
            <span className="text-slate-500">&gt;</span>
            <span className="truncate font-mono font-bold text-slate-100">{tab.tableName}</span>
            {colCount > 0 && (
              <span className="ml-1 shrink-0 rounded-full bg-elevated px-2 py-0.5 text-[10px] font-medium text-slate-400">
                {colCount} 字段
              </span>
            )}
            {tab.isView && (
              <span className="shrink-0 rounded-full bg-purple-500/15 px-2 py-0.5 text-[10px] font-medium text-purple-300">
                只读视图
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            {(
              [
                { id: "data", label: "数据" },
                { id: "structure", label: "表结构" },
                { id: "ddl", label: "DDL" },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                onClick={() => {
                  updateTableTab(conn, tab.id, (t) => ({ ...t, viewMode: mode.id }));
                  if (mode.id !== "data" && !tab.structure && !tab.loadingStructure) {
                    void loadTableStructure(conn, tab.id, tab.database, tab.tableName);
                  }
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  tab.viewMode === mode.id
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                }`}
              >
                {mode.id === "ddl" && <Code2 className="h-3.5 w-3.5" />}
                <span>{mode.label}</span>
              </button>
            ))}
          </div>
        </div>

        {tab.viewMode === "data" && (
          <>
            {/* 筛选与导出工具栏 */}
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-elevated/25 px-4 py-2 text-xs">
              <button
                type="button"
                disabled={tab.isView || (tab.loading && !tab.structure && !tab.result)}
                title={tab.isView ? "视图不支持直接新增数据" : "在表顶部直接插入行内新记录"}
                onClick={() => void handleOpenInsertRow(conn, tab)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新增行</span>
              </button>

              {!tab.isView && (
                <button
                  type="button"
                  disabled={selectedCount === 0}
                  title={
                    selectedCount > 0
                      ? `删除已选中的 ${selectedCount} 行（也可右键任意行删除）`
                      : "单击选中行（支持 Ctrl / Shift 多选），或右键任意行删除"
                  }
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleDeleteRowSelection(conn, tab, selectedKeys)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                    selectedCount > 0
                      ? "border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20"
                      : "border-slate-700 bg-panel text-slate-500 opacity-50"
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{selectedCount > 1 ? `删除 (${selectedCount})` : "删除"}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  handleNewQueryTab(
                    buildTableSelectSql(
                      conn.kind,
                      tab.database,
                      tab.tableName,
                      tab.whereClause,
                      tab.orderByClause,
                      1,
                      tab.pageSize,
                    ),
                  )
                }
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
              >
                <Code2 className="h-3.5 w-3.5 text-slate-400" />
                <span>新建查询</span>
              </button>

              <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
                <span className="shrink-0 font-mono text-[11px] font-semibold text-slate-500">
                  WHERE
                </span>
                <input
                  type="text"
                  value={tab.whereClause}
                  onChange={(e) =>
                    updateTableTab(conn, tab.id, (t) => ({ ...t, whereClause: e.target.value }))
                  }
                  onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                  onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                      const next = { ...tab, page: 1 };
                      updateTableTab(conn, tab.id, () => next);
                      void runTableQuery(conn, next);
                    }
                  }}
                  placeholder="条件，例如 id > 0"
                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <span className="shrink-0 font-mono text-[11px] font-semibold text-slate-500">
                  ORDER BY
                </span>
                <input
                  type="text"
                  value={tab.orderByClause}
                  onChange={(e) =>
                    updateTableTab(conn, tab.id, (t) => ({ ...t, orderByClause: e.target.value }))
                  }
                  onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                  onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !imeGateRef.current.isComposingOrRecent(e)) {
                      const next = { ...tab, page: 1 };
                      updateTableTab(conn, tab.id, () => next);
                      void runTableQuery(conn, next);
                    }
                  }}
                  placeholder="id DESC"
                  className="w-32 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>

              <button
                type="button"
                disabled={tab.loading}
                onClick={() => {
                  const next = { ...tab, page: 1 };
                  updateTableTab(conn, tab.id, () => next);
                  void runTableQuery(conn, next);
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                筛选
              </button>

              {hasFilter && (
                <button
                  type="button"
                  onClick={() => {
                    const next: TableViewerTab = {
                      ...tab,
                      whereClause: "",
                      orderByClause: "",
                      page: 1,
                    };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>重置</span>
                </button>
              )}

              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  title="刷新表数据"
                  disabled={tab.loading}
                  onClick={() => void runTableQuery(conn, tab)}
                  className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${tab.loading ? "animate-spin" : ""}`} />
                </button>
                <button
                  type="button"
                  disabled={!tab.result || tab.result.columns.length === 0}
                  onClick={() => tab.result && exportResultCsv(tab.result, tab.tableName)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  CSV
                </button>
                <button
                  type="button"
                  disabled={!tab.result || tab.result.columns.length === 0}
                  onClick={() => tab.result && exportResultJson(tab.result, tab.tableName)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-elevated disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  JSON
                </button>
                {!tab.isView && (
                  <button
                    type="button"
                    title="将此表结构与数据流式导出为 .sql 转储文件"
                    onClick={() =>
                      setSqlIoModal({
                        mode: "dump",
                        conn,
                        database: tab.database,
                        initialTables: [tab.tableName],
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-elevated"
                  >
                    <Download className="h-3 w-3" />
                    SQL
                  </button>
                )}
              </div>
            </div>

            {/* 待提交行内新增/修改操作条（有未提交变更时自动展示） */}
            {totalPendingOps > 0 && !tab.isView && (
              <div className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" />
                    <span className="font-semibold text-amber-300">
                      待提交变更：
                      {pendingInsertCount > 0 && `新增 ${pendingInsertCount} 行`}
                      {pendingInsertCount > 0 && pendingCellCount > 0 && " · "}
                      {pendingCellCount > 0 &&
                        `修改 ${pendingCellCount} 处（共 ${pendingRowCount} 行）`}
                    </span>
                    {previewPlan?.hasNonPkFallback && (
                      <span
                        title={
                          conn.kind === "mysql" || conn.kind === "mariadb"
                            ? "部分行未匹配到可用主键，将按全列等值条件并附加 LIMIT 1 更新"
                            : "部分行未匹配到可用主键（或主键为二进制列），将按全列等值条件定位更新"
                        }
                        className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
                      >
                        无可用主键·全列匹配
                      </span>
                    )}
                    <span className="hidden text-[11px] text-slate-400 sm:inline">
                      Tab 切列，Enter 暂存，Esc 取消，Ctrl+S 提交
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {previewSqlText && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() =>
                          setShowPendingSqlPreview((prev) => ({
                            ...prev,
                            [tab.id]: !prev[tab.id],
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
                      >
                        <Code2 className="h-3 w-3" />
                        <span>{sqlPreviewOpen ? "收起 SQL" : "预览 SQL"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isCommittingTab}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleDiscardPendingEdits(tab.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-45"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>放弃变更</span>
                    </button>
                    <button
                      type="button"
                      disabled={isCommittingTab}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleCommitPendingEdits(conn, tab)}
                      className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                    >
                      {isCommittingTab ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      <span>提交变更（{previewSqlStatements.length || totalPendingOps}）</span>
                    </button>
                  </div>
                </div>

                {sqlPreviewOpen && previewSqlText && (
                  <div className="mt-2 rounded-lg border border-slate-800 bg-panel px-3 py-2">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                        待执行 SQL（共 {previewSqlStatements.length} 条）
                      </span>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleCopyText(previewSqlText, "待提交 SQL")}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        <Copy className="h-3 w-3" />
                        <span>复制 SQL</span>
                      </button>
                    </div>
                    <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-slate-200">
                      {previewSqlText}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {/* 当前页列值筛选状态条与弹出筛选器 */}
            {(activeColFilterEntries.length > 0 ||
              (activeColFilter && activeColFilter.tabId === tab.id)) && (
              <div className="shrink-0 space-y-2 border-b border-slate-800 bg-elevated/30 px-4 py-2 text-xs">
                {activeColFilterEntries.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-500">
                      当前页列筛选（命中 {indexedRows.length} / {tab.result?.rows.length ?? 0} 行）：
                    </span>
                    {activeColFilterEntries.map(([colName, vals]) => (
                      <span
                        key={colName}
                        className="inline-flex items-center gap-1 rounded-full border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-[10px] text-accent"
                      >
                        <span>
                          {colName}: {vals.length} 项
                        </span>
                        <button
                          type="button"
                          aria-label={`清除 ${colName} 列筛选`}
                          onClick={() =>
                            setColFiltersByTab((prev) => {
                              const cur = { ...(prev[tab.id] ?? {}) };
                              delete cur[colName];
                              return { ...prev, [tab.id]: cur };
                            })
                          }
                          className="rounded-full p-0.5 hover:bg-panel/60"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))}
                    <button
                      type="button"
                      onClick={() => {
                        setColFiltersByTab((prev) => {
                          const next = { ...prev };
                          delete next[tab.id];
                          return next;
                        });
                        setActiveColFilter(null);
                      }}
                      className="ml-1 text-[11px] text-slate-400 underline-offset-2 hover:text-slate-100 hover:underline"
                    >
                      清除全部
                    </button>
                  </div>
                )}

                {activeColFilter && activeColFilter.tabId === tab.id && (() => {
                  const counts = new Map<string, number>();
                  for (const r of tab.result?.rows ?? []) {
                    const tok = cellToFilterToken(r[activeColFilter.colIndex]);
                    counts.set(tok, (counts.get(tok) ?? 0) + 1);
                  }
                  const searchLower = activeColFilter.search.trim().toLowerCase();
                  const distinct = Array.from(counts.entries())
                    .sort((a, b) => b[1] - a[1])
                    .filter(([tok]) => {
                      if (!searchLower) return true;
                      const label = tok === "__NULL__" ? "null" : tok.toLowerCase();
                      return label.includes(searchLower);
                    })
                    .slice(0, 60);
                  const selectedSet = new Set(tabColFilters[activeColFilter.colName] ?? []);
                  const toggleVal = (tok: string) => {
                    setColFiltersByTab((prev) => {
                      const curTab = { ...(prev[tab.id] ?? {}) };
                      const curVals = curTab[activeColFilter.colName] ?? [];
                      const nextVals = curVals.includes(tok)
                        ? curVals.filter((v) => v !== tok)
                        : [...curVals, tok];
                      if (nextVals.length === 0) {
                        delete curTab[activeColFilter.colName];
                      } else {
                        curTab[activeColFilter.colName] = nextVals;
                      }
                      return { ...prev, [tab.id]: curTab };
                    });
                  };
                  return (
                    <div className="rounded-xl border border-slate-700 bg-surface p-2.5 shadow-md">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-slate-200">
                          筛选列：{activeColFilter.colName}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={activeColFilter.search}
                            onChange={(e) =>
                              setActiveColFilter((prev) =>
                                prev ? { ...prev, search: e.target.value } : prev,
                              )
                            }
                            placeholder="搜索候选值..."
                            className="w-40 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[11px] text-slate-100 outline-none focus:border-accent"
                          />
                          <button
                            type="button"
                            onClick={() => setActiveColFilter(null)}
                            className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                        {distinct.map(([tok, cnt]) => {
                          const checked = selectedSet.has(tok);
                          return (
                            <button
                              key={tok}
                              type="button"
                              onClick={() => toggleVal(tok)}
                              className={`inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border px-2 py-0.5 font-mono text-[11px] transition ${
                                checked
                                  ? "border-accent bg-accent-soft font-semibold text-accent"
                                  : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated"
                              }`}
                            >
                              <span className="truncate">
                                {tok === "__NULL__" ? "NULL" : tok || '""'}
                              </span>
                              <span className="shrink-0 text-[10px] opacity-65">({cnt})</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* 数据网格 */}
            <div className="flex-1 overflow-auto">
              {tab.loading && !tab.result && gridColumns.length === 0 ? (
                <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
                  <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                  <span>正在读取 {tab.tableName} 数据...</span>
                </div>
              ) : gridColumns.length > 0 ? (
                <table className="w-full border-separate border-spacing-0 text-left font-mono text-xs">
                  <thead className="sticky top-0 z-20 bg-elevated text-[11px] text-slate-200">
                    <tr>
                      <th className="sticky left-0 z-30 w-[44px] min-w-[44px] max-w-[44px] border-b border-r border-slate-800 bg-elevated px-2 py-2 text-center text-slate-500">
                        #
                      </th>
                      {gridColumns.map((col, colIdx) => {
                        const meta = colMetaMap.get(col);
                        const typeLabel =
                          meta?.dataType || inferColumnType(tab.result?.rows ?? [], colIdx);
                        const hasColFilter = (tabColFilters[col]?.length ?? 0) > 0;
                        return (
                          <th
                            key={col}
                            onClick={() => handleSortByColumn(tab, col)}
                            title={`${col} (${typeLabel})，点击切换升/降序`}
                            className="cursor-pointer select-none whitespace-nowrap border-b border-r border-slate-800 bg-elevated px-3 py-2 font-semibold hover:bg-panel/80"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex flex-col leading-tight">
                                <span className="inline-flex items-center gap-1">
                                  {meta?.isPrimaryKey && (
                                    <Hash className="h-3 w-3 shrink-0 text-amber-400" />
                                  )}
                                  <span>{col}</span>
                                </span>
                                {dbPrefs.showColumnTypes && (
                                  <span className="mt-0.5 text-[10px] font-normal text-slate-500">
                                    {typeLabel}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                aria-label={`筛选列 ${col}`}
                                title={`按当前页 ${col} 列值快速筛选`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActiveColFilter((prev) =>
                                    prev && prev.tabId === tab.id && prev.colName === col
                                      ? null
                                      : { tabId: tab.id, colName: col, colIndex: colIdx, search: "" },
                                  );
                                }}
                                className={`mt-0.5 shrink-0 rounded p-0.5 transition ${
                                  hasColFilter
                                    ? "bg-accent-soft text-accent"
                                    : "text-slate-500 hover:bg-panel hover:text-slate-200"
                                }`}
                              >
                                <Filter className="h-3 w-3" />
                              </button>
                            </div>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {/* 行内待提交新增行（展示在表顶部，支持点击/Tab 连续录入，选中或右键可移除） */}
                    {effectiveInserts.map((insRow) => {
                      const insertKey = `new:${insRow.tempId}`;
                      const isInsertSelected = selectedKeySet.has(insertKey);
                      return (
                      <tr
                        key={insRow.tempId}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          if (!isInsertSelected) {
                            handleSelectTableRow(tab.id, insertKey, null);
                          }
                          setTableContextMenu({
                            x: Math.min(e.clientX, window.innerWidth - 196),
                            y: Math.min(e.clientY, window.innerHeight - 120),
                            conn,
                            tab,
                            target: { kind: "insert", tempId: insRow.tempId },
                          });
                        }}
                        className={`group transition ${
                          isInsertSelected
                            ? "bg-emerald-500/20"
                            : "bg-emerald-500/[0.08] hover:bg-emerald-500/[0.13]"
                        }`}
                      >
                        <td
                          onClick={(e) => handleSelectTableRow(tab.id, insertKey, null, e)}
                          title="单击选中此新增行（按删除按钮或右键可移除）"
                          className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-emerald-500/30 px-1.5 py-1.5 text-center text-[9px] font-bold ${
                            isInsertSelected
                              ? "bg-emerald-500/25 text-emerald-300"
                              : "bg-panel text-emerald-400"
                          }`}
                        >
                          NEW
                        </td>
                        {gridColumns.map((colName, cIdx) => {
                          const meta = colMetaMap.get(colName);
                          const hasDefault = columnHasAutoDefault(conn.kind, meta);
                          const canNull = meta?.nullable !== false;
                          const isBinaryCol = isBinarySqlType(meta?.dataType);
                          const field = insRow.fields[colName] ?? {
                            value: "",
                            isNull: canNull && !hasDefault,
                            useDefault: hasDefault,
                          };
                          const isEditingThis = Boolean(
                            activeCellInTab &&
                              activeCellInTab.kind === "insert" &&
                              activeCellInTab.tempId === insRow.tempId &&
                              activeCellInTab.colIndex === cIdx,
                          );

                          if (isEditingThis && activeCellInTab && activeCellInTab.kind === "insert") {
                            const isBool = isBooleanSqlType(meta?.dataType);
                            const isMultiline =
                              !isBool && activeCellInTab.value.includes("\n");

                            const moveInsertTabColumn = (delta: number) => {
                              const updatedRow: PendingInsertRowSpec = {
                                ...insRow,
                                fields: {
                                  ...insRow.fields,
                                  [colName]: {
                                    value: activeCellInTab.value,
                                    isNull: activeCellInTab.isNull,
                                    useDefault: activeCellInTab.useDefault,
                                  },
                                },
                              };
                              commitActiveInlineCell(activeCellInTab);
                              let nextIdx = cIdx + delta;
                              while (nextIdx >= 0 && nextIdx < gridColumns.length) {
                                const nextCol = gridColumns[nextIdx];
                                const nextMeta = colMetaMap.get(nextCol);
                                if (!isBinarySqlType(nextMeta?.dataType)) {
                                  handleStartInsertCellEdit(
                                    tab,
                                    updatedRow,
                                    nextIdx,
                                    nextCol,
                                    nextMeta,
                                  );
                                  return;
                                }
                                nextIdx += delta;
                              }
                            };

                            return (
                              <td
                                key={cIdx}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                className="min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent"
                              >
                                <div className="flex items-center gap-1">
                                  {isBool ? (
                                    <select
                                      autoFocus
                                      aria-label={`新增录入 ${colName}`}
                                      value={
                                        activeCellInTab.useDefault
                                          ? "__DEFAULT__"
                                          : activeCellInTab.isNull
                                            ? "__NULL__"
                                            : activeCellInTab.value.trim().toLowerCase() === "true"
                                              ? "true"
                                              : "false"
                                      }
                                      onChange={(e) => {
                                        const v = e.target.value;
                                        if (v === "__DEFAULT__") {
                                          setActiveInlineCell((cur) =>
                                            cur && cur.kind === "insert"
                                              ? { ...cur, useDefault: true, isNull: false, value: "" }
                                              : cur,
                                          );
                                        } else if (v === "__NULL__") {
                                          setActiveInlineCell((cur) =>
                                            cur && cur.kind === "insert"
                                              ? { ...cur, useDefault: false, isNull: true, value: "" }
                                              : cur,
                                          );
                                        } else {
                                          setActiveInlineCell((cur) =>
                                            cur && cur.kind === "insert"
                                              ? { ...cur, useDefault: false, isNull: false, value: v }
                                              : cur,
                                          );
                                        }
                                      }}
                                      onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          commitActiveInlineCell(activeCellInTab);
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setActiveInlineCell(null);
                                        } else if (e.key === "Tab") {
                                          e.preventDefault();
                                          moveInsertTabColumn(e.shiftKey ? -1 : 1);
                                        }
                                      }}
                                      className="min-w-[88px] flex-1 rounded border border-accent/60 bg-panel px-1.5 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                    >
                                      {hasDefault && <option value="__DEFAULT__">DEFAULT</option>}
                                      <option value="true">TRUE</option>
                                      <option value="false">FALSE</option>
                                      {canNull && <option value="__NULL__">NULL</option>}
                                    </select>
                                  ) : isMultiline ? (
                                    <textarea
                                      autoFocus
                                      rows={2}
                                      aria-label={`新增录入 ${colName}`}
                                      value={
                                        activeCellInTab.isNull || activeCellInTab.useDefault
                                          ? ""
                                          : activeCellInTab.value
                                      }
                                      placeholder={
                                        activeCellInTab.useDefault
                                          ? "DEFAULT（输入覆盖）"
                                          : activeCellInTab.isNull
                                            ? "NULL（输入赋值）"
                                            : "Ctrl+Enter 暂存"
                                      }
                                      onFocus={(e) => e.currentTarget.select()}
                                      onChange={(e) =>
                                        setActiveInlineCell((cur) =>
                                          cur && cur.kind === "insert"
                                            ? {
                                                ...cur,
                                                value: e.target.value,
                                                isNull: false,
                                                useDefault: false,
                                              }
                                            : cur,
                                        )
                                      }
                                      onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                      onKeyDown={(e) => {
                                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                          e.preventDefault();
                                          commitActiveInlineCell(activeCellInTab);
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setActiveInlineCell(null);
                                        }
                                      }}
                                      className="min-w-[160px] flex-1 resize-y rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                    />
                                  ) : (
                                    <input
                                      autoFocus
                                      type="text"
                                      aria-label={`新增录入 ${colName}`}
                                      value={
                                        activeCellInTab.isNull || activeCellInTab.useDefault
                                          ? ""
                                          : activeCellInTab.value
                                      }
                                      placeholder={
                                        activeCellInTab.useDefault
                                          ? "DEFAULT（输入覆盖）"
                                          : activeCellInTab.isNull
                                            ? "NULL（输入赋值）"
                                            : `输入 ${colName}`
                                      }
                                      onFocus={(e) => e.currentTarget.select()}
                                      onChange={(e) =>
                                        setActiveInlineCell((cur) =>
                                          cur && cur.kind === "insert"
                                            ? {
                                                ...cur,
                                                value: e.target.value,
                                                isNull: false,
                                                useDefault: false,
                                              }
                                            : cur,
                                        )
                                      }
                                      onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          commitActiveInlineCell(activeCellInTab);
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setActiveInlineCell(null);
                                        } else if (e.key === "Tab") {
                                          e.preventDefault();
                                          moveInsertTabColumn(e.shiftKey ? -1 : 1);
                                        }
                                      }}
                                      className="min-w-[96px] flex-1 rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                    />
                                  )}
                                  {!isBool && hasDefault && (
                                    <button
                                      type="button"
                                      title="使用数据库默认值"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() =>
                                        setActiveInlineCell((cur) =>
                                          cur && cur.kind === "insert"
                                            ? {
                                                ...cur,
                                                useDefault: !cur.useDefault,
                                                isNull: false,
                                              }
                                            : cur,
                                        )
                                      }
                                      className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] font-medium ${
                                        activeCellInTab.useDefault
                                          ? "border-accent/50 bg-accent-soft text-accent"
                                          : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                                      }`}
                                    >
                                      DEF
                                    </button>
                                  )}
                                  {!isBool && canNull && (
                                    <button
                                      type="button"
                                      title="切换为 NULL"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() =>
                                        setActiveInlineCell((cur) =>
                                          cur && cur.kind === "insert"
                                            ? { ...cur, isNull: !cur.isNull, useDefault: false }
                                            : cur,
                                        )
                                      }
                                      className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] font-medium ${
                                        activeCellInTab.isNull && !activeCellInTab.useDefault
                                          ? "border-amber-500/50 bg-amber-500/20 text-amber-400"
                                          : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                                      }`}
                                    >
                                      NULL
                                    </button>
                                  )}
                                </div>
                              </td>
                            );
                          }

                          return (
                            <td
                              key={cIdx}
                              onClick={(e) => {
                                handleSelectTableRow(tab.id, insertKey, null, e);
                                handleStartInsertCellEdit(tab, insRow, cIdx, colName, meta);
                              }}
                              title={
                                isBinaryCol
                                  ? "二进制列暂不支持行内录入"
                                  : "点击直接录入该字段值（Tab 切换下一列，右键可移除此行）"
                              }
                              className="max-w-xs cursor-text truncate whitespace-nowrap border-b border-r border-emerald-500/25 px-3 py-1.5"
                            >
                              {field.useDefault ? (
                                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                  DEFAULT
                                </span>
                              ) : field.isNull ? (
                                <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] italic text-slate-500">
                                  NULL
                                </span>
                              ) : field.value === "" ? (
                                meta?.nullable === false ? (
                                  <span className="text-[11px] italic text-red-400/80">
                                    必填，点击输入
                                  </span>
                                ) : (
                                  <span className="text-[11px] italic text-slate-500">
                                    &quot;&quot;
                                  </span>
                                )
                              ) : (
                                <span className="font-medium text-emerald-300">{field.value}</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                      );
                    })}

                    {indexedRows.length === 0 && effectiveInserts.length === 0 ? (
                      <tr>
                        <td
                          colSpan={gridColumns.length + 1}
                          className="px-4 py-12 text-center font-sans text-xs text-slate-500"
                        >
                          <div className="flex flex-col items-center justify-center gap-2.5">
                            <span>
                              {hasFilter || activeColFilterEntries.length > 0
                                ? "当前筛选条件下暂无记录"
                                : "当前数据表暂无记录"}
                            </span>
                            {!tab.isView && !hasFilter && activeColFilterEntries.length === 0 && (
                              <button
                                type="button"
                                onClick={() => void handleOpenInsertRow(conn, tab)}
                                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                              >
                                <Plus className="h-3.5 w-3.5" />
                                <span>新增第一条记录</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      indexedRows.map(({ row, rIdx }) => {
                        const rowNo = (tab.page - 1) * tab.pageSize + rIdx + 1;
                        const rowKey = `row:${rIdx}`;
                        const isRowSelected = selectedKeySet.has(rowKey);
                        const rowPending = effectivePending[rIdx];
                        const hasRowPending = Boolean(
                          rowPending && Object.keys(rowPending).length > 0,
                        );
                        return (
                          <tr
                            key={rIdx}
                            className={`group transition ${
                              isRowSelected
                                ? "bg-accent-soft/55"
                                : hasRowPending
                                  ? "bg-amber-500/[0.06] hover:bg-amber-500/[0.12]"
                                  : "hover:bg-accent-soft/35"
                            }`}
                          >
                            <td
                              onClick={(e) => handleSelectTableRow(tab.id, rowKey, rIdx, e)}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                if (!isRowSelected) {
                                  handleSelectTableRow(tab.id, rowKey, rIdx);
                                }
                                const firstCol = tab.result?.columns[0] ?? "";
                                const firstCell = row[0];
                                const firstText =
                                  firstCell === null || firstCell === undefined
                                    ? "NULL"
                                    : formatCellValue(firstCell);
                                setTableContextMenu({
                                  x: Math.min(e.clientX, window.innerWidth - 196),
                                  y: Math.min(e.clientY, window.innerHeight - 210),
                                  conn,
                                  tab,
                                  target: {
                                    kind: "existing",
                                    rowIndex: rIdx,
                                    colIndex: 0,
                                    colName: firstCol,
                                    cellText: firstText,
                                    cellRaw: firstCell,
                                    meta: colMetaMap.get(firstCol),
                                    row,
                                    hasPending: hasRowPending,
                                  },
                                });
                              }}
                              title="单击选中此行（Ctrl/Shift 可多选，右键打开行菜单）"
                              className={`sticky left-0 z-10 w-[44px] min-w-[44px] max-w-[44px] cursor-pointer select-none border-b border-r border-slate-800/70 px-2 py-1.5 text-center text-[10px] ${
                                isRowSelected
                                  ? "bg-accent-soft font-semibold text-accent"
                                  : "bg-panel text-slate-500 group-hover:bg-elevated/90"
                              }`}
                            >
                              <span className="inline-flex items-center justify-center gap-1">
                                {hasRowPending && (
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                                    title="该行包含未提交修改"
                                  />
                                )}
                                <span>{rowNo}</span>
                              </span>
                            </td>
                            {row.map((cell, cIdx) => {
                              const colName = tab.result?.columns[cIdx] ?? "";
                              const meta = colMetaMap.get(colName);
                              const isOrigNull = cell === null || cell === undefined;
                              const origTextVal = isOrigNull ? "NULL" : formatCellValue(cell);
                              const pendingDraft = colName ? rowPending?.[colName] : undefined;
                              const isModified = Boolean(pendingDraft);
                              const displayNull = pendingDraft ? pendingDraft.isNull : isOrigNull;
                              const displayText = pendingDraft
                                ? pendingDraft.isNull
                                  ? "NULL"
                                  : pendingDraft.value
                                : origTextVal;
                              const isEditingThis = Boolean(
                                activeCellInTab &&
                                  activeCellInTab.kind === "existing" &&
                                  activeCellInTab.rowIndex === rIdx &&
                                  activeCellInTab.colIndex === cIdx,
                              );
                              const isBinaryCell =
                                isBinaryPlaceholder(cell) || isBinarySqlType(meta?.dataType);

                              if (isEditingThis && activeCellInTab && activeCellInTab.kind === "existing") {
                                const isBool = isBooleanSqlType(meta?.dataType);
                                const isMultiline =
                                  !isBool && activeCellInTab.value.includes("\n");
                                const canNull = meta?.nullable !== false;

                                const moveTabColumn = (delta: number) => {
                                  const cols = tab.result?.columns ?? [];
                                  commitActiveInlineCell(activeCellInTab);
                                  let nextIdx = cIdx + delta;
                                  while (nextIdx >= 0 && nextIdx < cols.length) {
                                    const nextCol = cols[nextIdx];
                                    const nextMeta = colMetaMap.get(nextCol);
                                    const nextRaw = row[nextIdx];
                                    if (
                                      !isBinaryPlaceholder(nextRaw) &&
                                      !isBinarySqlType(nextMeta?.dataType)
                                    ) {
                                      handleStartInlineEdit(
                                        tab,
                                        rIdx,
                                        nextIdx,
                                        nextCol,
                                        nextRaw,
                                        nextMeta,
                                      );
                                      return;
                                    }
                                    nextIdx += delta;
                                  }
                                };

                                return (
                                  <td
                                    key={cIdx}
                                    onClick={(e) => e.stopPropagation()}
                                    onDoubleClick={(e) => e.stopPropagation()}
                                    className="min-w-[140px] border-b border-r border-accent bg-surface p-1 align-middle ring-1 ring-inset ring-accent"
                                  >
                                    <div className="flex items-center gap-1">
                                      {isBool ? (
                                        <select
                                          autoFocus
                                          aria-label={`行内编辑 ${colName}`}
                                          value={
                                            activeCellInTab.isNull
                                              ? "__NULL__"
                                              : activeCellInTab.value.trim().toLowerCase() ===
                                                  "true"
                                                ? "true"
                                                : "false"
                                          }
                                          onChange={(e) => {
                                            const v = e.target.value;
                                            if (v === "__NULL__") {
                                              setActiveInlineCell((cur) =>
                                                cur ? { ...cur, isNull: true, value: "" } : cur,
                                              );
                                            } else {
                                              setActiveInlineCell((cur) =>
                                                cur ? { ...cur, isNull: false, value: v } : cur,
                                              );
                                            }
                                          }}
                                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              commitActiveInlineCell(activeCellInTab);
                                            } else if (e.key === "Escape") {
                                              e.preventDefault();
                                              setActiveInlineCell(null);
                                            } else if (e.key === "Tab") {
                                              e.preventDefault();
                                              moveTabColumn(e.shiftKey ? -1 : 1);
                                            }
                                          }}
                                          className="min-w-[88px] flex-1 rounded border border-accent/60 bg-panel px-1.5 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                        >
                                          <option value="true">TRUE</option>
                                          <option value="false">FALSE</option>
                                          {canNull && <option value="__NULL__">NULL</option>}
                                        </select>
                                      ) : isMultiline ? (
                                        <textarea
                                          autoFocus
                                          rows={2}
                                          aria-label={`行内编辑 ${colName}`}
                                          value={activeCellInTab.isNull ? "" : activeCellInTab.value}
                                          placeholder={
                                            activeCellInTab.isNull
                                              ? "NULL（输入即赋值）"
                                              : "Ctrl+Enter 暂存，Esc 取消"
                                          }
                                          onFocus={(e) => e.currentTarget.select()}
                                          onChange={(e) =>
                                            setActiveInlineCell((cur) =>
                                              cur
                                                ? { ...cur, value: e.target.value, isNull: false }
                                                : cur,
                                            )
                                          }
                                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                          onKeyDown={(e) => {
                                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                              e.preventDefault();
                                              commitActiveInlineCell(activeCellInTab);
                                            } else if (e.key === "Escape") {
                                              e.preventDefault();
                                              setActiveInlineCell(null);
                                            }
                                          }}
                                          className="min-w-[160px] flex-1 resize-y rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                        />
                                      ) : (
                                        <input
                                          autoFocus
                                          type="text"
                                          aria-label={`行内编辑 ${colName}`}
                                          value={activeCellInTab.isNull ? "" : activeCellInTab.value}
                                          placeholder={
                                            activeCellInTab.isNull ? "NULL（输入即赋值）" : ""
                                          }
                                          onFocus={(e) => e.currentTarget.select()}
                                          onChange={(e) =>
                                            setActiveInlineCell((cur) =>
                                              cur
                                                ? { ...cur, value: e.target.value, isNull: false }
                                                : cur,
                                            )
                                          }
                                          onBlur={() => commitActiveInlineCell(activeCellInTab)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              commitActiveInlineCell(activeCellInTab);
                                            } else if (e.key === "Escape") {
                                              e.preventDefault();
                                              setActiveInlineCell(null);
                                            } else if (e.key === "Tab") {
                                              e.preventDefault();
                                              moveTabColumn(e.shiftKey ? -1 : 1);
                                            }
                                          }}
                                          className="min-w-[96px] flex-1 rounded border border-accent/60 bg-panel px-2 py-0.5 font-mono text-xs text-slate-100 outline-none"
                                        />
                                      )}
                                      {!isBool && canNull && (
                                        <button
                                          type="button"
                                          title="切换为 NULL"
                                          onMouseDown={(e) => e.preventDefault()}
                                          onClick={() =>
                                            setActiveInlineCell((cur) =>
                                              cur ? { ...cur, isNull: !cur.isNull } : cur,
                                            )
                                          }
                                          className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] font-medium ${
                                            activeCellInTab.isNull
                                              ? "border-amber-500/50 bg-amber-500/20 text-amber-400"
                                              : "border-slate-700 bg-elevated text-slate-400 hover:text-slate-100"
                                          }`}
                                        >
                                          NULL
                                        </button>
                                      )}
                                    </div>
                                  </td>
                                );
                              }

                              return (
                                <td
                                  key={cIdx}
                                  onClick={(e) => {
                                    handleSelectTableRow(tab.id, rowKey, rIdx, e);
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    if (!isRowSelected) {
                                      handleSelectTableRow(tab.id, rowKey, rIdx);
                                    }
                                    setTableContextMenu({
                                      x: Math.min(e.clientX, window.innerWidth - 196),
                                      y: Math.min(e.clientY, window.innerHeight - 210),
                                      conn,
                                      tab,
                                      target: {
                                        kind: "existing",
                                        rowIndex: rIdx,
                                        colIndex: cIdx,
                                        colName,
                                        cellText: displayText,
                                        cellRaw: cell,
                                        meta,
                                        row,
                                        hasPending: hasRowPending,
                                      },
                                    });
                                  }}
                                  onDoubleClick={() => {
                                    if (!tab.isView && colName) {
                                      handleStartInlineEdit(tab, rIdx, cIdx, colName, cell, meta);
                                    }
                                  }}
                                  title={
                                    tab.isView
                                      ? `${displayText}（右键复制）`
                                      : isBinaryCell
                                        ? `${displayText}（二进制列，右键打开行菜单）`
                                        : isModified
                                          ? `已修改未提交：原值 "${origTextVal}" → "${displayText}"（双击继续修改，右键可撤销或删除）`
                                          : `${displayText}（单击选中行 · 双击直接修改 · 右键更多操作）`
                                  }
                                  className={`relative max-w-xs cursor-pointer truncate whitespace-nowrap border-b border-r border-slate-800/70 px-3 py-1.5 ${
                                    isModified
                                      ? "bg-amber-500/15 ring-1 ring-inset ring-amber-500/45"
                                      : ""
                                  }`}
                                >
                                  {isModified && (
                                    <span className="pointer-events-none absolute left-0 top-0 h-0 w-0 border-r-[6px] border-t-[6px] border-r-transparent border-t-amber-400" />
                                  )}
                                  {displayNull ? (
                                    <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] italic text-slate-500">
                                      NULL
                                    </span>
                                  ) : (
                                    <span
                                      className={
                                        isModified
                                          ? "font-medium text-amber-200"
                                          : "text-slate-100"
                                      }
                                    >
                                      {displayText}
                                    </span>
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-slate-500">
                  暂无可展示的数据
                </div>
              )}
            </div>

            {/* 底部状态与分页栏 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-elevated/30 px-4 py-1.5 text-[11px] text-slate-500">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="shrink-0">
                  {tab.result
                    ? `共 ${tab.result.rows.length} 行 · ${rowStart}-${rowEnd} · ${tab.result.elapsedMs} ms`
                    : "准备就绪"}
                </span>
                <span className="truncate font-mono text-[10px] text-slate-400" title={tab.lastSql}>
                  {tab.lastSql}
                </span>
                <button
                  type="button"
                  title="复制当前 SQL"
                  onClick={() => void handleCopyText(tab.lastSql, "当前 SQL")}
                  className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-panel hover:text-slate-100"
                >
                  <Copy className="h-3 w-3" />
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label="上一页"
                  disabled={tab.page <= 1 || tab.loading}
                  onClick={() => {
                    const next = { ...tab, page: Math.max(1, tab.page - 1) };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-6 rounded border border-slate-700 bg-panel px-2 py-0.5 text-center font-mono text-[11px] font-semibold text-slate-100">
                  {tab.page}
                </span>
                <button
                  type="button"
                  aria-label="下一页"
                  disabled={!hasMore || tab.loading}
                  onClick={() => {
                    const next = { ...tab, page: tab.page + 1 };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded border border-slate-700 bg-panel text-slate-300 hover:bg-elevated disabled:opacity-40"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <select
                  aria-label="每页条数"
                  value={tab.pageSize}
                  onChange={(e) => {
                    const size = Number(e.target.value);
                    const next = { ...tab, page: 1, pageSize: size };
                    updateTableTab(conn, tab.id, () => next);
                    void runTableQuery(conn, next);
                  }}
                  className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-[11px] text-slate-200 outline-none focus:border-accent"
                >
                  {[50, 100, 200, 500].map((size) => (
                    <option key={size} value={size}>
                      {size} / 页
                    </option>
                  ))}
                </select>
                <span className="ml-1">跳至</span>
                <input
                  type="number"
                  min={1}
                  aria-label="跳转页码"
                  value={jumpVal}
                  onChange={(e) =>
                    setJumpPageInput((prev) => ({ ...prev, [tab.id]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const target = Math.max(1, Number(jumpVal) || 1);
                      const next = { ...tab, page: target };
                      updateTableTab(conn, tab.id, () => next);
                      void runTableQuery(conn, next);
                    }
                  }}
                  className="w-12 rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-center font-mono text-[11px] text-slate-100 outline-none focus:border-accent"
                />
              </div>
            </div>
          </>
        )}

        {tab.viewMode === "structure" && (
          <div className="flex-1 overflow-auto p-4">
            {tab.loadingStructure ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
                <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                <span>正在读取表结构...</span>
              </div>
            ) : tab.structure && tab.structure.columns.length > 0 ? (
              <div className="overflow-hidden rounded-xl border border-slate-800">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-elevated/80 text-[11px] text-slate-300">
                    <tr>
                      <th className="w-10 border-b border-r border-slate-800 px-2.5 py-2 text-center">
                        #
                      </th>
                      <th className="border-b border-r border-slate-800 px-3 py-2">字段名</th>
                      <th className="border-b border-r border-slate-800 px-3 py-2">数据类型</th>
                      <th className="border-b border-r border-slate-800 px-3 py-2 text-center">
                        主键
                      </th>
                      <th className="border-b border-r border-slate-800 px-3 py-2 text-center">
                        允许 NULL
                      </th>
                      <th className="border-b border-r border-slate-800 px-3 py-2">默认值</th>
                      <th className="border-b border-r border-slate-800 px-3 py-2">附加属性</th>
                      <th className="border-b border-slate-800 px-3 py-2">注释</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono">
                    {tab.structure.columns.map((col, idx) => (
                      <tr key={col.name} className="border-b border-slate-800/70 hover:bg-elevated/35">
                        <td className="border-r border-slate-800/70 px-2.5 py-2 text-center text-[10px] text-slate-500">
                          {idx + 1}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 font-semibold text-slate-100">
                          {col.name}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 text-accent">
                          {col.dataType}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 text-center">
                          {col.isPrimaryKey ? (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-amber-400">
                              PK
                            </span>
                          ) : (
                            <span className="text-slate-600">-</span>
                          )}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 text-center font-sans text-[11px] text-slate-300">
                          {col.nullable ? "是" : "否"}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 text-slate-300">
                          {col.defaultValue ?? <span className="text-slate-600">NULL</span>}
                        </td>
                        <td className="border-r border-slate-800/70 px-3 py-2 text-slate-400">
                          {col.extra ?? "-"}
                        </td>
                        <td className="px-3 py-2 font-sans text-slate-400">
                          {col.comment ?? "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-slate-500">
                暂未获取到字段结构信息
              </div>
            )}
          </div>
        )}

        {tab.viewMode === "ddl" && (
          <div className="flex flex-1 flex-col overflow-hidden p-4">
            {tab.loadingStructure ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
                <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                <span>正在读取 DDL 定义...</span>
              </div>
            ) : tab.structure?.ddl ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-code">
                <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-3.5 py-2 text-xs text-slate-400">
                  <span className="font-mono">
                    {tab.database}.{tab.tableName} DDL
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyText(tab.structure!.ddl!, "建表 DDL")}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[11px] text-slate-200 hover:bg-elevated"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制 DDL</span>
                  </button>
                </div>
                <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-100">
                  {tab.structure.ddl}
                </pre>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-slate-500">
                当前表或数据库引擎未返回 DDL 定义
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左侧冷瓷底融合连接与对象树侧栏 */}
      <aside
        ref={sidebarAsideRef}
        style={{ width: sidebarWidth }}
        className="flex shrink-0 flex-col bg-canvas/55"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={connQuery}
              onChange={(e) => setConnQuery(e.target.value)}
              placeholder="搜索连接、表名或注释"
              className="w-full rounded-lg border border-slate-800 bg-panel py-1.5 pl-8 pr-2 text-xs text-slate-100 outline-none focus:border-accent"
            />
          </div>
          <button
            type="button"
            onClick={() => onOpenNewConnection("mysql")}
            className="inline-flex h-7.5 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建</span>
          </button>
        </div>

        <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-slate-500">
          <span>
            连接 · {dbConnections.length} · 已连接 {connectedCount}
          </span>
          {connection && connection.kind !== "redis" && openConns[connection.id] && (
            <button
              type="button"
              title="刷新对象树"
              disabled={testing}
              onClick={() => void loadSchemaForConn(connection, false)}
              className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <RefreshCw className={`h-3 w-3 ${testing ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3 text-xs">
          {dbConnections.length === 0 ? (
            <div className="mt-4 rounded-xl border border-dashed border-slate-800 bg-elevated/30 px-3 py-6 text-center text-[11px] text-slate-500">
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
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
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
                                <span className="text-[11px] tabular-nums text-slate-500">
                                  {count ?? (selected ? (redisKeysByConn[conn.id]?.length ?? 0) : 0)}
                                </span>
                              </button>
                            );
                          });
                        })()}
                      </div>
                    ) : (
                      renderSchemaTree(conn)
                    ))}
                </div>
              );
            })
          )}
        </div>
      </aside>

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
      {!connection ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-accent-border bg-accent-soft text-accent">
            <Database className="h-7 w-7" />
          </div>
          <h3 className="text-lg font-bold text-slate-100">数据库工作台</h3>
          <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-slate-400">
            {firstDbConn
              ? "双击左侧连接打开数据库，浏览库表结构与编写查询"
              : "新建连接，支持 MySQL、PostgreSQL、SQLite 与 Redis"}
          </p>

          {firstDbConn ? (
            <div className="mt-5 flex w-full max-w-sm items-center justify-between gap-3 rounded-xl border border-slate-800 bg-surface p-3.5 text-left shadow-sm">
              <div className="flex min-w-0 items-center gap-3">
                <ConnectionBrandIcon kind={firstDbConn.kind} size="md" accentColor={firstDbConn.color} />
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-slate-100">
                    {firstDbConn.name}
                  </div>
                  <div className="truncate font-mono text-xs text-slate-500">
                    {firstDbConn.host}
                    {firstDbConn.port > 0 ? `:${firstDbConn.port}` : ""}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void openConnection(firstDbConn)}
                className="shrink-0 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                打开 →
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onOpenNewConnection("mysql")}
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Plus className="h-4 w-4" />
              <span>新建连接</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {error && (
            <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
              {error}
            </div>
          )}

          {connection.kind === "redis" ? (
            /* ========================== Redis 工作台 ========================== */
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <ConnectionBrandIcon kind={connection.kind} size="xs" accentColor={connection.color} />
                  <span className="truncate text-xs font-bold text-slate-100">
                    {connection.name}
                  </span>
                  <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-slate-400">
                    REDIS
                  </span>
                  {testInfo?.ok && (
                    <span
                      title={testInfo.serverVersion}
                      className="max-w-36 shrink-0 truncate rounded-full border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-accent"
                    >
                      {formatCompactServerVersion(testInfo.serverVersion)} · {testInfo.elapsedMs} ms
                    </span>
                  )}
                  <select
                    aria-label="选择 Redis 逻辑库"
                    value={activeRedisDb}
                    onChange={(e) => void handleSwitchRedisDb(connection, Number(e.target.value))}
                    className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
                  >
                    {REDIS_DB_INDICES.map((idx) => {
                      const cnt = redisKeyspace[idx];
                      return (
                        <option key={idx} value={idx}>
                          db{idx}
                          {typeof cnt === "number" ? ` (${cnt})` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setRedisEditorError(null);
                      setRedisEditor({
                        mode: "create",
                        conn: connection,
                        dbIndex: activeRedisDb,
                        detail: null,
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>新增键</span>
                  </button>
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void openConnection(connection)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                  >
                    <PlugZap className="h-3.5 w-3.5" />
                    {testing ? "探测中..." : "测试连接"}
                  </button>
                  <button
                    type="button"
                    disabled={scanningRedis}
                    onClick={() =>
                      void handleScanRedisForConn(connection, activeRedisDb, {
                        refreshKeyspace: true,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scanningRedis ? "animate-spin" : ""}`} />
                    <span>刷新</span>
                  </button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-panel">
                  <div className="space-y-1.5 border-b border-slate-800 p-2.5">
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={redisPattern}
                        onChange={(e) => setRedisPattern(e.target.value)}
                        onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                        onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                        onKeyDown={(e) =>
                          e.key === "Enter" &&
                          !imeGateRef.current.isComposingOrRecent(e) &&
                          void handleScanRedisForConn(connection, activeRedisDb, {
                            refreshKeyspace: true,
                          })
                        }
                        placeholder="SCAN 模式，如 user:*"
                        className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
                      />
                      <button
                        type="button"
                        disabled={scanningRedis}
                        onClick={() =>
                          void handleScanRedisForConn(connection, activeRedisDb, {
                            refreshKeyspace: true,
                          })
                        }
                        className="rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent hover:brightness-95"
                      >
                        扫描
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span>共 {redisKeys.length} 个键</span>
                      <div
                        role="group"
                        aria-label="Redis 键列表视图切换"
                        className="inline-flex rounded-md border border-slate-800 bg-elevated/60 p-0.5"
                      >
                        <button
                          type="button"
                          title="按冒号命名空间分组展示"
                          onClick={() => setRedisDisplayMode("tree")}
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                            redisDisplayMode === "tree"
                              ? "bg-panel text-accent shadow-2xs"
                              : "text-slate-400 hover:text-slate-100"
                          }`}
                        >
                          <FolderTree className="h-3 w-3" />
                          <span>分组树</span>
                        </button>
                        <button
                          type="button"
                          title="平铺列表展示"
                          onClick={() => setRedisDisplayMode("flat")}
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                            redisDisplayMode === "flat"
                              ? "bg-panel text-accent shadow-2xs"
                              : "text-slate-400 hover:text-slate-100"
                          }`}
                        >
                          <List className="h-3 w-3" />
                          <span>列表</span>
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
                    {redisKeys.length === 0 ? (
                      <div className="space-y-2.5 p-4 text-center text-xs text-slate-500">
                        {scanningRedis ? (
                          <div className="inline-flex items-center gap-1.5 text-slate-400">
                            <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
                            <span>正在扫描 db{activeRedisDb} 键空间...</span>
                          </div>
                        ) : redisScanned || openConns[connection.id] ? (
                          <>
                            <div className="font-medium text-slate-300">
                              db{activeRedisDb} 当前暂无键（匹配 {redisPattern.trim() || "*"}）
                            </div>
                            {(() => {
                              const others = Object.entries(redisKeyspace)
                                .map(([idx, cnt]) => ({ idx: Number(idx), cnt }))
                                .filter((it) => it.idx !== activeRedisDb && it.cnt > 0)
                                .sort((a, b) => a.idx - b.idx);
                              if (others.length === 0) {
                                return (
                                  <div className="text-[11px] leading-relaxed text-slate-500">
                                    整个 Redis 实例当前无数据，可在下方输入{" "}
                                    <code className="rounded bg-elevated px-1 py-0.5 font-mono text-slate-300">
                                      SET demo hello
                                    </code>{" "}
                                    写入测试键，或通过上方下拉切换 db0–db15
                                  </div>
                                );
                              }
                              return (
                                <div className="space-y-1.5">
                                  <div className="text-[11px] text-slate-400">
                                    检测到其他逻辑库有数据，点击切换：
                                  </div>
                                  <div className="flex flex-wrap justify-center gap-1.5">
                                    {others.map((it) => (
                                      <button
                                        key={it.idx}
                                        type="button"
                                        onClick={() =>
                                          void handleSwitchRedisDb(connection, it.idx)
                                        }
                                        className="rounded-md border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-[11px] font-medium text-accent hover:brightness-95"
                                      >
                                        db{it.idx} ({it.cnt})
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              );
                            })()}
                          </>
                        ) : (
                          <div>双击连接或点击「扫描」浏览键空间</div>
                        )}
                      </div>
                    ) : redisDisplayMode === "tree" ? (
                      (() => {
                        const treeNodes = buildRedisKeyTree(redisKeys);
                        const renderNodes = (nodes: RedisTreeNode[], depth = 0) =>
                          nodes.map((node) => {
                            if (node.kind === "folder") {
                              const folderStateKey = `${connection.id}:${activeRedisDb}:${node.id}`;
                              const isExpanded = Boolean(expandedRedisFolders[folderStateKey]);
                              return (
                                <div key={node.id}>
                                  <button
                                    type="button"
                                    style={{ paddingLeft: `${8 + depth * 12}px` }}
                                    onClick={() =>
                                      setExpandedRedisFolders((prev) => ({
                                        ...prev,
                                        [folderStateKey]: !prev[folderStateKey],
                                      }))
                                    }
                                    className="flex w-full items-center justify-between gap-1.5 rounded-lg py-1.5 pr-2 text-left text-xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5">
                                      {isExpanded ? (
                                        <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                                      ) : (
                                        <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                                      )}
                                      {isExpanded ? (
                                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                                      ) : (
                                        <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                                      )}
                                      <span className="truncate font-mono font-medium">
                                        {node.label}
                                      </span>
                                    </span>
                                    <span className="shrink-0 rounded-full bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                                      {node.keyCount}
                                    </span>
                                  </button>
                                  {isExpanded && (
                                    <div className="space-y-0.5">
                                      {renderNodes(node.children, depth + 1)}
                                    </div>
                                  )}
                                </div>
                              );
                            }
                            const item = node.entry;
                            return (
                              <button
                                key={item.key}
                                type="button"
                                style={{ paddingLeft: `${10 + depth * 12}px` }}
                                title={item.key}
                                onClick={() => void handleSelectRedisKey(item.key)}
                                className={`flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition ${
                                  selectedRedisKey?.key === item.key
                                    ? "bg-accent-soft font-medium text-accent"
                                    : "text-slate-300 hover:bg-elevated"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <Key className="h-3 w-3 shrink-0 opacity-70" />
                                  <span className="truncate font-mono">{node.label}</span>
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                                    REDIS_TYPE_BADGE[item.keyType] ?? "bg-elevated text-slate-400"
                                  }`}
                                >
                                  {item.keyType}
                                </span>
                              </button>
                            );
                          });
                        return renderNodes(treeNodes);
                      })()
                    ) : (
                      redisKeys.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => void handleSelectRedisKey(item.key)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                            selectedRedisKey?.key === item.key
                              ? "bg-accent-soft font-medium text-accent"
                              : "text-slate-300 hover:bg-elevated"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Key className="h-3 w-3 shrink-0 opacity-70" />
                            <span className="truncate font-mono">{item.key}</span>
                          </span>
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                              REDIS_TYPE_BADGE[item.keyType] ?? "bg-elevated text-slate-400"
                            }`}
                          >
                            {item.keyType}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </div>

                <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas/50">
                  <div className="flex-1 overflow-auto p-4">
                    {selectedRedisKey ? (
                      (() => {
                        const hasDecoded =
                          selectedRedisKey.decodedValue !== undefined &&
                          selectedRedisKey.decodedValue !== null;
                        const hasHex = Boolean(selectedRedisKey.hexDump);
                        const effectiveMode: "decoded" | "text" | "hex" =
                          redisViewMode === "decoded" && hasDecoded
                            ? "decoded"
                            : redisViewMode === "hex" && hasHex
                              ? "hex"
                              : "text";

                        const formatBadge =
                          selectedRedisKey.valueFormat === "java_serialized"
                            ? {
                                label: "Java 序列化",
                                cls: "bg-purple-500/15 text-purple-300 border border-purple-500/30",
                              }
                            : selectedRedisKey.valueFormat === "json"
                              ? {
                                  label: "JSON",
                                  cls: "bg-sky-500/15 text-sky-400 border border-sky-500/30",
                                }
                              : selectedRedisKey.valueFormat === "binary"
                                ? {
                                    label: "二进制",
                                    cls: "bg-amber-500/15 text-amber-400 border border-amber-500/30",
                                  }
                                : null;

                        const renderDisplayText = (): string => {
                          if (effectiveMode === "hex" && selectedRedisKey.hexDump) {
                            return selectedRedisKey.hexDump;
                          }
                          if (effectiveMode === "decoded" && hasDecoded) {
                            return typeof selectedRedisKey.decodedValue === "string"
                              ? selectedRedisKey.decodedValue
                              : JSON.stringify(selectedRedisKey.decodedValue, null, 2);
                          }
                          return typeof selectedRedisKey.value === "string"
                            ? selectedRedisKey.value
                            : JSON.stringify(selectedRedisKey.value, null, 2);
                        };
                        const displayText = renderDisplayText();

                        return (
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-surface px-3.5 py-2.5 text-xs">
                              <span className="font-mono font-semibold text-slate-100">
                                {selectedRedisKey.key}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                                  REDIS_TYPE_BADGE[selectedRedisKey.keyType] ??
                                  "bg-elevated text-slate-400"
                                }`}
                              >
                                {selectedRedisKey.keyType}
                              </span>
                              {formatBadge && (
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${formatBadge.cls}`}
                                >
                                  {formatBadge.label}
                                </span>
                              )}

                              <div className="ml-auto flex flex-wrap items-center gap-2">
                                {(hasDecoded || hasHex) && (
                                  <div
                                    role="group"
                                    aria-label="Redis 键值视图切换"
                                    className="inline-flex rounded-lg border border-slate-800 bg-elevated/70 p-0.5 text-[11px]"
                                  >
                                    {hasDecoded && (
                                      <button
                                        type="button"
                                        onClick={() => setRedisViewMode("decoded")}
                                        className={`rounded-md px-2 py-0.5 font-medium transition ${
                                          effectiveMode === "decoded"
                                            ? "bg-panel font-semibold text-accent shadow-2xs"
                                            : "text-slate-400 hover:text-slate-100"
                                        }`}
                                      >
                                        {selectedRedisKey.valueFormat === "json"
                                          ? "JSON 格式化"
                                          : "自动解码"}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => setRedisViewMode("text")}
                                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                                        effectiveMode === "text"
                                          ? "bg-panel font-semibold text-accent shadow-2xs"
                                          : "text-slate-400 hover:text-slate-100"
                                      }`}
                                    >
                                      原始文本
                                    </button>
                                    {hasHex && (
                                      <button
                                        type="button"
                                        onClick={() => setRedisViewMode("hex")}
                                        className={`rounded-md px-2 py-0.5 font-medium transition ${
                                          effectiveMode === "hex"
                                            ? "bg-panel font-semibold text-accent shadow-2xs"
                                            : "text-slate-400 hover:text-slate-100"
                                        }`}
                                      >
                                        Hex
                                      </button>
                                    )}
                                  </div>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleCopyText(displayText, "键值内容")}
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[11px] text-slate-300 hover:bg-elevated hover:text-slate-100"
                                >
                                  <Copy className="h-3 w-3" />
                                  <span>复制</span>
                                </button>
                                {["string", "hash", "list", "set", "zset"].includes(
                                  selectedRedisKey.keyType.toLowerCase(),
                                ) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRedisEditorError(null);
                                      setRedisEditor({
                                        mode: "edit",
                                        conn: connection,
                                        dbIndex: activeRedisDb,
                                        detail: selectedRedisKey,
                                      });
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[11px] text-slate-300 hover:bg-elevated hover:text-slate-100"
                                  >
                                    <Pencil className="h-3 w-3" />
                                    <span>编辑</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleDeleteRedisKey(
                                      connection,
                                      activeRedisDb,
                                      selectedRedisKey.key,
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-[11px] text-red-400 hover:bg-red-500/20"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  <span>删除</span>
                                </button>
                                <span className="font-mono text-[11px] text-slate-500">
                                  TTL：
                                  {selectedRedisKey.ttlSecs === -1
                                    ? "永不过期"
                                    : `${selectedRedisKey.ttlSecs} s`}
                                </span>
                              </div>
                            </div>
                            <pre className="overflow-auto rounded-xl border border-slate-800 bg-panel p-4 font-mono text-xs leading-relaxed text-slate-100">
                              {displayText}
                            </pre>
                          </div>
                        );
                      })()
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-xs text-slate-500">
                        <div>
                          在左侧选择一个键查看详情，或在下方输入 Redis 命令（当前库：
                          <span className="font-mono font-semibold text-slate-300">
                            db{activeRedisDb}
                          </span>
                          ）
                        </div>
                        <div className="flex flex-wrap justify-center gap-1.5">
                          {["INFO keyspace", "DBSIZE", "INFO memory", "INFO server"].map((cmd) => (
                            <button
                              key={cmd}
                              type="button"
                              disabled={runningRedisCmd}
                              onClick={() => void handleRunRedisCmd(cmd)}
                              className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1 font-mono text-[11px] text-slate-300 transition hover:border-accent-border hover:text-accent disabled:opacity-50"
                            >
                              {cmd}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="shrink-0 border-t border-slate-800 bg-panel p-3">
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <TerminalSquare className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-accent" />
                        <input
                          type="text"
                          value={redisCmd}
                          onChange={(e) => setRedisCmd(e.target.value)}
                          onKeyDown={(e) => e.key === "Enter" && void handleRunRedisCmd()}
                          placeholder="输入 Redis 命令，如 GET user:1 或 SET k v EX 60"
                          className="w-full rounded-lg border border-slate-700 bg-code py-1.5 pl-8 pr-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={runningRedisCmd}
                        onClick={() => void handleRunRedisCmd()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        {runningRedisCmd ? "执行中..." : "执行"}
                      </button>
                    </div>
                    {redisCmdResult && (
                      <pre className="mt-2 max-h-36 overflow-auto rounded-xl border border-slate-800 bg-code p-2.5 font-mono text-[11px] text-accent">
                        {`[${redisCmdResult.elapsedMs} ms]\n${
                          typeof redisCmdResult.output === "string"
                            ? redisCmdResult.output
                            : JSON.stringify(redisCmdResult.output, null, 2)
                        }`}
                      </pre>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* ===================== SQL 查询与表查看器多标签工作台 ===================== */
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* 第 1 层：多标签页栏（查询 / 表查看器） + 连接上下文 */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-elevated/40 px-2">
                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pt-1.5">
                  {currentTabs.map((tab) => {
                    const active = tab.id === activeTab?.id;
                    return (
                      <div
                        key={tab.id}
                        onClick={() =>
                          setActiveTabByConn((prev) => ({ ...prev, [connection.id]: tab.id }))
                        }
                        className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-3 py-1.5 text-xs transition ${
                          active
                            ? "border-slate-800 bg-panel font-semibold text-accent"
                            : "border-transparent text-slate-500 hover:bg-panel/60 hover:text-slate-200"
                        }`}
                      >
                        {tab.kind === "table" ? (
                          <Table2 className="h-3 w-3 shrink-0 text-accent" />
                        ) : (
                          <Code2 className="h-3 w-3 shrink-0" />
                        )}
                        <span className="max-w-36 truncate font-mono">{tab.title}</span>
                        {currentTabs.length > 1 && (
                          <button
                            type="button"
                            aria-label={`关闭标签 ${tab.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCloseTab(tab.id);
                            }}
                            className="rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    title="新建查询标签"
                    onClick={() => handleNewQueryTab()}
                    className="mb-1 ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-panel hover:text-accent"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex shrink-0 items-center gap-1.5 py-1 pr-1 text-[11px]">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    title={testInfo?.ok ? "已连接" : "未连接"}
                    style={{
                      backgroundColor: testInfo?.ok ? "#10B981" : "#94A3B8",
                    }}
                  />
                  <span className="hidden max-w-28 truncate font-semibold text-slate-200 md:inline">
                    {connection.name}
                  </span>
                  {testInfo?.ok && (
                    <span
                      title={testInfo.serverVersion}
                      className="max-w-28 shrink-0 truncate rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent"
                    >
                      {formatCompactServerVersion(testInfo.serverVersion)}
                    </span>
                  )}
                  {(connection.kind === "mysql" ||
                    connection.kind === "mariadb" ||
                    connection.kind === "postgres") &&
                    (currentSchema && currentSchema.databases.length > 0 ? (
                      <select
                        value={activeDatabase}
                        onChange={(e) =>
                          setActiveDbByConn((prev) => ({
                            ...prev,
                            [connection.id]: e.target.value,
                          }))
                        }
                        aria-label="选择当前数据库"
                        className="max-w-36 truncate rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
                      >
                        <option value="">默认库</option>
                        {currentSchema.databases.map((d) => (
                          <option key={d.name} value={d.name}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={activeDatabase}
                        onChange={(e) =>
                          setActiveDbByConn((prev) => ({
                            ...prev,
                            [connection.id]: e.target.value,
                          }))
                        }
                        placeholder="当前库名"
                        className="w-24 rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
                      />
                    ))}
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void openConnection(connection)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[11px] font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
                  >
                    <PlugZap className="h-3 w-3" />
                    {testing ? "探测中..." : "测试连接"}
                  </button>
                </div>
              </div>

              {activeTab?.kind === "table" ? (
                renderTableViewer(connection, activeTab)
              ) : (
                <>
                  {/* 第 2 层：紧凑单一主操作工具栏 */}
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-panel px-3 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={runningSql}
                        onClick={() => void handleRunSql()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                      >
                        <Play className="h-3 w-3 fill-current" />
                        {runningSql ? "执行中..." : "执行 SQL"}
                      </button>

                      {runningSql && (
                        <button
                          type="button"
                          title="中断当前正在执行的慢查询"
                          onClick={() => {
                            const qid = activeQueryIdRef.current;
                            if (qid) {
                              void oxiBridge.dbCancelQuery(qid).then((ok) => {
                                onNotify(ok ? "已下发查询中断请求" : "当前查询即将完成");
                              });
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-400 hover:bg-red-500/25"
                        >
                          <Square className="h-3 w-3 fill-current" />
                          <span>停止</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={aiConverting}
                        onClick={() => void handleAiConvertSql()}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                      >
                        <Sparkles className="h-3.5 w-3.5 text-accent" />
                        {aiConverting ? "生成中..." : "AI 生成 SQL"}
                      </button>

                      <button
                        type="button"
                        title="流式导入本地 .sql 脚本文件"
                        onClick={() =>
                          setSqlIoModal({
                            mode: "import",
                            conn: connection,
                            database: activeDatabase,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated hover:text-slate-100"
                      >
                        <Upload className="h-3.5 w-3.5 text-slate-400" />
                        <span>导入 SQL</span>
                      </button>

                      <button
                        type="button"
                        title="导出当前库或选定表为 .sql 转储文件"
                        onClick={() =>
                          setSqlIoModal({
                            mode: "dump",
                            conn: connection,
                            database: activeDatabase,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated hover:text-slate-100"
                      >
                        <Download className="h-3.5 w-3.5 text-slate-400" />
                        <span>导出 SQL</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          updateActiveSql(
                            simpleFormatSql(
                              sqlText,
                              dbPrefs.formatKeywordCase,
                              dbPrefs.indentSpaces,
                            ),
                          )
                        }
                        className="rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        格式化
                      </button>

                      <button
                        type="button"
                        onClick={() => updateActiveSql("")}
                        className="rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        清空
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setSqlHistoryQuery("");
                          setSqlHistoryOpen(true);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100"
                      >
                        <History className="h-3.5 w-3.5 text-slate-400" />
                        <span>历史</span>
                        {sqlHistoryList.length > 0 && (
                          <span className="rounded-full bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                            {sqlHistoryList.length}
                          </span>
                        )}
                      </button>
                    </div>

                    <span className="hidden items-center gap-1 text-[11px] text-slate-500 sm:inline-flex">
                      <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                        Ctrl+Enter
                      </kbd>
                      <span>执行选中或全文</span>
                    </span>
                  </div>

                  {/* IDE 风格带行号槽、当前行高亮与自动补全编辑器区 */}
                  <div
                    ref={editorBoxRef}
                    style={{ height: editorHeight }}
                    className="relative flex shrink-0 overflow-hidden bg-code"
                  >
                    {dbPrefs.showLineNumbers && (
                      <div
                        ref={gutterRef}
                        aria-hidden="true"
                        style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.6 }}
                        className="w-10 shrink-0 select-none overflow-hidden border-r border-slate-800/80 bg-elevated/45 py-2.5 pr-2 text-right font-mono text-slate-500"
                      >
                        {Array.from({ length: Math.max(1, sqlText.split("\n").length) }, (_, idx) => (
                          <div
                            key={idx}
                            className={
                              dbPrefs.highlightCurrentLine && idx === cursorLine
                                ? "font-semibold text-accent"
                                : ""
                            }
                          >
                            {idx + 1}
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="relative flex-1 overflow-hidden">
                      {dbPrefs.highlightCurrentLine && (
                        <div
                          aria-hidden="true"
                          style={{
                            top: `${10 + cursorLine * dbPrefs.fontSize * 1.6 - editorScrollTop}px`,
                            height: `${dbPrefs.fontSize * 1.6}px`,
                          }}
                          className="pointer-events-none absolute inset-x-0 bg-accent-soft/45"
                        />
                      )}
                      <textarea
                        ref={sqlInputRef}
                        value={sqlText}
                        onScroll={(e) => {
                          setEditorScrollTop(e.currentTarget.scrollTop);
                          if (gutterRef.current) {
                            gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                          }
                        }}
                        onClick={(e) => {
                          const pos = e.currentTarget.selectionStart ?? 0;
                          setCursorPos(pos);
                          setCursorLine(sqlText.slice(0, pos).split("\n").length - 1);
                        }}
                        onKeyUp={(e) => {
                          const pos = e.currentTarget.selectionStart ?? 0;
                          setCursorPos(pos);
                          setCursorLine(sqlText.slice(0, pos).split("\n").length - 1);
                        }}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          const pos = e.target.selectionStart ?? nextVal.length;
                          updateActiveSql(nextVal);
                          setCursorPos(pos);
                          setCursorLine(nextVal.slice(0, pos).split("\n").length - 1);
                          setSuggestDismissed(false);
                        }}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            void handleRunSql();
                          } else if ((e.ctrlKey || e.metaKey) && e.key === " ") {
                            e.preventDefault();
                            setManualSuggestOpen(true);
                            setSuggestDismissed(false);
                          } else if (
                            e.key === "Escape" &&
                            (completionInfo.items.length > 0 || manualSuggestOpen)
                          ) {
                            e.preventDefault();
                            setManualSuggestOpen(false);
                            setSuggestDismissed(true);
                          } else if (e.key === "Tab" && completionInfo.items.length > 0) {
                            e.preventDefault();
                            applyCompletion(completionInfo.items[0]);
                          }
                        }}
                        style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.6 }}
                        placeholder="输入 SQL 语句，或输入中文需求后点击「AI 生成 SQL」；写操作与生产变更将自动触发风控弹窗..."
                        className={`relative z-10 h-full w-full resize-none bg-transparent px-3.5 py-2.5 font-mono text-slate-100 outline-none placeholder:font-sans placeholder:text-xs placeholder:text-slate-500 ${
                          dbPrefs.wordWrap ? "whitespace-pre-wrap" : "overflow-x-auto whitespace-pre"
                        }`}
                      />

                      {completionInfo.items.length > 0 && (
                        <div
                          role="listbox"
                          aria-label="SQL 自动补全建议"
                          className="absolute bottom-2 left-3 z-20 flex flex-wrap items-center gap-1 rounded-lg border border-slate-700 bg-surface px-2 py-1 shadow-lg"
                        >
                          <span className="mr-1 text-[10px] text-slate-500">Tab 补全：</span>
                          {completionInfo.items.map((item) => (
                            <button
                              key={item}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applyCompletion(item);
                              }}
                              className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[11px] text-slate-200 hover:bg-accent-soft hover:text-accent"
                            >
                              {item}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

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

                  {/* 查询结果表格 / 执行摘要区 */}
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
                    {queryResult ? (
                      <>
                        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-elevated/40 px-4 py-1.5 text-[11px] text-slate-400">
                          <span className="inline-flex items-center gap-2">
                            <Table2 className="h-3.5 w-3.5 text-accent" />
                            <span>
                              {queryResult.message} · 耗时 {queryResult.elapsedMs} ms
                              {queryResult.affectedRows > 0
                                ? ` · 影响 ${queryResult.affectedRows} 行`
                                : ""}
                            </span>
                          </span>
                          {queryResult.columns.length > 0 && (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => exportResultCsv(queryResult, "oxihelm_query")}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-elevated"
                              >
                                <Download className="h-3 w-3" />
                                CSV
                              </button>
                              <button
                                type="button"
                                onClick={() => exportResultJson(queryResult, "oxihelm_query")}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-elevated"
                              >
                                <Download className="h-3 w-3" />
                                JSON
                              </button>
                            </div>
                          )}
                        </div>

                        {queryResult.columns.length === 0 ? (
                          <div className="p-4">
                            <div className="overflow-hidden rounded-xl border border-slate-800">
                              <table className="w-full text-left text-xs">
                                <thead className="border-b border-slate-800 bg-elevated/60 text-slate-500">
                                  <tr>
                                    <th className="px-4 py-2 font-medium">执行状态</th>
                                    <th className="px-4 py-2 font-medium">影响行数</th>
                                    <th className="px-4 py-2 font-medium">耗时</th>
                                    <th className="px-4 py-2 font-medium">返回信息</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr className="bg-panel">
                                    <td className="px-4 py-3">
                                      <span className="rounded-full border border-accent-border bg-accent-soft px-2.5 py-0.5 text-[11px] font-semibold text-accent">
                                        执行成功
                                      </span>
                                    </td>
                                    <td className="px-4 py-3 font-mono font-semibold text-slate-100">
                                      {queryResult.affectedRows}
                                    </td>
                                    <td className="px-4 py-3 font-mono text-slate-400">
                                      {queryResult.elapsedMs} ms
                                    </td>
                                    <td className="px-4 py-3 text-slate-200">
                                      {queryResult.message}
                                    </td>
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ) : (
                          <div className="flex-1 overflow-auto">
                            <table className="w-full border-collapse text-left font-mono text-xs">
                              <thead className="sticky top-0 bg-elevated/85 text-[11px] text-slate-200">
                                <tr>
                                  <th className="w-10 border-b border-r border-slate-800 px-2.5 py-2 text-center text-slate-500">
                                    #
                                  </th>
                                  {queryResult.columns.map((col, colIdx) => {
                                    const colType = inferColumnType(queryResult.rows, colIdx);
                                    return (
                                      <th
                                        key={col}
                                        title={`${col} (${colType})`}
                                        className="whitespace-nowrap border-b border-r border-slate-800 px-3 py-2 font-semibold"
                                      >
                                        <span className="inline-flex items-center gap-1.5">
                                          <span>{col}</span>
                                          {dbPrefs.showColumnTypes && (
                                            <span className="rounded bg-panel px-1 py-0.5 text-[9px] font-normal text-slate-500">
                                              {colType}
                                            </span>
                                          )}
                                        </span>
                                      </th>
                                    );
                                  })}
                                </tr>
                              </thead>
                              <tbody>
                                {queryResult.rows.map((row, rIdx) => (
                                  <tr
                                    key={rIdx}
                                    className="border-b border-slate-800/70 transition hover:bg-accent-soft/35"
                                  >
                                    <td className="border-r border-slate-800/70 bg-elevated/30 px-2 py-1.5 text-center text-[10px] text-slate-500">
                                      {rIdx + 1}
                                    </td>
                                    {row.map((cell, cIdx) => {
                                      const isNull = cell === null || cell === undefined;
                                      return (
                                        <td
                                          key={cIdx}
                                          className="max-w-xs truncate whitespace-nowrap border-r border-slate-800/70 px-3 py-1.5"
                                          title={isNull ? "NULL" : formatCellValue(cell)}
                                        >
                                          {isNull ? (
                                            <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] italic text-slate-500">
                                              NULL
                                            </span>
                                          ) : (
                                            <span className="text-slate-100">
                                              {formatCellValue(cell)}
                                            </span>
                                          )}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
                        执行查询后，结果将显示在这里（上限 500 行）
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {tableContextMenu && (
        <div
          role="menu"
          style={{ left: tableContextMenu.x, top: tableContextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-48 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
        >
          {tableContextMenu.target.kind === "insert" ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { tab, target } = tableContextMenu;
                setTableContextMenu(null);
                if (target.kind === "insert") {
                  handleRemovePendingInsertRow(tab.id, target.tempId);
                }
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              <span>移除此新增行</span>
            </button>
          ) : (
            (() => {
              const { conn, tab, target } = tableContextMenu;
              const curSelected = selectedRowKeysByTab[tab.id] ?? [];
              const targetKey = `row:${target.rowIndex}`;
              const deleteKeys =
                curSelected.length > 1 && curSelected.includes(targetKey)
                  ? curSelected
                  : [targetKey];
              const isBin =
                isBinaryPlaceholder(target.cellRaw) || isBinarySqlType(target.meta?.dataType);
              return (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTableContextMenu(null);
                      void handleCopyText(target.cellText, "单元格内容");
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
                  >
                    <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span>复制单元格内容</span>
                  </button>
                  {!tab.isView && !isBin && target.colName && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setTableContextMenu(null);
                        handleStartInlineEdit(
                          tab,
                          target.rowIndex,
                          target.colIndex,
                          target.colName,
                          target.cellRaw,
                          target.meta,
                        );
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
                    >
                      <Pencil className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span>编辑此单元格</span>
                    </button>
                  )}
                  {!tab.isView && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setTableContextMenu(null);
                        void handleOpenEditRow(conn, tab, target.row, target.colName);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
                    >
                      <Table2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span>表单编辑整行</span>
                    </button>
                  )}
                  {!tab.isView && target.hasPending && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setTableContextMenu(null);
                        handleDiscardPendingEdits(tab.id, target.rowIndex);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-amber-400 hover:bg-amber-500/15"
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                      <span>撤销本行修改</span>
                    </button>
                  )}
                  {!tab.isView && (
                    <>
                      <div className="my-1 border-t border-slate-800" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setTableContextMenu(null);
                          void handleDeleteRowSelection(conn, tab, deleteKeys);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-red-500/15"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          {deleteKeys.length > 1
                            ? `删除选中的 ${deleteKeys.length} 行`
                            : "删除此行"}
                        </span>
                      </button>
                    </>
                  )}
                </>
              );
            })()
          )}
        </div>
      )}

      {sqlHistoryOpen && connection && (
        <ModalBackdrop
          onClose={() => setSqlHistoryOpen(false)}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="SQL 查询历史"
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-[700px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-accent" />
                <h3 className="text-sm font-bold text-slate-100">
                  SQL 查询历史 · {connection.name}
                </h3>
                <span className="rounded-full bg-elevated px-2 py-0.5 font-mono text-[10px] text-slate-400">
                  {sqlHistoryList.length} 条
                </span>
              </div>
              <div className="flex items-center gap-2">
                {sqlHistoryList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSqlHistoryList(clearSqlHistory(connection.id))}
                    className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[11px] font-medium text-red-400 hover:bg-red-500/20"
                  >
                    清空历史
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭查询历史"
                  onClick={() => setSqlHistoryOpen(false)}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="border-b border-slate-800 bg-elevated/25 px-5 py-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={sqlHistoryQuery}
                  onChange={(e) => setSqlHistoryQuery(e.target.value)}
                  placeholder="按 SQL 关键字或库名搜索历史记录..."
                  className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-8 pr-3 text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-5 py-3">
              {(() => {
                const q = sqlHistoryQuery.trim().toLowerCase();
                const filtered = q
                  ? sqlHistoryList.filter(
                      (item) =>
                        item.sql.toLowerCase().includes(q) ||
                        item.database.toLowerCase().includes(q),
                    )
                  : sqlHistoryList;
                if (filtered.length === 0) {
                  return (
                    <div className="py-12 text-center text-xs text-slate-500">
                      {q ? "没有匹配的 SQL 历史记录" : "当前连接暂无执行历史"}
                    </div>
                  );
                }
                return filtered.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl border border-slate-800 bg-panel p-3 text-xs"
                  >
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            item.ok
                              ? "bg-emerald-500/15 text-emerald-400"
                              : "bg-red-500/15 text-red-400"
                          }`}
                        >
                          {item.ok ? "成功" : "失败"}
                        </span>
                        {item.database && (
                          <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                            {item.database}
                          </span>
                        )}
                        <span className="font-mono text-slate-500">{item.elapsedMs} ms</span>
                        {item.ok && (
                          <span className="text-slate-500">
                            {item.rowCount > 0
                              ? `${item.rowCount} 行`
                              : `影响 ${item.affectedRows} 行`}
                          </span>
                        )}
                        <span className="text-slate-500">
                          {new Date(item.executedAt).toLocaleString()}
                        </span>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            if (activeTab?.kind === "query") {
                              updateActiveSql(item.sql);
                            } else {
                              handleNewQueryTab(item.sql);
                            }
                            setSqlHistoryOpen(false);
                          }}
                          className="rounded-md border border-accent-border bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:brightness-95"
                        >
                          填入编辑器
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            handleNewQueryTab(item.sql);
                            setSqlHistoryOpen(false);
                          }}
                          className="rounded-md border border-slate-700 bg-surface px-2 py-0.5 text-[11px] text-slate-300 hover:bg-elevated"
                        >
                          新标签
                        </button>
                        <button
                          type="button"
                          aria-label="删除历史项"
                          onClick={() =>
                            setSqlHistoryList(deleteSqlHistoryItem(connection.id, item.id))
                          }
                          className="rounded p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-elevated/40 p-2 font-mono text-[11px] text-slate-200">
                      {item.sql}
                    </pre>
                    {item.errorMsg && (
                      <div className="mt-1 text-[11px] text-red-400">{item.errorMsg}</div>
                    )}
                  </div>
                ));
              })()}
            </div>
          </div>
        </ModalBackdrop>
      )}

      {sqlIoModal && (
        <SqlIoModal
          mode={sqlIoModal.mode}
          connection={sqlIoModal.conn}
          database={sqlIoModal.database}
          availableTables={
            (schemasByConn[sqlIoModal.conn.id]?.databases.find(
              (d) => d.name === (sqlIoModal.database || "main"),
            )?.tables ?? [])
              .filter((t) => t.tableType.toUpperCase() === "TABLE")
              .map((t) => t.name)
          }
          initialTables={sqlIoModal.initialTables}
          onClose={() => setSqlIoModal(null)}
          onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
          onSuccess={(msg, refresh) => {
            onNotify(msg);
            if (refresh) {
              void loadSchemaForConn(sqlIoModal.conn, false);
            }
          }}
        />
      )}

      {redisEditor && (
        <RedisKeyEditorModal
          mode={redisEditor.mode}
          dbIndex={redisEditor.dbIndex}
          initialDetail={redisEditor.detail}
          submitting={redisEditorSubmitting}
          error={redisEditorError}
          onClose={() => {
            if (!redisEditorSubmitting) {
              setRedisEditor(null);
              setRedisEditorError(null);
            }
          }}
          onSubmit={(payload) => void handleSubmitRedisKeyEditor(payload)}
        />
      )}

      {rowEditor && (
        <TableRowEditorModal
          mode={rowEditor.mode}
          connection={rowEditor.conn}
          database={rowEditor.database}
          tableName={rowEditor.tableName}
          columns={rowEditor.columns}
          colMetaMap={rowEditor.colMetaMap}
          originalRow={rowEditor.originalRow}
          originalColumns={rowEditor.originalColumns}
          structure={rowEditor.structure}
          focusColumn={rowEditor.focusColumn}
          submitting={rowEditorSubmitting}
          error={rowEditorError}
          onClose={() => {
            if (!rowEditorSubmitting) {
              setRowEditor(null);
              setRowEditorError(null);
            }
          }}
          onSubmit={(sql) => void handleSubmitRowEditor(sql)}
          onCopySql={(sql) => void handleCopyText(sql, "预览 SQL")}
        />
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消拦截操作");
          }}
          onConfirm={(phrase) => {
            const action = pendingRisk.run;
            setPendingRisk(null);
            void action(phrase);
          }}
        />
      )}
    </div>
  );
}
