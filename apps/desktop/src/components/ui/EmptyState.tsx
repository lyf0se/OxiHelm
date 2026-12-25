import type { ReactNode } from "react";
import { cn } from "./cn";

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  children?: ReactNode;
  compact?: boolean;
  className?: string;
}

/**
 * 统一空状态面板：以清晰的图标容器、克制层级与直接动作取代各模块风格各异的虚线占位框。
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  children,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "px-4 py-6" : "px-6 py-12",
        className,
      )}
    >
      {icon && (
        <div
          className={cn(
            "mb-3 flex items-center justify-center rounded-2xl border border-slate-800/90 bg-elevated/65 text-slate-400",
            compact ? "h-10 w-10" : "h-12 w-12",
          )}
        >
          {icon}
        </div>
      )}
      <h3
        className={cn(
          "font-semibold tracking-tight text-slate-100",
          compact ? "text-ui-sm" : "text-ui-base",
        )}
      >
        {title}
      </h3>
      {description && (
        <p
          className={cn(
            "mt-1.5 max-w-sm leading-relaxed text-slate-500",
            compact ? "text-xs" : "text-ui-sm",
          )}
        >
          {description}
        </p>
      )}
      {action && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{action}</div>}
      {children && <div className="mt-4 w-full max-w-md">{children}</div>}
    </div>
  );
}
