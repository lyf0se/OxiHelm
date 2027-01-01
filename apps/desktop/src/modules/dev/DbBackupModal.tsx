import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Clock, HardDriveDownload, Play, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { supportsSqlBackup } from "../../lib/connectionCapabilities";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import type {
  DbBackupJob,
  DbBackupScheduleKind,
} from "../../types/backup";
import {
  BACKUP_WEEKDAY_LABELS,
  describeBackupSchedule,
  validateBackupScheduleInput,
} from "./backupScheduleUi";
import type { ConnectionSummary, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";

export interface DbBackupModalProps {
  connections: ConnectionSummary[];
  defaultConnectionId?: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
  onRequestRisk?: (req: RiskAssessInput, assessment: RiskAssessment, run: (phrase?: string) => Promise<void>) => void;
}

/** 按表恢复支持的引擎（与后端 `restore_sql_backup_tables` 支持范围单一真相）。 */
const TABLE_RESTORE_SUPPORTED_KINDS = new Set<ConnectionSummary["kind"]>([
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
]);

/** 数据库定时备份任务与恢复管理弹窗（备份只读导出，恢复走 L1/L2 风控）。 */
export function DbBackupModal({
  connections,
  defaultConnectionId,
  onClose,
  onNotify,
  onRequestRisk,
}: DbBackupModalProps) {
  const dbConns = useMemo(
    () => connections.filter((c) => supportsSqlBackup(c.kind)),
    [connections],
  );
  const initialConnId =
    defaultConnectionId && dbConns.some((c) => c.id === defaultConnectionId)
      ? defaultConnectionId
      : (dbConns[0]?.id ?? "");
  const [jobs, setJobs] = useState<DbBackupJob[]>([]);
  const [name, setName] = useState("");
  const [connId, setConnId] = useState(initialConnId);
  const [database, setDatabase] = useState("");
  const [intervalHours, setIntervalHours] = useState(24);
  const [scheduleKind, setScheduleKind] = useState<DbBackupScheduleKind>("interval");
  const [timeOfDay, setTimeOfDay] = useState("02:00");
  const [weekday, setWeekday] = useState(1);
  const [timezone, setTimezone] = useState("UTC");
  const [outputDir, setOutputDir] = useState("");
  const [retention, setRetention] = useState(7);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [restoreFile, setRestoreFile] = useState("");
  const [restoreTables, setRestoreTables] = useState("");
  const [restoreConnId, setRestoreConnId] = useState(initialConnId);
  const [restoreRunning, setRestoreRunning] = useState(false);
  const [restoreTaskId, setRestoreTaskId] = useState<string | null>(null);
  const [restoreProgress, setRestoreProgress] = useState<{
    message: string;
    current: number;
    total: number;
  } | null>(null);
  const failedJobs = jobs.filter((j) => j.lastStatus === "error");
  const restoreTargetConn = dbConns.find((c) => c.id === restoreConnId);
  const tableRestoreSupported = Boolean(
    restoreTargetConn && TABLE_RESTORE_SUPPORTED_KINDS.has(restoreTargetConn.kind),
  );

  const load = useCallback(async () => {
    try {
      setJobs(await oxiBridge.dbListBackupJobs());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const saveJob = async () => {
    if (!name.trim() || !connId) {
      setError("请填写任务名称并选择目标连接");
      return;
    }
    if (!outputDir.trim()) {
      setError("请填写备份文件保存目录（可点右侧按钮选择目录）");
      return;
    }
    const scheduleError = validateBackupScheduleInput({
      scheduleKind,
      timeOfDay,
      weekday,
      timezone,
    });
    if (scheduleError) {
      setError(scheduleError);
      return;
    }
    try {
      await oxiBridge.dbSaveBackupJob({
        name: name.trim(),
        connectionId: connId,
        database: database.trim(),
        intervalHours,
        scheduleKind,
        timeOfDay: scheduleKind === "daily" || scheduleKind === "weekly" ? timeOfDay : null,
        weekday: scheduleKind === "weekly" ? weekday : null,
        timezone: timezone.trim() || "UTC",
        outputDir: outputDir.trim(),
        retentionCount: retention,
        enabled: true,
      });
      setName("");
      onNotify("已保存定时备份任务");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runNow = async (job: DbBackupJob) => {
    setRunningId(job.id);
    setError(null);
    try {
      const res = await oxiBridge.dbRunBackupJobNow(job.id);
      onNotify(res.message);
      await load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onNotify(`备份失败：${msg}`);
      await load();
    } finally {
      setRunningId(null);
    }
  };

  const removeJob = async (id: string) => {
    await oxiBridge.dbDeleteBackupJob(id);
    await load();
  };

  const pickFolder = async (setter: (p: string) => void) => {
    const picked = await oxiBridge.pickDirectory({
      title: "选择备份保存目录",
      initialDir: outputDir.trim() || null,
    });
    if (picked) setter(picked);
  };

  const handleRestore = async () => {
    if (!restoreFile.trim() || !restoreConnId) return;
    const targetConn = dbConns.find((c) => c.id === restoreConnId);
    if (!targetConn) return;
    if (targetConn.readOnly) {
      setError("恢复目标连接已开启只读模式，无法写入；请选择可写连接作为恢复目标");
      return;
    }
    const tables = tableRestoreSupported
      ? restoreTables
          .split(/[\n,;]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
      : [];
    setRestoreRunning(true);
    setError(null);
    // 风控预览命令与整库恢复保持同一格式：预评估扫描原始备份文件，与后端扫描过滤后文件同一口径
    const req: RiskAssessInput = {
      domain: "sql",
      command: `IMPORT SQL FILE ${restoreFile.trim()}`,
      env: targetConn.env,
      targetName: targetConn.name,
      dialect: targetConn.kind,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      const run = async (phrase?: string) => {
        // 风控确认弹窗确认后真正开始执行：恢复运行态，禁用重复点击并显示进度条/取消按钮
        setRestoreRunning(true);
        const taskId =
          tables.length > 0
            ? `table-restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
            : null;
        setRestoreTaskId(taskId);
        setRestoreProgress(null);
        try {
          const res =
            tables.length > 0 && taskId
              ? await oxiBridge.dbRestoreSqlBackupTables(
                  {
                    connectionId: targetConn.id,
                    database: targetConn.database ?? null,
                    filePath: restoreFile.trim(),
                    tables,
                    confirmed: true,
                    confirmPhrase: phrase ?? null,
                    taskId,
                  },
                  taskId,
                  (progress) =>
                    setRestoreProgress({
                      message: progress.message,
                      current: progress.current,
                      total: progress.total,
                    }),
                )
              : await oxiBridge.dbRestoreSqlBackup({
                  connectionId: targetConn.id,
                  database: targetConn.database ?? null,
                  filePath: restoreFile.trim(),
                  continueOnError: false,
                  confirmed: true,
                  confirmPhrase: phrase ?? null,
                });
          onNotify(`恢复完成：${res.message}`);
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setRestoreRunning(false);
          setRestoreTaskId(null);
          setRestoreProgress(null);
        }
      };
      if (assessment.requiresConfirmation && onRequestRisk) {
        onRequestRisk(req, assessment, (p) => run(p));
        setRestoreRunning(false);
      } else {
        await run();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setRestoreRunning(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="数据库定时备份"
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-slate-100">数据库定时备份与恢复</h3>
          </div>
          <button
            type="button"
            aria-label="关闭定时备份"
            onClick={onClose}
            className="rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            关闭
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-auto p-5 text-xs">
          {error && (
            <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-400">
              {error}
            </div>
          )}
          {failedJobs.length > 0 && (
            <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-red-300">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-3.5 w-3.5" />
                最近有 {failedJobs.length} 个定时备份任务失败
              </div>
              {failedJobs.map((job) => (
                <div key={job.id} className="mt-1 font-mono text-2xs">
                  {job.name}：{job.recentRuns[0]?.message ?? "未知错误"}
                </div>
              ))}
            </div>
          )}
          {dbConns.length === 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-300">
              当前没有支持 SQL 备份/恢复的数据库连接（仅支持 MySQL / MariaDB / PostgreSQL / SQLite / ClickHouse / SQL Server / Oracle）。
            </div>
          )}

          <section className="rounded-xl border border-slate-800 bg-panel p-3.5">
            <h4 className="mb-2.5 font-semibold text-slate-200">新建定时备份任务</h4>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
              <input
                aria-label="备份任务名称"
                placeholder="任务名称（如：生产库每日备份）"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100 outline-none focus:border-accent"
              />
              <select
                aria-label="备份目标连接"
                value={connId}
                onChange={(e) => setConnId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100 outline-none focus:border-accent"
              >
                {dbConns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.kind})
                  </option>
                ))}
              </select>
              <input
                aria-label="备份数据库名"
                placeholder="数据库名（留空导出默认库）"
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <select
                aria-label="调度方式"
                value={scheduleKind}
                onChange={(e) => setScheduleKind(e.target.value as DbBackupScheduleKind)}
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
              >
                <option value="interval">按间隔（小时）</option>
                <option value="hourly">每小时整点</option>
                <option value="daily">每天定时</option>
                <option value="weekly">每周定时</option>
              </select>
              {scheduleKind === "interval" ? (
                <select
                  aria-label="备份间隔"
                  value={intervalHours}
                  onChange={(e) => setIntervalHours(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
                >
                  <option value={1}>每 1 小时</option>
                  <option value={6}>每 6 小时</option>
                  <option value={12}>每 12 小时</option>
                  <option value={24}>每天一次（24h）</option>
                  <option value={168}>每周一次（168h）</option>
                </select>
              ) : scheduleKind === "hourly" ? null : (
                <input
                  aria-label="执行时间"
                  type="time"
                  value={timeOfDay}
                  onChange={(e) => setTimeOfDay(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
                />
              )}
              {scheduleKind === "weekly" && (
                <select
                  aria-label="执行星期"
                  value={weekday}
                  onChange={(e) => setWeekday(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
                >
                  {BACKUP_WEEKDAY_LABELS.map((label, idx) => (
                    <option key={label} value={idx}>
                      每{label}
                    </option>
                  ))}
                </select>
              )}
              {scheduleKind !== "interval" && (
                <input
                  aria-label="时区"
                  placeholder="UTC 或 UTC+08:00"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="w-32 rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-accent"
                />
              )}
              <input
                aria-label="保留份数"
                type="number"
                min={1}
                max={200}
                value={retention}
                onChange={(e) => setRetention(Number(e.target.value) || 1)}
                title="自动清理超出数量的旧备份"
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
              />
              <div className="flex gap-1.5">
                <input
                  aria-label="备份保存目录"
                  placeholder="备份文件保存目录"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100 outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => void pickFolder(setOutputDir)}
                  className="shrink-0 rounded-lg border border-slate-700 px-2 text-2xs text-slate-300 hover:bg-elevated"
                >
                  选择
                </button>
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void saveJob()}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                添加定时任务
              </button>
            </div>
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between">
              <h4 className="font-semibold text-slate-200">已配置任务（{jobs.length}）</h4>
              <button
                type="button"
                onClick={() => void load()}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-2xs text-slate-400 hover:bg-elevated"
              >
                <RefreshCw className="h-3 w-3" />
                刷新
              </button>
            </div>
            {jobs.length === 0 ? (
              <p className="rounded-xl border border-slate-800 bg-panel p-4 text-center text-slate-500">
                暂无定时备份任务，配置后客户端在运行时会自动按计划备份并清理旧文件
              </p>
            ) : (
              <div className="space-y-2">
                {jobs.map((job) => (
                  <div
                    key={job.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-panel px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-slate-100">
                        {job.name}
                        <span className="ml-2 font-normal text-2xs text-slate-400">
                          {describeBackupSchedule(job)} · 保留 {job.retentionCount} 份
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-2xs text-slate-500">{job.outputDir}</div>
                      {job.recentRuns[0] && (
                        <div
                          className={`mt-1 text-2xs ${job.recentRuns[0].success ? "text-emerald-400" : "text-red-400"}`}
                        >
                          最近：{job.recentRuns[0].message}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={runningId === job.id}
                        onClick={() => void runNow(job)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-2xs text-slate-200 hover:bg-elevated disabled:opacity-50"
                      >
                        <Play className="h-3 w-3" />
                        {runningId === job.id ? "执行中..." : "立即备份"}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除任务 ${job.name}`}
                        onClick={() => void removeJob(job.id)}
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-red-500/10 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3.5">
            <h4 className="mb-2 flex items-center gap-1.5 font-semibold text-amber-200">
              <HardDriveDownload className="h-3.5 w-3.5" />
              从 SQL 备份文件恢复（强制风控确认）
            </h4>
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label="备份 SQL 文件路径"
                placeholder="选择或粘贴 .sql 备份文件路径"
                value={restoreFile}
                onChange={(e) => setRestoreFile(e.target.value)}
                className="min-w-[200px] flex-1 rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-slate-100"
              />
              <button
                type="button"
                onClick={() => void (async () => {
                  const picked = await oxiBridge.pickOpenFile({
                    title: "选择备份 SQL 文件",
                    filterName: "SQL 备份文件",
                    filterSpec: "*.sql",
                  });
                  if (picked) setRestoreFile(picked);
                })()}
                className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-slate-300 hover:bg-elevated"
              >
                选择文件
              </button>
              <select
                aria-label="恢复目标连接"
                value={restoreConnId}
                onChange={(e) => setRestoreConnId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-slate-100"
              >
                {dbConns.map((c) => (
                  <option key={c.id} value={c.id}>
                    恢复到：{c.name}
                  </option>
                ))}
              </select>
              <input
                aria-label="按表恢复表名"
                disabled={!tableRestoreSupported}
                placeholder={
                  tableRestoreSupported
                    ? "仅恢复指定表（逗号分隔留空整库）"
                    : "按表恢复仅支持 MySQL / MariaDB / PostgreSQL / SQLite"
                }
                value={restoreTables}
                onChange={(e) => setRestoreTables(e.target.value)}
                title={
                  tableRestoreSupported
                    ? "填写表名（如 orders, users 或 schema.orders）时仅恢复这些表的 DDL 与数据；留空恢复整库"
                    : `当前恢复目标（${restoreTargetConn?.kind ?? "未知引擎"}）不支持按表恢复，仅可整库恢复`
                }
                className="w-56 rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:border-accent disabled:cursor-not-allowed disabled:opacity-50"
              />
              <button
                type="button"
                disabled={restoreRunning || !restoreFile.trim()}
                onClick={() => void handleRestore()}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-100 hover:bg-amber-500/25 disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" />
                {restoreRunning ? "恢复中..." : "恢复备份"}
              </button>
              {restoreRunning && restoreTaskId && (
                <button
                  type="button"
                  aria-label="取消按表恢复"
                  onClick={() => {
                    const tid = restoreTaskId;
                    if (!tid) return;
                    void oxiBridge
                      .dbCancelSqlIo(tid)
                      .then((ok) => onNotify(ok ? "已请求取消按表恢复" : "任务已结束或无法取消"));
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 font-medium text-red-300 hover:bg-red-500/20"
                >
                  取消恢复
                </button>
              )}
            </div>
            {restoreRunning && restoreTaskId && restoreProgress && (
              <div role="status" className="mt-2 space-y-1 text-2xs text-slate-300">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate">{restoreProgress.message}</span>
                  <span className="shrink-0 font-mono tabular-nums">
                    {restoreProgress.current}/{restoreProgress.total}
                  </span>
                </div>
                <div className="h-1 overflow-hidden rounded bg-elevated">
                  <div
                    className="h-full bg-accent transition-[width]"
                    style={{
                      width: `${restoreProgress.total > 0 ? Math.min(100, Math.round((restoreProgress.current / restoreProgress.total) * 100)) : 0}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </ModalBackdrop>
  );
}
