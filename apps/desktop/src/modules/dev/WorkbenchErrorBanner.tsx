import { Sparkles, X } from "lucide-react";

/** 工作台顶部错误提示条：展示最近一次错误，并提供 AI 诊断修复与关闭入口。 */
export interface WorkbenchErrorBannerProps {
  error: string;
  aiDiagnosing: boolean;
  canAiDiagnose: boolean;
  onAiDiagnose: () => void;
  onDismiss: () => void;
}

export function WorkbenchErrorBanner({
  error,
  aiDiagnosing,
  canAiDiagnose,
  onAiDiagnose,
  onDismiss,
}: WorkbenchErrorBannerProps) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        {canAiDiagnose && (
          <button
            type="button"
            disabled={aiDiagnosing}
            onClick={onAiDiagnose}
            className="inline-flex items-center gap-1 rounded-md border border-accent/45 bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3" />
            <span>{aiDiagnosing ? "诊断中..." : "AI 诊断修复"}</span>
          </button>
        )}
        <button
          type="button"
          title="关闭错误提示"
          onClick={onDismiss}
          className="rounded p-0.5 text-red-400/80 hover:bg-red-500/20 hover:text-red-300"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
