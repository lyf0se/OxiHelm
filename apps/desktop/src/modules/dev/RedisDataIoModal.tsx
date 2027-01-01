import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeftRight, Download, FolderOpen, Loader2, Upload, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { oxiBridge } from "../../lib/bridge";
import { REDIS_DB_INDICES } from "./helpers";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import type { ConnectionSummary, DbSqlIoProgress, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";

type RedisIoTask = "transfer" | "backup" | "restore";

interface PendingRisk {
  request: RiskAssessInput;
  assessment: RiskAssessment;
  run: (phrase?: string) => Promise<void>;
}

export interface RedisDataIoModalProps {
  connection: ConnectionSummary;
  activeDb: number;
  onClose: () => void;
  onDone?: () => void;
  onNotify?: (message: string) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fileNameOf(path: string): string {
  const parts = path.trim().split(/[\\/]/);
  return parts[parts.length - 1] || "redis-backup";
}

/**
 * Redis 备份 / 还原 / 跨库迁移弹窗：全部经核心 `DUMP` + `RESTORE` 保真通道执行，
 * 写入类操作（还原 / 迁移）先经风控预评估并按需弹出 L2 确认口令弹窗，支持进度与取消。
 */
export function RedisDataIoModal({
  connection,
  activeDb,
  onClose,
  onDone,
  onNotify,
}: RedisDataIoModalProps) {
  const [tab, setTab] = useState<RedisIoTask>("transfer");
  const [redisConnections, setRedisConnections] = useState<ConnectionSummary[]>([connection]);
  const [targetConnId, setTargetConnId] = useState(connection.id);
  const [targetDb, setTargetDb] = useState(activeDb === 0 ? 1 : 0);
  const [pattern, setPattern] = useState("*");
  const [replace, setReplace] = useState(false);
  const [deleteSource, setDeleteSource] = useState(false);
  const [backupPath, setBackupPath] = useState("");
  const [restorePath, setRestorePath] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<DbSqlIoProgress | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingRisk, setPendingRisk] = useState<PendingRisk | null>(null);
  const taskIdRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void oxiBridge
      .listConnections()
      .then((list) => {
        if (cancelled) return;
        const redisList = list.filter((c) => c.kind === "redis");
        if (redisList.some((c) => c.id === connection.id)) {
          setRedisConnections(redisList);
        }
      })
      .catch(() => {
        // 列表加载失败时仍可使用当前连接
      });
    return () => {
      cancelled = true;
    };
  }, [connection.id]);

  const targetConn =
    redisConnections.find((c) => c.id === targetConnId) ?? connection;
  // 还原写入当前 connection，迁移才写入 targetConn；只读保护与风控语境必须按实际写入连接判定
  const activeWriteConn = tab === "restore" ? connection : targetConn;
  const readOnlyTarget = isReadOnlyConnection(activeWriteConn);
  const readOnlySourceBlocked =
    tab === "transfer" && deleteSource && isReadOnlyConnection(connection);
  const effectivePattern = pattern.trim() || "*";
  const sameDbTarget =
    tab === "transfer" && targetConn.id === connection.id && targetDb === activeDb;

  const riskContext = useMemo(() => {
    if (tab === "restore") {
      return { env: connection.env, name: connection.name };
    }
    if (tab === "transfer" && deleteSource && connection.env === "prod") {
      return { env: connection.env, name: connection.name };
    }
    return { env: targetConn.env, name: targetConn.name };
  }, [tab, deleteSource, connection.env, connection.name, targetConn.env, targetConn.name]);

  const riskCommand = useMemo(() => {
    if (tab === "restore") {
      const base = `RESTORE ${fileNameOf(restorePath)} 0 payload${replace ? " REPLACE" : ""}`;
      return base;
    }
    const base = `RESTORE ${effectivePattern} 0 payload${replace ? " REPLACE" : ""}`;
    return deleteSource ? `${base}\nDEL ${effectivePattern}` : base;
  }, [tab, restorePath, replace, effectivePattern, deleteSource]);

  const nextTaskId = (kind: RedisIoTask) =>
    `redis-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const runBackup = async () => {
    const outputPath = backupPath.trim();
    if (!outputPath) {
      setError("请先选择或填写备份文件保存路径");
      return;
    }
    setError(null);
    setResult(null);
    setBusy(true);
    const taskId = nextTaskId("backup");
    taskIdRef.current = taskId;
    try {
      const res = await oxiBridge.redisBackupToFile(
        { connectionId: connection.id, db: activeDb, pattern: effectivePattern, outputPath },
        taskId,
        setProgress,
      );
      setResult(res.message);
      onNotify?.(res.message);
      onDone?.();
    } catch (e) {
      const msg = errorText(e);
      setError(msg);
      onNotify?.(`Redis 备份失败：${msg}`);
    } finally {
      taskIdRef.current = null;
      setBusy(false);
    }
  };

  const executeWrite = async (kind: "transfer" | "restore", confirmed: boolean, phrase?: string) => {
    setPendingRisk(null);
    setError(null);
    setResult(null);
    setBusy(true);
    const taskId = nextTaskId(kind);
    taskIdRef.current = taskId;
    try {
      const res =
        kind === "restore"
          ? await oxiBridge.redisRestoreFromFile(
              {
                connectionId: connection.id,
                db: activeDb,
                filePath: restorePath.trim(),
                replace,
                confirmed,
                confirmPhrase: phrase ?? null,
              },
              taskId,
              setProgress,
            )
          : await oxiBridge.redisTransferKeys(
              {
                sourceConnectionId: connection.id,
                sourceDb: activeDb,
                pattern: effectivePattern,
                targetConnectionId: targetConn.id,
                targetDb,
                replace,
                deleteSource,
                confirmed,
                confirmPhrase: phrase ?? null,
              },
              taskId,
              setProgress,
            );
      setResult(res.message);
      onNotify?.(res.message);
      onDone?.();
    } catch (e) {
      const msg = errorText(e);
      setError(msg);
      onNotify?.(`${kind === "restore" ? "Redis 还原" : "Redis 跨库迁移"}失败：${msg}`);
    } finally {
      taskIdRef.current = null;
      setBusy(false);
    }
  };

  const startWrite = async (kind: "transfer" | "restore") => {
    if (kind === "restore" && !restorePath.trim()) {
      setError("请先选择要还原的 Redis 备份文件");
      return;
    }
    if (kind === "transfer" && sameDbTarget) {
      setError("源与目标是同一连接的同一逻辑库，请选择其他逻辑库或目标连接");
      return;
    }
    if (readOnlyTarget) {
      setError(READ_ONLY_TOOLTIP);
      return;
    }
    if (readOnlySourceBlocked) {
      setError(`源连接为只读，无法执行「迁移后删除源键」：${READ_ONLY_TOOLTIP}`);
      return;
    }
    setError(null);
    setResult(null);
    try {
      const request: RiskAssessInput = {
        domain: "redis",
        command: riskCommand,
        env: riskContext.env,
        targetName: riskContext.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(request);
      if (assessment.requiresConfirmation) {
        setPendingRisk({
          request,
          assessment,
          run: (phrase) => executeWrite(kind, true, phrase),
        });
      } else {
        await executeWrite(kind, false);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const pickBackupPath = async () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const picked = await oxiBridge.pickSaveFile({
      title: "保存 Redis 备份文件",
      defaultName: `redis-backup-${stamp}.oxhredis.jsonl`,
      filterName: "OxiHelm Redis 备份",
      filterSpec: "jsonl,json,oxhredis",
    });
    if (picked) setBackupPath(picked);
  };

  const pickRestorePath = async () => {
    const picked = await oxiBridge.pickOpenFile({
      title: "选择 Redis 备份文件",
      filterName: "OxiHelm Redis 备份",
      filterSpec: "jsonl,json,oxhredis",
    });
    if (picked) setRestorePath(picked);
  };

  const cancelTask = async () => {
    const taskId = taskIdRef.current;
    if (!taskId) return;
    await oxiBridge.redisCancelTask(taskId).catch(() => false);
  };

  const tabs: Array<{ key: RedisIoTask; label: string; icon: typeof ArrowLeftRight }> = [
    { key: "transfer", label: "跨库迁移", icon: ArrowLeftRight },
    { key: "backup", label: "备份", icon: Download },
    { key: "restore", label: "还原", icon: Upload },
  ];
  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : null;

  return (
    <>
      <ModalBackdrop
        onClose={busy ? () => {} : onClose}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      >
        <div
          role="dialog"
          aria-label="Redis 备份与跨库迁移"
          className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <ArrowLeftRight className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-semibold text-slate-100">Redis 备份 / 还原 / 跨库迁移</h3>
              <span className="rounded bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
                {connection.name} · db{activeDb}
              </span>
            </div>
            <button
              type="button"
              title="关闭"
              disabled={busy}
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 bg-elevated/30 px-5 py-2">
            {tabs.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                disabled={busy}
                onClick={() => {
                  setTab(key);
                  setError(null);
                  setResult(null);
                  setProgress(null);
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  tab === key
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                } disabled:opacity-50`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-xs">
            {tab === "transfer" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-2xs text-slate-400">目标连接</span>
                    <select
                      aria-label="目标 Redis 连接"
                      disabled={busy}
                      value={targetConnId}
                      onChange={(e) => setTargetConnId(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
                    >
                      {redisConnections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}（{c.env}）
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-2xs text-slate-400">目标逻辑库</span>
                    <select
                      aria-label="目标逻辑库"
                      disabled={busy}
                      value={targetDb}
                      onChange={(e) => setTargetDb(Number(e.target.value))}
                      className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    >
                      {REDIS_DB_INDICES.map((idx) => (
                        <option key={idx} value={idx}>
                          db{idx}
                          {targetConn.id === connection.id && idx === activeDb ? "（源库）" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-2xs text-slate-400">键匹配模式（SCAN MATCH）</span>
                  <input
                    aria-label="迁移键匹配模式"
                    type="text"
                    disabled={busy}
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value)}
                    placeholder="* 或 user:*"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </label>
                <div className="flex flex-wrap items-center gap-4 text-2xs text-slate-300">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={replace}
                      onChange={(e) => setReplace(e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    <span>覆盖目标已存在键（RESTORE REPLACE）</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={deleteSource}
                      onChange={(e) => setDeleteSource(e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    <span>迁移成功后删除源键（DEL）</span>
                  </label>
                </div>
                {sameDbTarget && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300">
                    源与目标为同一连接的同一逻辑库，请选择其他目标逻辑库或连接。
                  </div>
                )}
                {readOnlySourceBlocked && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300">
                    源连接为只读，无法勾选「迁移成功后删除源键」；请取消勾选或关闭源连接只读模式。
                  </div>
                )}
              </>
            )}

            {tab === "backup" && (
              <>
                <label className="block space-y-1">
                  <span className="text-2xs text-slate-400">键匹配模式（SCAN MATCH）</span>
                  <input
                    aria-label="备份键匹配模式"
                    type="text"
                    disabled={busy}
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value)}
                    placeholder="* 或 user:*"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-2xs text-slate-400">备份文件路径</span>
                  <div className="flex gap-2">
                    <input
                      aria-label="备份文件路径"
                      type="text"
                      disabled={busy}
                      value={backupPath}
                      onChange={(e) => setBackupPath(e.target.value)}
                      placeholder="选择或输入 .oxhredis.jsonl 保存路径"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void pickBackupPath()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      选择文件
                    </button>
                  </div>
                </label>
                <p className="text-2xs text-slate-500">
                  使用 DUMP 原样保存键类型、二进制负载与毫秒级 TTL；写入先落临时文件再原子重命名。
                </p>
              </>
            )}

            {tab === "restore" && (
              <>
                <label className="block space-y-1">
                  <span className="text-2xs text-slate-400">备份文件路径</span>
                  <div className="flex gap-2">
                    <input
                      aria-label="还原文件路径"
                      type="text"
                      disabled={busy}
                      value={restorePath}
                      onChange={(e) => setRestorePath(e.target.value)}
                      placeholder="选择 .oxhredis.jsonl 备份文件"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void pickRestorePath()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      选择文件
                    </button>
                  </div>
                </label>
                <label className="inline-flex items-center gap-1.5 text-2xs text-slate-300">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={replace}
                    onChange={(e) => setReplace(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span>覆盖目标已存在键（RESTORE REPLACE）</span>
                </label>
              </>
            )}

            {readOnlyTarget && tab !== "backup" && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{READ_ONLY_TOOLTIP}</span>
              </div>
            )}

            {progress && busy && (
              <div className="space-y-1 rounded-xl border border-slate-800 bg-panel/70 px-3 py-2.5">
                <div className="flex items-center gap-2 text-2xs text-slate-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                  <span className="min-w-0 flex-1 truncate">{progress.message}</span>
                  {percent !== null && <span className="tabular-nums text-accent">{percent}%</span>}
                </div>
                {percent !== null && (
                  <div className="h-1 overflow-hidden rounded-full bg-elevated">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-150"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            {result && (
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-2xs text-emerald-300">
                {result}
              </div>
            )}
            {error && (
              <div role="alert" className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-2xs text-red-300">
                {error}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-800 px-5 py-3 text-xs">
            <span className="text-2xs text-slate-500">
              迁移 / 还原通过 RESTORE 写入，需经服务端风控确认（L2 输入连接名口令）
            </span>
            <div className="flex items-center gap-2">
              {busy ? (
                <button
                  type="button"
                  onClick={() => void cancelTask()}
                  className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/20"
                >
                  取消任务
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-slate-300 hover:bg-elevated"
                >
                  关闭
                </button>
              )}
              {tab === "backup" ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runBackup()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>{busy ? "备份中..." : "开始备份"}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    busy ||
                    readOnlyTarget ||
                    (tab === "transfer" && (sameDbTarget || readOnlySourceBlocked))
                  }
                  onClick={() => void startWrite(tab)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                >
                  {tab === "transfer" ? <ArrowLeftRight className="h-3.5 w-3.5" /> : <Upload className="h-3.5 w-3.5" />}
                  <span>{busy ? "执行中..." : tab === "transfer" ? "开始迁移" : "开始还原"}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </ModalBackdrop>
      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.request}
          assessment={pendingRisk.assessment}
          onCancel={() => setPendingRisk(null)}
          onConfirm={(phrase) => void pendingRisk.run(phrase)}
        />
      )}
    </>
  );
}
