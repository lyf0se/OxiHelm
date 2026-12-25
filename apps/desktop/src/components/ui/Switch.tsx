import { cn } from "./cn";

export interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
  className?: string;
}

/**
 * 统一开关控件：兼容无障碍 role="switch" 与键盘焦点规范。
 */
export function Switch({
  checked,
  disabled = false,
  ariaLabel,
  onToggle,
  className,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45",
        checked ? "bg-accent" : "bg-slate-600/40",
        className,
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform duration-150",
          checked ? "translate-x-4" : "translate-x-0",
        )}
      />
    </button>
  );
}
