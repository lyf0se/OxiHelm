import { useState } from "react";
import { AlertTriangle, CheckCircle2, ShieldAlert, X } from "lucide-react";
import type { RiskAssessInput, RiskAssessment } from "../types/oxihelm";

interface RiskConfirmModalProps {
  request: RiskAssessInput;
  assessment: RiskAssessment;
  onCancel: () => void;
  onConfirm: (confirmPhrase?: string) => void;
}

/**
 * AI 执行三级风控安全确认弹窗（对应 L0 只读 / L1 变更确认 / L2 高危红线拦截）。
 */
export function RiskConfirmModal({
  request,
  assessment,
  onCancel,
  onConfirm,
}: RiskConfirmModalProps) {
  const [typedPhrase, setTypedPhrase] = useState("");

  const isL2 = assessment.level === "l2_destructive";
  const isL1 = assessment.level === "l1_write_change";
  const requiredPhrase = assessment.requiredConfirmPhrase ?? "";
  const canConfirm = !isL2 || typedPhrase.trim() === requiredPhrase;

  const badgeStyle = isL2
    ? "border-red-500/40 bg-red-500/15 text-red-300"
    : isL1
      ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
      : "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div
        className={`w-full max-w-xl rounded-2xl border bg-[#161920] shadow-2xl ${
          isL2
            ? "border-red-500/50"
            : isL1
              ? "border-amber-500/40"
              : "border-emerald-500/40"
        }`}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            {isL2 ? (
              <ShieldAlert className="h-5 w-5 text-red-400" />
            ) : isL1 ? (
              <AlertTriangle className="h-5 w-5 text-amber-400" />
            ) : (
              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
            )}
            <h3 className="text-base font-semibold text-slate-100">
              AI 执行前本地安全复核
            </h3>
            <span className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeStyle}`}>
              {assessment.summary}
            </span>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5 text-sm">
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-800 bg-[#0F1115] px-3.5 py-2.5 text-xs text-slate-300">
            <span>
              目标：<strong className="text-slate-100">{request.targetName}</strong>
            </span>
            <span>·</span>
            <span>
              领域：<strong className="uppercase text-slate-100">{request.domain}</strong>
            </span>
            <span>·</span>
            <span>
              环境：
              <strong
                className={
                  request.env === "prod" ? "text-red-400" : "text-emerald-400"
                }
              >
                {request.env.toUpperCase()}
              </strong>
            </span>
          </div>

          <div>
            <div className="mb-1.5 text-xs font-medium text-slate-400">待执行完整语句</div>
            <pre className="max-h-40 overflow-auto rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-slate-100">
              {request.command}
            </pre>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0F1115]/80 p-3">
            <div className="mb-1.5 text-xs font-medium text-slate-300">
              Rust 本地风控引擎分析依据
            </div>
            <ul className="list-disc space-y-1 pl-4 text-xs text-slate-400">
              {assessment.reasons.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          </div>

          {isL2 && (
            <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3.5">
              <div className="mb-2 text-xs font-medium text-red-200">
                高危红线拦截：请手动输入目标确认词{" "}
                <code className="rounded bg-red-950 px-1.5 py-0.5 font-mono text-red-300">
                  {requiredPhrase}
                </code>{" "}
                以解锁执行按钮
              </div>
              <input
                type="text"
                value={typedPhrase}
                onChange={(e) => setTypedPhrase(e.target.value)}
                placeholder={`请输入 ${requiredPhrase}`}
                className="w-full rounded-lg border border-red-500/40 bg-[#0F1115] px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-red-400"
                autoFocus
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800 px-5 py-3.5">
          <span className="text-[11px] text-slate-500">
            本地风控校验完成，未授权绝不向目标发送任何变更指令
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              取消拦截
            </button>
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => onConfirm(isL2 ? typedPhrase.trim() : undefined)}
              className={`rounded-lg px-4 py-2 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-40 ${
                isL2
                  ? "bg-red-600 hover:bg-red-500"
                  : isL1
                    ? "bg-amber-600 hover:bg-amber-500"
                    : "bg-emerald-600 hover:bg-emerald-500"
              }`}
            >
              {isL2 ? "确认解锁并执行高危操作" : isL1 ? "确认执行变更" : "放行执行"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
