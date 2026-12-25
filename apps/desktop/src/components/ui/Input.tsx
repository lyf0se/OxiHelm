import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import { Search, X } from "lucide-react";
import { cn } from "./cn";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  uiSize?: "sm" | "md";
  leading?: ReactNode;
  trailing?: ReactNode;
  containerClassName?: string;
}

/**
 * 统一单行文本输入框：收敛边框色、背景色与聚焦高亮行为。
 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { uiSize = "sm", leading, trailing, containerClassName, className, ...rest },
  ref,
) {
  const heightCls = uiSize === "md" ? "h-9 text-sm rounded-xl" : "h-8 text-xs rounded-lg";

  if (!leading && !trailing) {
    return (
      <input
        ref={ref}
        className={cn(
          "w-full border border-slate-800 bg-panel px-2.5 text-slate-100 placeholder:text-slate-500 outline-none transition-colors duration-150 focus:border-accent disabled:cursor-not-allowed disabled:opacity-50",
          heightCls,
          className,
        )}
        {...rest}
      />
    );
  }

  return (
    <div className={cn("relative flex items-center", containerClassName)}>
      {leading && (
        <span className="pointer-events-none absolute left-2.5 flex items-center text-slate-500">
          {leading}
        </span>
      )}
      <input
        ref={ref}
        className={cn(
          "w-full border border-slate-800 bg-panel text-slate-100 placeholder:text-slate-500 outline-none transition-colors duration-150 focus:border-accent disabled:cursor-not-allowed disabled:opacity-50",
          heightCls,
          leading ? "pl-8" : "pl-2.5",
          trailing ? "pr-7" : "pr-2.5",
          className,
        )}
        {...rest}
      />
      {trailing && <span className="absolute right-1.5 flex items-center">{trailing}</span>}
    </div>
  );
});

export interface SearchInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "size"> {
  value: string;
  onChange: (value: string) => void;
  uiSize?: "sm" | "md";
  containerClassName?: string;
}

/**
 * 统一搜索输入框：自带左侧放大镜图标与右侧一键清空按钮。
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onChange, uiSize = "sm", containerClassName, className, ...rest },
  ref,
) {
  return (
    <Input
      ref={ref}
      type="text"
      uiSize={uiSize}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      leading={<Search className="h-3.5 w-3.5" />}
      trailing={
        value ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => onChange("")}
            className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-slate-500 transition-colors hover:bg-elevated hover:text-slate-200"
          >
            <X className="h-3 w-3" />
          </button>
        ) : undefined
      }
      containerClassName={containerClassName}
      className={className}
      {...rest}
    />
  );
});
