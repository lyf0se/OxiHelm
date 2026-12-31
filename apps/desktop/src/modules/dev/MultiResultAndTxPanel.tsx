import { useState } from "react";
import { Check, Layers, Play, RotateCcw, X } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type { DbMultiQueryResult } from "../../types/multiQuery";
import type { DbQueryResult, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";

export interface MultiResultAndTxPanelProps {
  connectionId: string;
  database?: string;
  defaultSql: string;
}

interface PendingConfirm {
  message: string;
  level: RiskAssessment["level"];
  confirmPhraseRequired?: string | null;
  onConfirm: (phrase?: string) => Promise<void>;
}

/** 原生多结果集与手动事务（BEGIN/COMMIT/ROLLBACK）操作面板。 */
export function MultiResultAndTxPanel({
  connectionId,
  database,
  defaultSql,
}: MultiResultAndTxPanelProps) {
  const [open, setOpen] = useState(false);
  const [sql, setSql] = useState(defaultSql);
  const [busy, setBusy] = useState(false);
  const [multiResult, setMultiResult] = useState<DbMultiQueryResult | null>(null);
  const [activeSet, setActiveSet] = useState(0);
  const [txId, setTxId] = useState<string | null>(null);
  const [txFeedback, setTxFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);
  const [phraseInput, setPhraseInput] = useState("");

  const assessAndRun = async (
    sqlText: string,
    executor: (confirmed: boolean, phrase?: string) => Promise<void>,
  ) => {
    setError(null);
    setBusy(true);
    try {
      const req: RiskAssessInput = {
        domain: "sql",
        command: sqlText,
        env: "dev",
        targetName: "当前数据库",
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        setPhraseInput("");
        setConfirmState({
          message: assessment.summary || "该 SQL 需要风控确认",
          level: assessment.level,
          confirmPhraseRequired: assessment.requiredConfirmPhrase,
          onConfirm: async (phrase) => {
            await executor(true, phrase);
          },
        });
        setBusy(false);
      } else {
        await executor(false);
        setBusy(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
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
        setMultiResult(res);
        setActiveSet(0);
        setTxFeedback(res.message);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  };

  const runInTx = () => {
    if (!txId) return;
    void assessAndRun(sql, async (confirmed, phrase) => {
      try {
        const res: DbQueryResult = await oxiBridge.dbExecuteInTransaction({
          txId,
          sql,
          confirmed,
          confirmPhrase: phrase ?? null,
        });
        setTxFeedback(`${res.message}${res.rows.length > 0 ? ` · 首行: ${JSON.stringify(res.rows[0])}` : ""}`);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  };

  const beginTx = async () => {
    setBusy(true);
    setError(null);
    try {
      const info = await oxiBridge.dbBeginTransaction(connectionId, database || null);
      setTxId(info.txId);
      setTxFeedback(`已开启手动事务 ${info.txId}（15 分钟无操作自动回滚）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const finishTx = async (commit: boolean) => {
    if (!txId) return;
    setBusy(true);
    try {
      const res = commit
        ? await oxiBridge.dbCommitTransaction(txId)
        : await oxiBridge.dbRollbackTransaction(txId);
      setTxId(null);
      setTxFeedback(res.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
                disabled={busy}
                onClick={() => void beginTx()}
                className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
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
                      {multiResult.results[activeSet].rows.slice(0, 50).map((row, ri) => (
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

      {confirmState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md space-y-3 rounded-xl border border-slate-700 bg-surface p-4 text-xs shadow-xl">
            <div className="flex items-center justify-between">
              <h4 className="font-semibold text-slate-100">执行 SQL 风控确认</h4>
              <button
                type="button"
                aria-label="取消风控确认"
                onClick={() => setConfirmState(null)}
                className="text-slate-400 hover:text-slate-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="text-slate-300">{confirmState.message}</p>
            <pre className="max-h-32 overflow-auto rounded bg-code p-2 font-mono text-2xs text-slate-400">{sql}</pre>
            {confirmState.level === "l2_destructive" && (
              <input
                aria-label="L2 确认口令"
                placeholder="请输入确认口令"
                value={phraseInput}
                onChange={(e) => setPhraseInput(e.target.value)}
                className="w-full rounded border border-slate-700 bg-elevated px-2 py-1.5 text-slate-100"
              />
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmState(null)}
                className="rounded border border-slate-700 px-3 py-1 text-slate-300"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const pending = confirmState;
                  setConfirmState(null);
                  setBusy(true);
                  void pending
                    .onConfirm(phraseInput || undefined)
                    .finally(() => setBusy(false));
                }}
                className="rounded bg-accent px-3 py-1 font-medium text-accent-fg"
              >
                确认执行
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
