import { useEffect, useRef, useState } from "react";
import { Check, Layers, Play, RotateCcw } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import type { DbMultiQueryResult } from "../../types/multiQuery";
import type {
  ConnectionKind,
  EnvironmentTag,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";

export interface MultiResultAndTxPanelProps {
  connectionId: string;
  database?: string;
  defaultSql: string;
  /** 真实连接环境标签（禁止前端硬编码 `dev`，用于服务端风控确认上下文）。 */
  connectionEnv: EnvironmentTag;
  /** 真实连接名称（用于 L2 高危确认口令与弹窗展示）。 */
  connectionName: string;
  /** 连接驱动类型（用于 SQL 方言解析，如 `postgres` / `mysql` / `sqlite`）。 */
  connectionKind?: ConnectionKind;
  /** 连接是否处于只读模式（只读时禁用「开启事务 BEGIN」）。 */
  readOnly?: boolean;
  onNotify?: (message: string) => void;
}

interface PendingRiskConfirm {
  request: RiskAssessInput;
  assessment: RiskAssessment;
  run: (confirmed: boolean, phrase?: string) => Promise<void>;
}

/** 原生多结果集与手动事务（BEGIN/COMMIT/ROLLBACK）操作面板。 */
export function MultiResultAndTxPanel({
  connectionId,
  database,
  defaultSql,
  connectionEnv,
  connectionName,
  connectionKind,
  readOnly = false,
  onNotify,
}: MultiResultAndTxPanelProps) {
  const [open, setOpen] = useState(false);
  const [sql, setSql] = useState(defaultSql);
  const [busy, setBusy] = useState(false);
  const [multiResult, setMultiResult] = useState<DbMultiQueryResult | null>(null);
  const [activeSet, setActiveSet] = useState(0);
  const [txId, setTxId] = useState<string | null>(null);
  const [txFeedback, setTxFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingRisk, setPendingRisk] = useState<PendingRiskConfirm | null>(null);
  const txIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;

  // 事务状态绑定当前连接：组件卸载（切换连接/关闭面板）时自动回滚未提交事务，避免隐藏泄漏
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = txIdRef.current;
      txIdRef.current = null;
      if (active) {
        void Promise.resolve(oxiBridge.dbRollbackTransaction(active)).catch(() => {});
        notifyRef.current?.(`连接已切换或面板关闭，已自动回滚未提交事务 ${active}`);
      }
    };
  }, []);

  const assessAndRun = async (
    sqlText: string,
    executor: (confirmed: boolean, phrase?: string) => Promise<void>,
  ) => {
    setError(null);
    setBusy(true);
    try {
      const request: RiskAssessInput = {
        domain: "sql",
        command: sqlText,
        env: connectionEnv,
        targetName: connectionName,
        dialect: connectionKind ?? null,
      };
      const assessment = await oxiBridge.assessCommandRisk(request);
      if (assessment.requiresConfirmation) {
        setPendingRisk({ request, assessment, run: executor });
        setBusy(false);
      } else {
        await executor(false);
        setBusy(false);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onNotify?.(`执行失败：${msg}`);
      setBusy(false);
    }
  };

  const showResultSets = (res: DbMultiQueryResult, feedback: string) => {
    setMultiResult(res);
    setActiveSet(0);
    setTxFeedback(feedback);
  };

  const runMulti = () => {
    void assessAndRun(sql, async (confirmed, phrase) => {
      try {
        const res = await oxiBridge.dbExecuteMultiResult({
          connectionId,
          database: database || null,
          sql,
          confirmed,
          confirmPhrase: phrase ?? null,
        });
        showResultSets(res, res.message);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        onNotify?.(`执行失败：${msg}`);
      }
    });
  };

  const runInTx = () => {
    if (!txId) return;
    void assessAndRun(sql, async (confirmed, phrase) => {
      try {
        const res = await oxiBridge.dbExecuteInTransaction({
          txId,
          connectionId,
          sql,
          confirmed,
          confirmPhrase: phrase ?? null,
        });
        showResultSets(res, res.message);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        onNotify?.(`事务内执行失败：${msg}`);
      }
    });
  };

  const beginTx = async () => {
    if (readOnly) {
      onNotify?.("当前连接为只读模式，已禁止开启事务（可在连接设置中关闭只读）");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const info = await oxiBridge.dbBeginTransaction(connectionId, database || null);
      if (!mountedRef.current) {
        // BEGIN 请求在面板卸载（切换连接）后才返回：立即回滚服务端会话，杜绝无人回收的泄漏事务
        void Promise.resolve(oxiBridge.dbRollbackTransaction(info.txId)).catch(() => {});
        notifyRef.current?.(`面板已关闭，已自动回滚刚开启的事务 ${info.txId}`);
        return;
      }
      if (info.connectionId !== connectionId) {
        // 极少数交叉竞态下立刻回滚，绝不复用其他连接的会话
        void Promise.resolve(oxiBridge.dbRollbackTransaction(info.txId)).catch(() => {});
        throw new Error("返回的事务会话不属于当前连接，已自动回滚");
      }
      txIdRef.current = info.txId;
      setTxId(info.txId);
      setTxFeedback(`已开启手动事务 ${info.txId}（15 分钟无操作自动回滚）`);
      onNotify?.("已开启手动事务会话");
    } catch (e) {
      if (!mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onNotify?.(`开启事务失败：${msg}`);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const finishTx = async (commit: boolean) => {
    if (!txId) return;
    setBusy(true);
    try {
      const res = commit
        ? await oxiBridge.dbCommitTransaction(txId)
        : await oxiBridge.dbRollbackTransaction(txId);
      txIdRef.current = null;
      setTxId(null);
      setTxFeedback(res.message);
      onNotify?.(res.message);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onNotify?.(`事务结束失败：${msg}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shrink-0 border-t border-slate-800 bg-panel px-3 py-1.5 text-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 font-medium text-slate-300 hover:text-slate-100"
        >
          <Layers className="h-3 w-3 text-accent" />
          <span>原生多结果集 / 手动事务</span>
          {txId && (
            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">事务进行中</span>
          )}
        </button>
        {open && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSql(defaultSql)}
              className="rounded border border-slate-700 px-2 py-0.5 text-slate-400 hover:bg-elevated"
            >
              填入当前 SQL
            </button>
            <button
              type="button"
              disabled={busy || !sql.trim()}
              onClick={runMulti}
              className="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 font-medium text-accent-fg disabled:opacity-50"
            >
              <Play className="h-3 w-3" />
              原生多结果执行
            </button>
            {!txId ? (
              <button
                type="button"
                disabled={busy || readOnly}
                title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                onClick={() => void beginTx()}
                className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-amber-200 hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                开启事务 BEGIN
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy || !sql.trim()}
                  onClick={runInTx}
                  className="rounded border border-slate-700 px-2 py-0.5 text-slate-200 hover:bg-elevated disabled:opacity-50"
                >
                  在事务中执行
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void finishTx(true)}
                  className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Check className="h-3 w-3" />
                  提交 COMMIT
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void finishTx(false)}
                  className="inline-flex items-center gap-1 rounded border border-red-500/40 px-2 py-0.5 text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                >
                  <RotateCcw className="h-3 w-3" />
                  回滚 ROLLBACK
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {open && (
        <div className="mt-2 space-y-2">
          <textarea
            aria-label="多结果或事务 SQL"
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            rows={2}
            className="w-full rounded-lg border border-slate-700 bg-code px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
          {error && <div className="text-red-400">{error}</div>}
          {txFeedback && <div className="text-emerald-300">{txFeedback}</div>}
          {multiResult && multiResult.results.length > 0 && (
            <div className="rounded-lg border border-slate-800 bg-surface">
              <div className="flex flex-wrap gap-1 border-b border-slate-800 px-2 py-1">
                {multiResult.results.map((set, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setActiveSet(idx)}
                    className={`rounded px-2 py-0.5 ${
                      activeSet === idx ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated"
                    }`}
                  >
                    结果 {idx + 1}
                    {set.columns.length > 0 ? ` (${set.rows.length}行)` : ` (影响${set.affectedRows})`}
                  </button>
                ))}
              </div>
              <div className="max-h-44 overflow-auto">
                {multiResult.results[activeSet]?.columns.length ? (
                  <table className="w-full text-left font-mono text-2xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400">
                        {multiResult.results[activeSet].columns.map((c, i) => (
                          <th key={i} className="px-2 py-1">
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {multiResult.results[activeSet].rows.map((row, ri) => (
                        <tr key={ri} className="border-b border-slate-800/50 text-slate-200">
                          {row.map((cell, ci) => (
                            <td key={ci} className="px-2 py-1">
                              {cell === null ? "NULL" : String(cell)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="px-2 py-2 text-slate-400">
                    写入完成，影响行数：{multiResult.results[activeSet]?.affectedRows ?? 0}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.request}
          assessment={pendingRisk.assessment}
          onCancel={() => setPendingRisk(null)}
          onConfirm={(phrase) => {
            const pending = pendingRisk;
            setPendingRisk(null);
            setBusy(true);
            void pending.run(true, phrase).finally(() => setBusy(false));
          }}
        />
      )}
    </div>
  );
}
