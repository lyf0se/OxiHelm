import { useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import type { RiskAssessInput, RiskAssessment } from "../types/oxihelm";
import { ModalBackdrop } from "./ModalBackdrop";

interface RiskConfirmModalProps {
  request: RiskAssessInput;
  assessment: RiskAssessment;
  onCancel: () => void;
  onConfirm: (confirmPhrase?: string) => void;
}

/**
 * AI 执行三级风控安全确认弹窗（对应 L0 只读 / L1 变更确认 / L2 高危红线拦截）。
 * 采用 5 层信息结构：标题 → 目标/风险徽章 → 待执行代码卡 → 分析依据/口令锁 → 底部操作。
 */
export function RiskConfirmModal({
  request,
  assessment,
  onCancel,
  onConfirm,
}: RiskConfirmModalProps) {
  const [typedPhrase, setTypedPhrase] = useState("");
  const [copied, setCopied] = useState(false);

  const isL2 = assessment.level === "l2_destructive";
  const isL1 = assessment.level === "l1_write_change";
  const requiredPhrase = assessment.requiredConfirmPhrase ?? "";
  const canConfirm = !isL2 || typedPhrase.trim() === requiredPhrase;

  const badgeStyle = isL2
    ? "border-red-500/35 bg-red-500/10 text-red-400"
    : isL1
      ? "border-amber-500/35 bg-amber-500/10 text-amber-400"
      : "border-accent-border bg-accent-soft text-accent";

  const iconBoxStyle = isL2
    ? "bg-red-500/10 text-red-400"
    : isL1
      ? "bg-amber-500/15 text-amber-400"
      : "bg-accent-soft text-accent";

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(request.command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 忽略剪贴板受限环境
    }
  };

  return (
    <ModalBackdrop
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClose={onCancel}
    >
      <div
        className="w-full max-w-[540px] rounded-2xl border border-slate-800 bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 1. 头部栏 */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className={`flex h-8 w-8 items-center justify-center rounded-xl ${iconBoxStyle}`}>
              {isL2 ? (
                <ShieldAlert className="h-4.5 w-4.5" />
              ) : isL1 ? (
                <AlertTriangle className="h-4.5 w-4.5" />
              ) : (
                <Sparkles className="h-4.5 w-4.5" />
              )}
            </span>
            <h3 className="text-[15px] font-bold text-slate-100">
              AI 执行前本地安全复核
            </h3>
          </div>
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onCancel}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5 text-xs">
          {/* 2. 目标与风险等级行 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-800 bg-elevated px-3 py-1 font-mono text-[11px] text-slate-200">
              <span className="uppercase text-slate-500">{request.domain}</span>
              <span className="text-slate-500">/</span>
              <strong className="text-slate-100">{request.targetName}</strong>
              <span className="text-slate-500">·</span>
              <span className={request.env === "prod" ? "font-bold text-red-400" : "text-slate-400"}>
                {request.env.toUpperCase()}
              </span>
            </span>
            <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${badgeStyle}`}>
              {assessment.summary}
            </span>
          </div>

          {/* 3. 待执行完整语句代码卡片 */}
          <div className="overflow-hidden rounded-xl border border-slate-800">
            <div className="flex items-center justify-between border-b border-slate-800 bg-elevated/70 px-3 py-1.5 text-[11px] text-slate-400">
              <span className="font-medium">待执行完整语句</span>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[10px] text-slate-300 hover:bg-elevated"
              >
                {copied ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
                {copied ? "已复制" : "复制"}
              </button>
            </div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all bg-code p-3 font-mono text-xs leading-relaxed text-slate-100">
              {request.command}
            </pre>
          </div>

          {/* 4. 分析依据 */}
          <div className="flex items-start gap-2 rounded-xl border border-slate-800 bg-elevated/40 px-3 py-2.5 text-[11px] text-slate-400">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
            <div className="space-y-1">
              <div className="font-medium text-slate-300">Rust 本地风控引擎分析依据</div>
              <ul className="list-disc space-y-0.5 pl-4">
                {assessment.reasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            </div>
          </div>

          {/* 5. L2 高危口令锁 */}
          {isL2 && (
            <div className="rounded-xl border border-red-500/35 bg-red-500/10 p-3.5">
              <div className="mb-2 text-xs font-medium text-red-300">
                高危红线拦截：请手动输入目标确认词{" "}
                <code className="rounded bg-panel px-1.5 py-0.5 font-mono font-bold text-red-400 ring-1 ring-red-500/30">
                  {requiredPhrase}
                </code>{" "}
                以解锁执行按钮
              </div>
              <input
                type="text"
                value={typedPhrase}
                onChange={(e) => setTypedPhrase(e.target.value)}
                placeholder={`请输入 ${requiredPhrase}`}
                className="w-full rounded-lg border border-red-500/40 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-red-400"
                autoFocus
              />
            </div>
          )}
        </div>

        {/* 底栏操作 */}
        <div className="flex items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5">
          <span className="text-[11px] text-slate-500">
            请核对目标与完整内容，未授权绝不向目标发送变更指令。
          </span>
          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-slate-700 bg-panel px-4 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
            >
              取消拦截
            </button>
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => onConfirm(isL2 ? typedPhrase.trim() : undefined)}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                isL2
                  ? "bg-red-600 text-white hover:bg-red-500"
                  : isL1
                    ? "bg-amber-600 text-white hover:bg-amber-500"
                    : "bg-accent text-accent-fg hover:bg-accent-hover"
              }`}
            >
              {isL2 ? "确认解锁并执行高危操作" : isL1 ? "确认执行变更" : "放行执行"}
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
