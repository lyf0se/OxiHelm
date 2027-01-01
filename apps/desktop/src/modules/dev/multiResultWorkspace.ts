import { useEffect, useState } from "react";

/** 「原生多结果集 / 手动事务」工作区的全局展开状态（由 SQL 工具栏入口与结果区共享）。 */

let workspaceOpen = false;
const listeners = new Set<() => void>();

/** 打开或收起多结果/事务工作区（供工具栏按钮与测试调用）。 */
export function setMultiResultWorkspaceOpen(next: boolean): void {
  if (workspaceOpen === next) return;
  workspaceOpen = next;
  for (const listener of listeners) listener();
}

/** 订阅并读取多结果/事务工作区的展开状态。 */
export function useMultiResultWorkspaceOpen(): boolean {
  const [open, setOpen] = useState(workspaceOpen);
  useEffect(() => {
    const listener = () => setOpen(workspaceOpen);
    listeners.add(listener);
    listener();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return open;
}
