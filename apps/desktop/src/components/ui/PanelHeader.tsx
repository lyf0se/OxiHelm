import type { ReactNode } from "react";
import { cn } from "./cn";

export interface PanelHeaderProps {
  title: string;
  count?: number;
  icon?: ReactNode;
  subtitle?: string;
  actions?: ReactNode;
  bordered?: boolean;
  className?: string;
}

/**
 * 统一侧栏/子面板头部：规范标题、计数与右侧操作间距，保持全应用视觉节律一致。
 */
export function PanelHeader({
  title,
  count,
  icon,
  subtitle,
  actions,
  bordered = false,
  className,
}: PanelHeaderProps) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 px-3.5 py-2.5",
        bordered && "border-b border-slate-800",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {icon && <span className="flex shrink-0 items-center text-accent">{icon}</span>}
        <h2 className="truncate text-ui-sm font-semibold tracking-tight text-slate-100">
          {title}
        </h2>
        {count !== undefined && (
          <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-2xs font-medium tabular-nums text-slate-400">
            {count}
          </span>
        )}
        {subtitle && (
          <span className="truncate text-2xs text-slate-500">{subtitle}</span>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}
