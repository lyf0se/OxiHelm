/**
 * `@replit/codemirror-vim@6.4.0` 运行时导出 `vim(options?)` 扩展，但随包 `dist/index.d.ts`
 * 漏导出该函数（仅导出 Vim 类）。此处补齐缺失的类型声明以通过 TypeScript 检查。
 */
declare module "@replit/codemirror-vim" {
  export function vim(options?: { status?: boolean }): import("@codemirror/state").Extension;
}
