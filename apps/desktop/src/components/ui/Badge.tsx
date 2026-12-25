import type { ReactNode } from "react";
import { cn } from "./cn";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

export interface BadgeProps {
  tone?: BadgeTone;
  size?: "sm" | "md";
  mono?: boolean;
  children: ReactNode;
  className?: string;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-elevated text-slate-400 border-slate-800/80",
  accent: "bg-accent-soft text-accent border-accent-border",
  success: "bg-emerald-500/12 text-emerald-400 border-emerald-500/25",
  warning: "bg-amber-500/12 text-amber-400 border-amber-500/25",
  danger: "bg-red-500/14 text-red-400 border-red-500/30",
  info: "bg-sky-500/12 text-sky-400 border-sky-500/25",
};

/**
 * 语义状态徽标：仅用于真实计数、协议/环境标识与安全风险级别，不做无意义装饰。
 */
export function Badge({
  tone = "neutral",
  size = "sm",
  mono = false,
  children,
  className,
}: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border font-semibold tabular-nums leading-none",
        size === "md" ? "px-2 py-1 text-xs" : "px-1.5 py-0.5 text-2xs",
        mono && "font-mono",
        TONE_CLASSES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export interface KbdProps {
  children: ReactNode;
  className?: string;
}

/**
 * 快捷键按键帽：用于导航提示、命令面板与快捷操作说明。
 */
export function Kbd({ children, className }: KbdProps) {
  return (
    <kbd
      className={cn(
        "inline-flex shrink-0 items-center rounded border border-slate-700/80 bg-elevated/80 px-1.5 py-0.5 font-mono text-2xs font-medium leading-none text-slate-400",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
