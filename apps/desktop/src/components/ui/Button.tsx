import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "soft";
export type ButtonSize = "xs" | "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "oxi-btn-signal bg-accent text-accent-fg font-semibold hover:bg-accent-hover border border-black/10",
  secondary:
    "bg-panel text-slate-200 font-medium border border-slate-800 shadow-2xs hover:border-slate-700 hover:bg-elevated/70 hover:text-slate-100",
  soft: "bg-accent-soft text-accent font-semibold border border-accent-border hover:bg-accent/18",
  ghost:
    "bg-transparent text-slate-400 font-medium border border-transparent hover:bg-elevated/80 hover:text-slate-100",
  danger:
    "bg-red-500/12 text-red-500 font-semibold border border-red-500/30 hover:bg-red-500/20",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-7 px-2.5 text-2xs gap-1 rounded-lg",
  sm: "h-8 px-3 text-xs gap-1.5 rounded-lg",
  md: "h-9 px-3.5 text-ui-sm gap-1.5 rounded-xl",
};

/**
 * 统一按钮组件：提供 primary / secondary / soft / ghost / danger 五种层级与统一过渡节奏。
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "sm",
    loading = false,
    icon,
    disabled,
    type = "button",
    className,
    children,
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : icon}
      {children}
    </button>
  );
});

export type IconButtonVariant = "ghost" | "subtle" | "danger";
export type IconButtonSize = "xs" | "sm" | "md";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: IconButtonVariant;
  size?: IconButtonSize;
}

const ICON_VARIANT_CLASSES: Record<IconButtonVariant, string> = {
  ghost: "text-slate-400 hover:bg-elevated hover:text-slate-100",
  subtle:
    "border border-slate-800 bg-panel text-slate-400 hover:border-slate-700 hover:text-slate-100",
  danger: "text-slate-400 hover:bg-red-500/15 hover:text-red-500",
};

const ICON_SIZE_CLASSES: Record<IconButtonSize, string> = {
  xs: "h-6 w-6 rounded-md",
  sm: "h-7 w-7 rounded-lg",
  md: "h-8 w-8 rounded-lg",
};

/**
 * 统一图标按钮组件：用于工具栏与列表行悬浮操作。
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { variant = "ghost", size = "sm", type = "button", className, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
        ICON_VARIANT_CLASSES[variant],
        ICON_SIZE_CLASSES[size],
        className,
      )}
      {...rest}
    />
  );
});
