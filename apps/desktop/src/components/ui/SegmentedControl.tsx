import type { ReactNode } from "react";
import { cn } from "./cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  badge?: string | number;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: "xs" | "sm" | "md";
  fullWidth?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * 统一分段选择器：用于筛选切换、子模式导航与视图切换，避免杂乱的边框按钮墙。
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = "sm",
  fullWidth = false,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const itemSizeCls =
    size === "xs"
      ? "px-2 py-1 text-2xs gap-1 rounded-md"
      : size === "md"
        ? "px-3 py-1.5 text-ui-sm gap-1.5 rounded-lg"
        : "px-2.5 py-1 text-xs gap-1.5 rounded-md";

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center gap-0.5 rounded-lg bg-elevated/85 p-0.5",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex cursor-pointer items-center justify-center whitespace-nowrap font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
              fullWidth && "flex-1",
              itemSizeCls,
              active
                ? "bg-panel font-semibold text-accent shadow-2xs"
                : "text-slate-500 hover:text-slate-100",
            )}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.badge !== undefined && (
              <span
                className={cn(
                  "font-mono text-2xs tabular-nums",
                  active ? "text-accent/80" : "text-slate-500",
                )}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
