import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Clock,
  Copy,
  Gauge,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  Slash,
  StopCircle,
  X,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbActiveSession,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";

/** 生成与后端 `build_kill_session_sql` 完全一致的预览 SQL，确保前后端风控评估一致。 */
export function buildKillSessionPreviewSql(
  kind: ConnectionKind,
  sessionId: string,
  queryOnly: boolean,
): string {
  const cleaned = sessionId.trim();
  if (kind === "postgres") {
    return queryOnly
      ? `SELECT pg_cancel_backend(${cleaned})`
      : `SELECT pg_terminate_backend(${cleaned})`;
  }
  return queryOnly ? `KILL QUERY ${cleaned}` : `KILL ${cleaned}`;
}

/** 判断某条会话是否属于数据库常驻系统后台进程（如 PG autovacuum / checkpointer / MySQL Daemon）。 */
export function isSystemBackgroundSession(session: DbActiveSession): boolean {
  const cmd = session.command.trim().toLowerCase();
  if (
    cmd === "daemon" ||
    cmd === "binlog dump" ||
    cmd === "binlog dump gtid" ||
    cmd === "autovacuum launcher" ||
    cmd === "checkpointer" ||
    cmd === "background writer" ||
    cmd === "walwriter" ||
    cmd === "walreceiver" ||
    cmd === "walsender" ||
    cmd === "archiver" ||
    cmd === "syslogger" ||
    cmd === "startup" ||
    cmd === "io worker" ||
    cmd === "logical replication launcher" ||
    cmd === "slotsync worker"
  ) {
    return true;
  }
  return false;
}

/** 判断某条会话是否处于非空闲的用户活跃执行态。 */
export function isSessionActive(session: DbActiveSession): boolean {
  const cmd = session.command.trim().toLowerCase();
  const state = session.state.trim().toLowerCase();
  if (cmd === "sleep" || isSystemBackgroundSession(session)) return false;
  if (state === "idle" || state.startsWith("idle ")) return false;
  if (cmd === "client backend" && !state.startsWith("active")) return false;
  return true;
}

export interface SessionFilterOptions {
  keyword: string;
  slowOnly: boolean;
  hideIdle: boolean;
  slowThresholdSecs: number;
  sortBy: "duration" | "id";
}

/** 对活跃会话执行筛选（关键词 / 慢查询阈值 / 隐藏空闲）与排序。 */
export function filterAndSortSessions(
  sessions: DbActiveSession[],
  opts: SessionFilterOptions,
): DbActiveSession[] {
  const kw = opts.keyword.trim().toLowerCase();
  const filtered = sessions.filter((s) => {
    const active = isSessionActive(s);
    const slow = active && !s.isCurrent && s.durationSecs >= opts.slowThresholdSecs;
    if (opts.hideIdle && !active) return false;
    if (opts.slowOnly && !slow) return false;
    if (!kw) return true;
    const hay = [
      s.sessionId,
      s.user,
      s.host,
      s.database ?? "",
      s.command,
      s.state,
      s.query ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(kw);
  });

  return [...filtered].sort((a, b) => {
    if (opts.sortBy === "id") {
      const na = Number(a.sessionId);
      const nb = Number(b.sessionId);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return a.sessionId.localeCompare(b.sessionId);
    }
    const aActive = isSessionActive(a) ? 2 : isSystemBackgroundSession(a) ? 0 : 1;
    const bActive = isSessionActive(b) ? 2 : isSystemBackgroundSession(b) ? 0 : 1;
    if (aActive !== bActive) return bActive - aActive;
    return b.durationSecs - a.durationSecs;
  });
}

function formatDuration(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${rm}m`;
}

export interface SessionMonitorDrawerProps {
  connection: ConnectionSummary;
  activeDatabase: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
  onExplainSessionQuery?: (sql: string) => void;
}

/**
 * 数据库活跃会话监控抽屉（MySQL `SHOW FULL PROCESSLIST` / PostgreSQL `pg_stat_activity`）。
 * 支持按耗时排序、慢查询筛选、自动轮询刷新，以及经由 L1/L2 风控弹窗安全 Kill 查询或断开会话。
 */
export function SessionMonitorDrawer({
  connection,
  activeDatabase,
  onClose,
  onNotify,
  onCopyText,
  onRequestRisk,
  onExplainSessionQuery,
}: SessionMonitorDrawerProps) {
  const [sessions, setSessions] = useState<DbActiveSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  const [keyword, setKeyword] = useState("");
  const [slowOnly, setSlowOnly] = useState(false);
  const [hideIdle, setHideIdle] = useState(false);
  const [slowThresholdSecs, setSlowThresholdSecs] = useState(5);
  const [sortBy, setSortBy] = useState<"duration" | "id">("duration");
  const [autoRefreshSecs, setAutoRefreshSecs] = useState<0 | 5 | 10>(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [killingKey, setKillingKey] = useState<string | null>(null);

  const isSupported =
    connection.kind === "mysql" ||
    connection.kind === "mariadb" ||
    connection.kind === "postgres" ||
    connection.kind === "clickhouse" ||
    connection.kind === "sqlserver";

  const fetchSessions = useCallback(async () => {
    if (!isSupported) return;
    setLoading(true);
    setError(null);
    try {
      const res = await oxiBridge.dbListSessions(
        connection.id,
        activeDatabase.trim() || null,
      );
      setSessions(res.sessions);
      setElapsedMs(res.elapsedMs);
      setLastUpdated(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.id, activeDatabase, isSupported]);

  useEffect(() => {
    void fetchSessions();
  }, [fetchSessions]);

  useEffect(() => {
    if (!isSupported || autoRefreshSecs === 0) return;
    const timer = window.setInterval(() => {
      void fetchSessions();
    }, autoRefreshSecs * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefreshSecs, fetchSessions, isSupported]);

  const stats = useMemo(() => {
    let active = 0;
    let slow = 0;
    for (const s of sessions) {
      const act = isSessionActive(s);
      if (act) active += 1;
      if (act && !s.isCurrent && s.durationSecs >= slowThresholdSecs) slow += 1;
    }
    return { total: sessions.length, active, slow };
  }, [sessions, slowThresholdSecs]);

  const visibleSessions = useMemo(
    () =>
      filterAndSortSessions(sessions, {
        keyword,
        slowOnly,
        hideIdle,
        slowThresholdSecs,
        sortBy,
      }),
    [sessions, keyword, slowOnly, hideIdle, slowThresholdSecs, sortBy],
  );

  const executeKillDirect = async (
    session: DbActiveSession,
    queryOnly: boolean,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    const key = `${session.sessionId}:${queryOnly ? "q" : "c"}`;
    setKillingKey(key);
    try {
      const res = await oxiBridge.dbKillSession({
        connectionId: connection.id,
        sessionId: session.sessionId,
        queryOnly,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      onNotify(res.message);
      await fetchSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKillingKey(null);
    }
  };

  const handleRequestKill = async (session: DbActiveSession, queryOnly: boolean) => {
    const previewSql = buildKillSessionPreviewSql(
      connection.kind,
      session.sessionId,
      queryOnly,
    );
    const req: RiskAssessInput = {
      domain: "sql",
      command: previewSql,
      env: connection.env,
      targetName: connection.name,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        onRequestRisk(req, assessment, (phrase) =>
          executeKillDirect(session, queryOnly, true, phrase),
        );
        return;
      }
      await executeKillDirect(session, queryOnly, false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/45 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="活跃会话监控"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-4xl flex-col border-l border-slate-800 bg-panel shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 bg-elevated/55 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Activity className="h-4 w-4 shrink-0 text-accent" />
            <h2 className="truncate text-sm font-semibold text-slate-100">
              活跃会话监控
            </h2>
            <span className="truncate rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-300">
              {connection.name}
            </span>
            <span className="rounded-md bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-accent">
              {connection.kind}
            </span>
            {connection.env === "prod" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-red-500/45 bg-red-500/15 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                <ShieldAlert className="h-3 w-3" />
                PROD 红线保护
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {isSupported && (
              <>
                <select
                  aria-label="自动刷新间隔"
                  value={autoRefreshSecs}
                  onChange={(e) => setAutoRefreshSecs(Number(e.target.value) as 0 | 5 | 10)}
                  className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-200 outline-none focus:border-accent"
                >
                  <option value={0}>自动刷新：关闭</option>
                  <option value={5}>每 5 秒刷新</option>
                  <option value={10}>每 10 秒刷新</option>
                </select>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void fetchSessions()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                  刷新
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="关闭会话监控"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {!isSupported ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-slate-400">
            <Activity className="h-7 w-7 text-slate-600" />
            <p className="font-medium text-slate-300">
              当前连接（{connection.kind.toUpperCase()}）不支持服务端活跃会话监控
            </p>
            <p className="max-w-md text-2xs text-slate-500">
              活跃会话监控支持 MySQL / MariaDB（SHOW FULL PROCESSLIST）、PostgreSQL（pg_stat_activity）、ClickHouse（system.processes）与 SQL Server（sys.dm_exec_sessions）。
            </p>
          </div>
        ) : (
          <>
            {/* 统计与筛选工具栏 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-surface/50 px-4 py-2 text-2xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-elevated px-2 py-0.5 font-mono text-slate-300">
                  总会话 <strong>{stats.total}</strong>
                </span>
                <span className="rounded-md bg-accent-soft px-2 py-0.5 font-mono text-accent">
                  活跃 <strong>{stats.active}</strong>
                </span>
                <span
                  className={`rounded-md px-2 py-0.5 font-mono ${
                    stats.slow > 0
                      ? "bg-red-500/20 font-semibold text-red-300"
                      : "bg-elevated text-slate-400"
                  }`}
                >
                  慢查询 (≥{slowThresholdSecs}s) <strong>{stats.slow}</strong>
                </span>
                {lastUpdated && (
                  <span className="font-mono text-slate-500">
                    更新于 {lastUpdated}
                    {elapsedMs !== null ? ` (${elapsedMs}ms)` : ""}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
                  <input
                    type="text"
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                    placeholder="过滤用户 / 库名 / SQL..."
                    aria-label="过滤会话"
                    className="w-44 rounded-lg border border-slate-700 bg-panel py-1 pl-6 pr-2 text-2xs text-slate-200 outline-none focus:border-accent"
                  />
                </div>

                <label className="inline-flex cursor-pointer items-center gap-1 text-slate-300">
                  <input
                    type="checkbox"
                    checked={slowOnly}
                    onChange={(e) => setSlowOnly(e.target.checked)}
                    className="accent-accent"
                  />
                  仅看慢查询
                </label>

                <label className="inline-flex cursor-pointer items-center gap-1 text-slate-300">
                  <input
                    type="checkbox"
                    checked={hideIdle}
                    onChange={(e) => setHideIdle(e.target.checked)}
                    className="accent-accent"
                  />
                  隐藏空闲
                </label>

                <select
                  aria-label="慢查询阈值"
                  value={slowThresholdSecs}
                  onChange={(e) => setSlowThresholdSecs(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-200 outline-none focus:border-accent"
                >
                  <option value={1}>慢阈值 ≥ 1s</option>
                  <option value={5}>慢阈值 ≥ 5s</option>
                  <option value={10}>慢阈值 ≥ 10s</option>
                  <option value={30}>慢阈值 ≥ 30s</option>
                </select>

                <select
                  aria-label="会话排序方式"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as "duration" | "id")}
                  className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-200 outline-none focus:border-accent"
                >
                  <option value="duration">按耗时降序</option>
                  <option value="id">按会话 ID</option>
                </select>
              </div>
            </div>

            {error && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-red-300">
                <span className="inline-flex items-center gap-1.5 break-words">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                  {error}
                </span>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="rounded p-0.5 text-red-300 hover:bg-red-500/20"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* 会话列表区 */}
            <div className="flex-1 overflow-auto p-4">
              {loading && sessions.length === 0 ? (
                <div className="flex h-40 items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin text-accent" />
                  <span>正在拉取服务端活跃会话...</span>
                </div>
              ) : visibleSessions.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-elevated/30 p-8 text-center text-xs text-slate-500">
                  当前筛选条件下暂无匹配的数据库会话
                </div>
              ) : (
                <div className="space-y-2">
                  {visibleSessions.map((s) => {
                    const active = isSessionActive(s);
                    const slow = active && !s.isCurrent && s.durationSecs >= slowThresholdSecs;
                    const expanded = expandedId === s.sessionId;
                    const canExplain =
                      Boolean(onExplainSessionQuery) &&
                      Boolean(s.query?.trim()) &&
                      /^\s*(?:SELECT|WITH)\b/i.test(s.query ?? "");

                    return (
                      <div
                        key={s.sessionId}
                        className={`rounded-xl border p-3 transition ${
                          slow
                            ? "border-red-500/50 bg-red-500/[0.06]"
                            : s.isCurrent
                              ? "border-accent/35 bg-accent-soft/15"
                              : "border-slate-800 bg-elevated/30"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 font-mono text-2xs">
                            <span className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 font-bold text-slate-100">
                              #{s.sessionId}
                            </span>
                            {s.isCurrent && (
                              <span className="rounded-full border border-accent/45 bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent">
                                当前连接
                              </span>
                            )}
                            {slow && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-red-500/50 bg-red-500/20 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                                <AlertTriangle className="h-2.5 w-2.5" />
                                慢查询
                              </span>
                            )}
                            <span
                              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold ${
                                slow
                                  ? "bg-red-500/20 text-red-300"
                                  : active
                                    ? "bg-amber-500/15 text-amber-300"
                                    : "bg-slate-800 text-slate-400"
                              }`}
                            >
                              <Clock className="h-3 w-3" />
                              {formatDuration(s.durationSecs)}
                            </span>
                            <span className="text-slate-200">{s.user || "-"}</span>
                            <span className="text-slate-500">@{s.host || "-"}</span>
                            {s.database && (
                              <span className="rounded bg-panel px-1.5 py-0.5 text-slate-300">
                                {s.database}
                              </span>
                            )}
                            <span className="text-slate-400">
                              {s.command}
                              {s.state ? ` · ${s.state}` : ""}
                            </span>
                          </div>

                          {/* Kill 操作区 */}
                          {!s.isCurrent && (
                            <div className="flex shrink-0 items-center gap-1.5">
                              {active && (
                                <button
                                  type="button"
                                  disabled={killingKey === `${s.sessionId}:q`}
                                  title={
                                    connection.kind === "postgres"
                                      ? "取消当前查询（pg_cancel_backend，保留连接，需风控确认）"
                                      : "中止当前查询（KILL QUERY，保留连接，需风控确认）"
                                  }
                                  onClick={() => void handleRequestKill(s, true)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2 py-1 text-2xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-50"
                                >
                                  <StopCircle className="h-3 w-3" />
                                  中断查询
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={killingKey === `${s.sessionId}:c`}
                                title={
                                  connection.kind === "postgres"
                                    ? "强制断开会话连接（pg_terminate_backend，L2 高危风控）"
                                    : "强制断开会话连接（KILL，L2 高危风控）"
                                }
                                onClick={() => void handleRequestKill(s, false)}
                                className="inline-flex items-center gap-1 rounded-lg border border-red-500/45 bg-red-500/15 px-2 py-1 text-2xs font-semibold text-red-300 hover:bg-red-500/25 disabled:opacity-50"
                              >
                                <Slash className="h-3 w-3" />
                                断开会话
                              </button>
                            </div>
                          )}
                        </div>

                        {/* SQL 预览区 */}
                        {s.query && (
                          <div className="mt-2 rounded-lg border border-slate-800 bg-code/80 p-2">
                            <div className="flex items-start justify-between gap-2">
                              <pre
                                onClick={() =>
                                  setExpandedId(expanded ? null : s.sessionId)
                                }
                                className={`min-w-0 flex-1 cursor-pointer font-mono text-2xs text-slate-200 ${
                                  expanded
                                    ? "whitespace-pre-wrap break-all"
                                    : "truncate whitespace-nowrap"
                                }`}
                                title="点击展开或收起完整 SQL"
                              >
                                {s.query}
                              </pre>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  title="复制 SQL"
                                  onClick={() => void onCopyText(s.query ?? "", "会话 SQL")}
                                  className="rounded border border-slate-700 bg-panel px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-elevated"
                                >
                                  <Copy className="h-3 w-3" />
                                </button>
                                {canExplain && onExplainSessionQuery && (
                                  <button
                                    type="button"
                                    title="在编辑器中分析该查询的 EXPLAIN 执行计划"
                                    onClick={() => {
                                      onExplainSessionQuery(s.query ?? "");
                                      onClose();
                                    }}
                                    className="inline-flex items-center gap-1 rounded border border-accent/45 bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent hover:bg-accent hover:text-accent-fg"
                                  >
                                    <Gauge className="h-3 w-3" />
                                    EXPLAIN
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 底部安全提示 */}
            <div className="flex shrink-0 items-center justify-between border-t border-slate-800 bg-elevated/40 px-4 py-2 text-2xs text-slate-500">
              <span>
                安全护栏：「中断查询」走 L1 二次确认（PROD 自动升 L2），「断开会话」走 L2 高危口令确认并记录审计日志。
              </span>
              <span className="font-mono">
                显示 {visibleSessions.length} / {sessions.length}
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
