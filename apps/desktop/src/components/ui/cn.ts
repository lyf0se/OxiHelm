/**
 * 轻量 Tailwind 类名拼接工具，自动过滤空值与假值。
 */
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}
