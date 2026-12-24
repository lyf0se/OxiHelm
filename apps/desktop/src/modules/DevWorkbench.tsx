import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  Eye,
  Hash,
  Key,
  Pencil,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Table2,
  TerminalSquare,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import { oxiBridge } from "../lib/bridge";
import { startPanelResizeDrag } from "../lib/resizeDrag";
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

/** 按数据库方言安全引用表标识符（内部引号翻倍转义）。 */
function quoteTableIdent(kind: ConnectionKind, database: string, tableName: string): string {
  if (kind === "mysql" || kind === "mariadb") {
    const qDb = `\`${database.replace(/`/g, "``")}\``;
    const qTbl = `\`${tableName.replace(/`/g, "``")}\``;
    return database.trim() ? `${qDb}.${qTbl}` : qTbl;
  }
  if (kind === "postgres") {
    return tableName
      .split(".")
      .map((seg) => `"${seg.replace(/"/g, '""')}"`)
      .join(".");
  }
  return `"${tableName.replace(/"/g, '""')}"`;
}

/** 按数据库方言安全引用单个列名。 */
function quoteColumnIdent(kind: ConnectionKind, col: string): string {
  if (kind === "mysql" || kind === "mariadb") return `\`${col.replace(/`/g, "``")}\``;
  return `"${col.replace(/"/g, '""')}"`;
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

  // Redis 状态
  const [redisPattern, setRedisPattern] = useState("*");
  const [redisKeys, setRedisKeys] = useState<RedisKeyEntry[]>([]);
  const [scanningRedis, setScanningRedis] = useState(false);
  const [selectedRedisKey, setSelectedRedisKey] = useState<RedisKeyDetail | null>(null);
  const [redisCmd, setRedisCmd] = useState("INFO server");
  const [runningRedisCmd, setRunningRedisCmd] = useState(false);
  const [redisCmdResult, setRedisCmdResult] = useState<RedisCommandResult | null>(null);

  // 风控确认弹窗状态
  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (confirmPhrase?: string) => Promise<void>;
  } | null>(null);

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

  // 切换连接时清空顶部报错并同步 Redis 预览状态
  useEffect(() => {
    setError(null);
    setRedisKeys([]);
    setSelectedRedisKey(null);
    setRedisCmdResult(null);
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

  const handleScanRedisForConn = useCallback(
    async (conn: ConnectionSummary) => {
      if (conn.kind !== "redis") return;
      setScanningRedis(true);
      setError(null);
      try {
        const entries = await oxiBridge.redisScanKeys({
          connectionId: conn.id,
          pattern: redisPattern,
          count: 100,
        });
        setRedisKeys(entries);
        onNotify(`扫描到 ${entries.length} 个 Redis 键`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setScanningRedis(false);
      }
    },
    [redisPattern, onNotify],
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
          await handleScanRedisForConn(conn);
        } else {
          await loadSchemaForConn(conn, true);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setConnectingConns((prev) => ({ ...prev, [conn.id]: false }));
      }
    },
    [onSelectConnection, handleScanRedisForConn, loadSchemaForConn, onNotify],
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
      if (conn.kind === "redis" && conn.id === selectedConnId) {
        setRedisKeys([]);
        setSelectedRedisKey(null);
      }
      onNotify(`已关闭连接「${conn.name}」`);
    },
    [selectedConnId, onNotify],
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
    try {
      const res = await oxiBridge.dbExecuteQuery({
        connectionId: conn.id,
        database: dbName.trim() || null,
        sql: targetSql,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      setQueryResultByConn((prev) => ({ ...prev, [conn.id]: res }));
      onNotify(`${res.message}（${res.elapsedMs} ms）`);
      if (confirmed) {
        await loadSchemaForConn(conn, false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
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
      } catch (err) {
        updateTableTab(conn, tabId, (t) => ({ ...t, loadingStructure: false }));
        onNotify(`加载表结构失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [updateTableTab, onNotify],
  );

  const openTableViewer = useCallback(
    (conn: ConnectionSummary, database: string, tableName: string) => {
      onSelectConnection(conn.id);
      setActiveDbByConn((prev) => ({ ...prev, [conn.id]: database }));

      const existing = (tabsByConn[conn.id] ?? []).find(
        (t): t is TableViewerTab =>
          t.kind === "table" && t.database === database && t.tableName === tableName,
      );
      if (existing) {
        setActiveTabByConn((prev) => ({ ...prev, [conn.id]: existing.id }));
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
    [onSelectConnection, tabsByConn, ensureConnTabs, runTableQuery, loadTableStructure],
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
    setRunningRedisCmd(true);
    setError(null);
    try {
      const res = await oxiBridge.redisExecuteCommand({
        connectionId: connection.id,
        command: cmdText,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      setRedisCmdResult(res);
      onNotify(`Redis 命令执行完成（${res.elapsedMs} ms）`);
      if (confirmed) {
        await handleScanRedisForConn(connection);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRedisCmd(false);
    }
  };

  const handleRunRedisCmd = async () => {
    if (!connection) return;
    const cmdText = redisCmd.trim();
    if (!cmdText) {
      setError("请输入 Redis 命令");
      return;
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

  const handleSelectRedisKey = async (key: string) => {
    if (!connection) return;
    setError(null);
    try {
      const detail = await oxiBridge.redisKeyDetail(connection.id, key);
      setSelectedRedisKey(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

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
                                    onClick={() => openTableViewer(conn, db.name, tbl.name)}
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
                                    onClick={() => openTableViewer(conn, db.name, tbl.name)}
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

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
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
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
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
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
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
              </div>
            </div>

            {/* 数据网格 */}
            <div className="flex-1 overflow-auto">
              {tab.loading && !tab.result ? (
                <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-500">
                  <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                  <span>正在读取 {tab.tableName} 数据...</span>
                </div>
              ) : tab.result && tab.result.columns.length > 0 ? (
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead className="sticky top-0 z-10 bg-elevated/90 text-[11px] text-slate-200">
                    <tr>
                      <th className="w-11 border-b border-r border-slate-800 px-2.5 py-2 text-center text-slate-500">
                        #
                      </th>
                      {tab.result.columns.map((col, colIdx) => {
                        const meta = colMetaMap.get(col);
                        const typeLabel =
                          meta?.dataType || inferColumnType(tab.result!.rows, colIdx);
                        return (
                          <th
                            key={col}
                            onClick={() => handleSortByColumn(tab, col)}
                            title={`${col} (${typeLabel})，点击切换升/降序`}
                            className="cursor-pointer select-none whitespace-nowrap border-b border-r border-slate-800 px-3 py-2 font-semibold hover:bg-panel/60"
                          >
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
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {tab.result.rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={tab.result.columns.length + 1}
                          className="px-4 py-12 text-center font-sans text-xs text-slate-500"
                        >
                          当前筛选条件下暂无记录
                        </td>
                      </tr>
                    ) : (
                      tab.result.rows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="border-b border-slate-800/70 transition hover:bg-accent-soft/35"
                        >
                          <td className="border-r border-slate-800/70 bg-elevated/30 px-2 py-1.5 text-center text-[10px] text-slate-500">
                            {(tab.page - 1) * tab.pageSize + rIdx + 1}
                          </td>
                          {row.map((cell, cIdx) => {
                            const isNull = cell === null || cell === undefined;
                            const textVal = isNull ? "NULL" : formatCellValue(cell);
                            return (
                              <td
                                key={cIdx}
                                onClick={() => void handleCopyText(textVal, "单元格内容")}
                                title={`${textVal}（点击复制）`}
                                className="max-w-xs cursor-pointer truncate whitespace-nowrap border-r border-slate-800/70 px-3 py-1.5"
                              >
                                {isNull ? (
                                  <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] italic text-slate-500">
                                    NULL
                                  </span>
                                ) : (
                                  <span className="text-slate-100">{textVal}</span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))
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

                  {isOpen && conn.kind !== "redis" && renderSchemaTree(conn)}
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
                    <span className="rounded-full border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-accent">
                      v{testInfo.serverVersion} · {testInfo.elapsedMs} ms
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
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
                    onClick={() => void handleScanRedisForConn(connection)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>刷新</span>
                  </button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-panel">
                  <div className="flex gap-1.5 border-b border-slate-800 p-2.5">
                    <input
                      type="text"
                      value={redisPattern}
                      onChange={(e) => setRedisPattern(e.target.value)}
                      onKeyDown={(e) =>
                        e.key === "Enter" && void handleScanRedisForConn(connection)
                      }
                      placeholder="SCAN 模式，如 user:*"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
                    />
                    <button
                      type="button"
                      disabled={scanningRedis}
                      onClick={() => void handleScanRedisForConn(connection)}
                      className="rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent hover:brightness-95"
                    >
                      扫描
                    </button>
                  </div>
                  <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
                    {redisKeys.length === 0 ? (
                      <div className="p-4 text-center text-[11px] text-slate-500">
                        双击连接或点击「扫描」浏览键空间
                      </div>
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
                          <span className="ml-auto font-mono text-[11px] text-slate-500">
                            TTL：
                            {selectedRedisKey.ttlSecs === -1
                              ? "永不过期"
                              : `${selectedRedisKey.ttlSecs} s`}
                          </span>
                        </div>
                        <pre className="overflow-auto rounded-xl border border-slate-800 bg-panel p-4 font-mono text-xs leading-relaxed text-slate-100">
                          {typeof selectedRedisKey.value === "string"
                            ? selectedRedisKey.value
                            : JSON.stringify(selectedRedisKey.value, null, 2)}
                        </pre>
                      </div>
                    ) : (
                      <div className="flex h-full items-center justify-center text-xs text-slate-500">
                        在左侧选择一个键查看详情，或在下方输入 Redis 命令执行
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
                        className={`group flex cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-3 py-1.5 text-xs transition ${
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
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                      v{testInfo.serverVersion}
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
                        className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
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
