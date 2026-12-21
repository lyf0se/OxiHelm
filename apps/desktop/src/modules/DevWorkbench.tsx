import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Key,
  Play,
  PlugZap,
  RefreshCw,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  ConnectionSummary,
  DbQueryResult,
  DbSchemaTree,
  DbTestResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyEntry,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

interface DevWorkbenchProps {
  connection: ConnectionSummary | null;
  onNotify: (msg: string) => void;
}

const REDIS_TYPE_BADGE: Record<string, string> = {
  string: "bg-emerald-500/15 text-emerald-300",
  hash: "bg-blue-500/15 text-blue-300",
  list: "bg-amber-500/15 text-amber-300",
  set: "bg-purple-500/15 text-purple-300",
  zset: "bg-pink-500/15 text-pink-300",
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

/**
 * 开发工作台：支持真实 SQLite / MySQL 对象树浏览与 SQL 执行，以及 Redis 键空间与命令执行。
 * 所有非只读及生产环境变更操作均经过 Rust 服务端强制风控校验。
 */
export function DevWorkbench({ connection, onNotify }: DevWorkbenchProps) {
  const [testInfo, setTestInfo] = useState<DbTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // SQL（SQLite / MySQL）状态
  const [schema, setSchema] = useState<DbSchemaTree | null>(null);
  const [loadingSchema, setLoadingSchema] = useState(false);
  const [expandedDbs, setExpandedDbs] = useState<Record<string, boolean>>({});
  const [activeDatabase, setActiveDatabase] = useState<string>("");
  const [sqlText, setSqlText] = useState("SELECT 1 AS ping;");
  const [runningSql, setRunningSql] = useState(false);
  const [queryResult, setQueryResult] = useState<DbQueryResult | null>(null);
  const sqlInputRef = useRef<HTMLTextAreaElement | null>(null);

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

  // 切换连接时重置工作区状态
  useEffect(() => {
    setTestInfo(null);
    setError(null);
    setSchema(null);
    setQueryResult(null);
    setRedisKeys([]);
    setSelectedRedisKey(null);
    setRedisCmdResult(null);
    setActiveDatabase(connection?.database ?? "");
    if (connection?.kind === "sqlite") {
      setSqlText("SELECT name, type FROM sqlite_master WHERE type IN ('table','view');");
    } else if (connection?.kind === "mysql") {
      setSqlText("SELECT VERSION() AS version, DATABASE() AS current_db;");
    } else if (connection?.kind === "postgres") {
      setSqlText("SELECT version() AS version, current_database() AS current_db;");
    }
  }, [connection?.id, connection?.kind, connection?.database]);

  const handleLoadSchema = useCallback(async () => {
    if (
      !connection ||
      (connection.kind !== "sqlite" &&
        connection.kind !== "mysql" &&
        connection.kind !== "postgres")
    ) {
      return;
    }
    setLoadingSchema(true);
    setError(null);
    try {
      const tree = await oxiBridge.dbSchemaTree(connection.id);
      setSchema(tree);
      const nextExpanded: Record<string, boolean> = {};
      tree.databases.forEach((db, idx) => {
        if (idx === 0 || db.name === connection.database || db.tables.length > 0) {
          nextExpanded[db.name] = true;
        }
      });
      setExpandedDbs(nextExpanded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSchema(false);
    }
  }, [connection]);

  const handleScanRedis = useCallback(async () => {
    if (!connection || connection.kind !== "redis") return;
    setScanningRedis(true);
    setError(null);
    try {
      const entries = await oxiBridge.redisScanKeys({
        connectionId: connection.id,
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
  }, [connection, redisPattern, onNotify]);

  const handleTestConnection = async () => {
    if (!connection) return;
    setTesting(true);
    setError(null);
    try {
      const res = await oxiBridge.dbTestConnection(connection.id);
      setTestInfo(res);
      onNotify(res.message);
      if (
        connection.kind === "sqlite" ||
        connection.kind === "mysql" ||
        connection.kind === "postgres"
      ) {
        await handleLoadSchema();
      } else if (connection.kind === "redis") {
        await handleScanRedis();
      }
    } catch (err) {
      setTestInfo(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const executeSqlDirect = async (
    targetSql: string,
    dbName: string,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    if (!connection) return;
    setRunningSql(true);
    setError(null);
    try {
      const res = await oxiBridge.dbExecuteQuery({
        connectionId: connection.id,
        database: dbName.trim() || null,
        sql: targetSql,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      setQueryResult(res);
      onNotify(`${res.message}（${res.elapsedMs} ms）`);
      if (confirmed) {
        await handleLoadSchema();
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
        run: (phrase) => executeSqlDirect(targetSql, activeDatabase, true, phrase),
      });
      return;
    }
    await executeSqlDirect(targetSql, activeDatabase, false);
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
        await handleScanRedis();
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

  const handleExportCsv = () => {
    if (!queryResult || queryResult.columns.length === 0) return;
    const header = queryResult.columns.map(escapeCsvField).join(",");
    const lines = queryResult.rows.map((row) =>
      row
        .map((cell) => escapeCsvField(cell === null || cell === undefined ? "" : formatCellValue(cell)))
        .join(","),
    );
    triggerDownload(
      `oxihelm_query_${Date.now()}.csv`,
      [header, ...lines].join("\n"),
      "text/csv;charset=utf-8",
    );
  };

  const handleExportJson = () => {
    if (!queryResult || queryResult.columns.length === 0) return;
    const objects = queryResult.rows.map((row) => {
      const obj: Record<string, unknown> = {};
      queryResult.columns.forEach((col, i) => {
        obj[col] = row[i];
      });
      return obj;
    });
    triggerDownload(
      `oxihelm_query_${Date.now()}.json`,
      JSON.stringify(objects, null, 2),
      "application/json;charset=utf-8",
    );
  };

  if (!connection) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-dashed border-slate-800 bg-[#161920]/60 p-8 text-center">
          <Database className="mx-auto mb-3 h-10 w-10 text-[#E06C3A]/80" />
          <h3 className="text-base font-semibold text-slate-100">请选择或新建一个数据库连接</h3>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            在左侧栏点击「新建」，添加本地 <strong>SQLite 文件</strong>、<strong>MySQL</strong>、{" "}
            <strong>PostgreSQL</strong> 或 <strong>Redis</strong>{" "}
            连接后即可实时浏览对象树、查询数据与执行命令。
          </p>
        </div>
      </div>
    );
  }

  const isSupported =
    connection.kind === "sqlite" ||
    connection.kind === "mysql" ||
    connection.kind === "postgres" ||
    connection.kind === "redis";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* 顶部连接状态栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C] px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <span
            className="h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: connection.color || "#E06C3A" }}
          />
          <span className="text-sm font-semibold text-slate-100">{connection.name}</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-slate-300">
            {connection.kind}
          </span>
          <span className="font-mono text-[11px] text-slate-400">
            {connection.host}
            {connection.port > 0 ? `:${connection.port}` : ""}
          </span>
          {testInfo?.ok && (
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-300">
              v{testInfo.serverVersion} · {testInfo.elapsedMs} ms
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!isSupported || testing}
            onClick={() => void handleTestConnection()}
            className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5" />
            {testing ? "连接探测中..." : "测试连接"}
          </button>
          <button
            type="button"
            disabled={!isSupported || loadingSchema || scanningRedis}
            onClick={() =>
              void (connection.kind === "redis" ? handleScanRedis() : handleLoadSchema())
            }
            className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {!isSupported ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-slate-400">
          当前连接类型 <code className="mx-1 font-mono text-slate-200">{connection.kind}</code>{" "}
          将在后续阶段接入实时驱动，当前已支持 SQLite、MySQL、PostgreSQL 与 Redis。
        </div>
      ) : connection.kind === "redis" ? (
        /* ========================== Redis 工作台 ========================== */
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-[#11141A]">
            <div className="flex gap-1.5 border-b border-slate-800 p-2.5">
              <input
                type="text"
                value={redisPattern}
                onChange={(e) => setRedisPattern(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleScanRedis()}
                placeholder="SCAN 模式，如 user:*"
                className="min-w-0 flex-1 rounded-md border border-slate-700 bg-[#0F1115] px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
              />
              <button
                type="button"
                disabled={scanningRedis}
                onClick={() => void handleScanRedis()}
                className="rounded-md bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
              >
                扫描
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {redisKeys.length === 0 ? (
                <div className="p-4 text-center text-[11px] text-slate-500">
                  点击「测试连接」或「扫描」使用安全 SCAN 游标浏览键空间
                </div>
              ) : (
                redisKeys.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => void handleSelectRedisKey(item.key)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition ${
                      selectedRedisKey?.key === item.key
                        ? "bg-[#E06C3A]/15 text-white"
                        : "text-slate-300 hover:bg-slate-800/70"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Key className="h-3 w-3 shrink-0 text-slate-500" />
                      <span className="truncate font-mono">{item.key}</span>
                    </span>
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] uppercase ${
                        REDIS_TYPE_BADGE[item.keyType] ?? "bg-slate-800 text-slate-400"
                      }`}
                    >
                      {item.keyType}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex-1 overflow-auto p-4">
              {selectedRedisKey ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-[#161920] px-3 py-2 text-xs">
                    <span className="font-mono font-semibold text-slate-100">
                      {selectedRedisKey.key}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                        REDIS_TYPE_BADGE[selectedRedisKey.keyType] ?? "bg-slate-800 text-slate-300"
                      }`}
                    >
                      {selectedRedisKey.keyType}
                    </span>
                    <span className="ml-auto font-mono text-[11px] text-slate-400">
                      TTL:{" "}
                      {selectedRedisKey.ttlSecs === -1
                        ? "永不过期"
                        : `${selectedRedisKey.ttlSecs} s`}
                    </span>
                  </div>
                  <pre className="overflow-auto rounded-xl border border-slate-800 bg-[#0B0D11] p-4 font-mono text-xs leading-relaxed text-slate-100">
                    {typeof selectedRedisKey.value === "string"
                      ? selectedRedisKey.value
                      : JSON.stringify(selectedRedisKey.value, null, 2)}
                  </pre>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-slate-500">
                  在左侧选择一个键查看详情，或直接在下方输入 Redis 命令执行
                </div>
              )}
            </div>

            {/* 底部 Redis 命令执行区 */}
            <div className="shrink-0 border-t border-slate-800 bg-[#13161C] p-3">
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <TerminalSquare className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#E06C3A]" />
                  <input
                    type="text"
                    value={redisCmd}
                    onChange={(e) => setRedisCmd(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && void handleRunRedisCmd()}
                    placeholder="输入 Redis 命令，如 GET user:1 或 SET k v EX 60"
                    className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] py-1.5 pl-8 pr-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                  />
                </div>
                <button
                  type="button"
                  disabled={runningRedisCmd}
                  onClick={() => void handleRunRedisCmd()}
                  className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {runningRedisCmd ? "执行中..." : "执行"}
                </button>
              </div>
              {redisCmdResult && (
                <pre className="mt-2 max-h-36 overflow-auto rounded-lg border border-slate-800 bg-[#0B0D11] p-2.5 font-mono text-[11px] text-emerald-200">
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
      ) : (
        /* ===================== SQLite / MySQL 工作台 ===================== */
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧 Schema 对象树 */}
          <div className="flex w-60 shrink-0 flex-col border-r border-slate-800 bg-[#11141A]">
            <div className="border-b border-slate-800 px-3 py-2 text-[11px] font-medium text-slate-400">
              对象树（点击表快速查询）
            </div>
            <div className="flex-1 overflow-y-auto p-2 text-xs">
              {!schema ? (
                <div className="p-3 text-center text-[11px] text-slate-500">
                  点击右上角「测试连接」或「刷新」加载库表结构
                </div>
              ) : (
                schema.databases.map((db) => {
                  const open = Boolean(expandedDbs[db.name]);
                  return (
                    <div key={db.name} className="mb-1">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveDatabase(db.name);
                          setExpandedDbs((prev) => ({ ...prev, [db.name]: !open }));
                        }}
                        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-slate-200 hover:bg-slate-800/70"
                      >
                        {open ? (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
                        )}
                        <Database className="h-3.5 w-3.5 text-[#E06C3A]" />
                        <span className="truncate font-mono">{db.name}</span>
                        <span className="ml-auto text-[10px] text-slate-500">
                          {db.tables.length}
                        </span>
                      </button>
                      {open && (
                        <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-2">
                          {db.tables.length === 0 ? (
                            <div className="px-1.5 py-1 text-[10px] text-slate-600">暂无表</div>
                          ) : (
                            db.tables.map((tbl) => (
                              <button
                                key={tbl.name}
                                type="button"
                                onClick={() => {
                                  const qIdent =
                                    connection.kind === "mysql"
                                      ? `\`${db.name}\`.\`${tbl.name}\``
                                      : connection.kind === "postgres"
                                        ? tbl.name
                                            .split(".")
                                            .map((seg) => `"${seg}"`)
                                            .join(".")
                                        : `"${tbl.name}"`;
                                  const nextSql = `SELECT * FROM ${qIdent} LIMIT 100;`;
                                  setActiveDatabase(db.name);
                                  setSqlText(nextSql);
                                  void handleRunSql(nextSql);
                                }}
                                title={tbl.comment || tbl.tableType}
                                className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] text-slate-300 hover:bg-slate-800/80 hover:text-white"
                              >
                                <Table2 className="h-3 w-3 shrink-0 text-slate-500" />
                                <span className="truncate font-mono">{tbl.name}</span>
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 右侧 SQL 编辑器 + 结果网格 */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 flex-col border-b border-slate-800 bg-[#13161C] p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={runningSql}
                    onClick={() => void handleRunSql()}
                    className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {runningSql ? "执行中..." : "执行 SQL"}
                  </button>
                  <span className="text-[11px] text-slate-500">
                    快捷键 Ctrl+Enter · 选中片段只执行选中内容
                  </span>
                </div>
                {(connection.kind === "mysql" || connection.kind === "postgres") && (
                  <input
                    type="text"
                    value={activeDatabase}
                    onChange={(e) => setActiveDatabase(e.target.value)}
                    placeholder="当前数据库名"
                    className="w-40 rounded-md border border-slate-700 bg-[#0F1115] px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-[#E06C3A]"
                  />
                )}
              </div>
              <textarea
                ref={sqlInputRef}
                rows={5}
                value={sqlText}
                onChange={(e) => setSqlText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleRunSql();
                  }
                }}
                placeholder="输入 SQL 语句，写操作与生产环境变更将自动触发本地风控弹窗..."
                className="w-full resize-y rounded-lg border border-slate-700 bg-[#0B0D11] p-3 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>

            {/* 结果表格区 */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
              {queryResult ? (
                <>
                  <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-[#13161C]/70 px-4 py-1.5 text-[11px] text-slate-400">
                    <span>
                      {queryResult.message} · 耗时 {queryResult.elapsedMs} ms
                      {queryResult.affectedRows > 0 ? ` · 影响 ${queryResult.affectedRows} 行` : ""}
                    </span>
                    {queryResult.columns.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleExportCsv}
                          className="flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                        >
                          <Download className="h-3 w-3" />
                          CSV
                        </button>
                        <button
                          type="button"
                          onClick={handleExportJson}
                          className="flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                        >
                          <Download className="h-3 w-3" />
                          JSON
                        </button>
                      </div>
                    )}
                  </div>

                  {queryResult.columns.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center text-xs text-emerald-300">
                      {queryResult.message}
                    </div>
                  ) : (
                    <div className="flex-1 overflow-auto">
                      <table className="w-full border-collapse text-left font-mono text-xs">
                        <thead className="sticky top-0 bg-[#161920] text-[11px] text-slate-300">
                          <tr>
                            <th className="w-10 border-b border-r border-slate-800 px-2.5 py-2 text-center text-slate-500">
                              #
                            </th>
                            {queryResult.columns.map((col) => (
                              <th
                                key={col}
                                className="whitespace-nowrap border-b border-r border-slate-800 px-3 py-2 font-semibold"
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {queryResult.rows.map((row, rIdx) => (
                            <tr
                              key={rIdx}
                              className="border-b border-slate-800/70 hover:bg-slate-800/30"
                            >
                              <td className="border-r border-slate-800/70 px-2 py-1.5 text-center text-[10px] text-slate-500">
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
                                      <span className="rounded bg-slate-800 px-1 py-0.5 text-[10px] italic text-slate-500">
                                        NULL
                                      </span>
                                    ) : (
                                      <span className="text-slate-200">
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
                  输入 SQL 并按 Ctrl+Enter 执行，结果集在此呈现（上限 500 行）
                </div>
              )}
            </div>
          </div>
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
