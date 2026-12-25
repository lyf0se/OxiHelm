import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { cn } from "./cn";

export type ToastTone = "success" | "info" | "warning" | "error";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

const TONE_META: Record<
  ToastTone,
  { icon: typeof CheckCircle2; iconClass: string; borderClass: string }
> = {
  success: {
    icon: CheckCircle2,
    iconClass: "text-accent",
    borderClass: "border-slate-700/80",
  },
  info: {
    icon: Info,
    iconClass: "text-sky-400",
    borderClass: "border-sky-500/30",
  },
  warning: {
    icon: AlertTriangle,
    iconClass: "text-amber-400",
    borderClass: "border-amber-500/35",
  },
  error: {
    icon: XCircle,
    iconClass: "text-red-400",
    borderClass: "border-red-500/35",
  },
};

export interface ToastStackProps {
  items: ToastItem[];
  offsetTopClass?: string;
  onDismiss?: (id: number) => void;
}

/**
 * 全局悬浮消息堆叠容器：支持 success / info / warning / error 四种语义，固定于视口正上方居中。
 */
export function ToastStack({
  items,
  offsetTopClass = "top-4",
  onDismiss,
}: ToastStackProps) {
  if (items.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className={cn(
        "pointer-events-none fixed left-1/2 z-[100] flex -translate-x-1/2 flex-col items-center gap-2",
        offsetTopClass,
      )}
    >
      {items.map((item) => {
        const meta = TONE_META[item.tone];
        const Icon = meta.icon;
        return (
          <div
            key={item.id}
            role="status"
            className={cn(
              "oxi-shadow-md pointer-events-auto flex max-w-md items-center gap-2 rounded-xl border bg-surface px-3.5 py-2 text-xs font-medium text-slate-100",
              meta.borderClass,
            )}
          >
            <Icon className={cn("h-4 w-4 shrink-0", meta.iconClass)} />
            <span className="leading-snug">{item.message}</span>
            {onDismiss && (
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => onDismiss(item.id)}
                className="ml-1 flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-slate-500 transition-colors hover:bg-elevated hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
