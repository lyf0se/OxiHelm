import { useCallback, useRef, useState } from "react";
import { oxiBridge } from "../../lib/bridge";

/** 单个查询标签正在执行的任务状态。 */
export interface TabExecutionEntry {
  /** 本次执行的唯一令牌，防止旧执行收尾时误清新执行的运行态。 */
  token: string;
  /** 当前语句的取消注册 ID（供停止按钮调用 `dbCancelQuery`）。 */
  queryId: string;
}

export type ParallelExecutionEntries = Record<string, TabExecutionEntry>;

/** 运行态映射键：连接 ID + 查询标签 ID（不同连接的同名标签互不影响）。 */
export function executionKey(connId: string, tabId: string): string {
  return `${connId}::${tabId}`;
}

/**
 * 多标签并行 SQL 执行状态管理：
 * - 每个查询标签独立维护运行令牌与当前语句 queryId，互不阻塞；
 * - 标签关闭或连接关闭时取消对应查询并立即清理运行态；
 * - 仅清理自身条目，不影响其它标签的运行态或结果。
 */
export function useParallelSqlExecution() {
  const [entries, setEntries] = useState<ParallelExecutionEntries>({});
  const entriesRef = useRef<ParallelExecutionEntries>({});
  const commit = useCallback((next: ParallelExecutionEntries) => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const begin = useCallback(
    (connId: string, tabId: string, token: string) => {
      commit({
        ...entriesRef.current,
        [executionKey(connId, tabId)]: { token, queryId: "" },
      });
    },
    [commit],
  );

  const setQueryId = useCallback(
    (connId: string, tabId: string, token: string, queryId: string) => {
      const key = executionKey(connId, tabId);
      const current = entriesRef.current[key];
      if (!current || current.token !== token) return;
      commit({ ...entriesRef.current, [key]: { token, queryId } });
    },
    [commit],
  );

  const end = useCallback(
    (connId: string, tabId: string, token: string) => {
      const key = executionKey(connId, tabId);
      const current = entriesRef.current[key];
      if (!current || current.token !== token) return;
      const next = { ...entriesRef.current };
      delete next[key];
      commit(next);
    },
    [commit],
  );

  const isRunning = useCallback((connId: string, tabId: string): boolean => {
    return Boolean(entriesRef.current[executionKey(connId, tabId)]);
  }, []);

  /** 判断某次执行令牌是否仍是该标签的当前运行任务（停止/重跑后旧响应即失效）。 */
  const isCurrentToken = useCallback((connId: string, tabId: string, token: string): boolean => {
    return entriesRef.current[executionKey(connId, tabId)]?.token === token;
  }, []);

  const tabIdsFor = useCallback((connId: string): string[] => {
    const prefix = `${connId}::`;
    return Object.keys(entriesRef.current)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }, []);

  /** 关闭标签时：取消该标签在途查询并清理其运行态（不影响同连接其它标签）。 */
  const cancelAndClearTab = useCallback(
    (connId: string, tabId: string) => {
      const key = executionKey(connId, tabId);
      const current = entriesRef.current[key];
      if (current?.queryId) {
        void Promise.resolve(oxiBridge.dbCancelQuery(current.queryId)).catch(() => false);
      }
      if (!current) return;
      const next = { ...entriesRef.current };
      delete next[key];
      commit(next);
    },
    [commit],
  );

  /** 关闭连接时：取消该连接所有标签的在途查询并清理运行态。 */
  const cancelAndClearConnection = useCallback(
    (connId: string) => {
      const prefix = `${connId}::`;
      const next: ParallelExecutionEntries = {};
      let changed = false;
      for (const [key, entry] of Object.entries(entriesRef.current)) {
        if (key.startsWith(prefix)) {
          changed = true;
          if (entry.queryId) {
            void Promise.resolve(oxiBridge.dbCancelQuery(entry.queryId)).catch(() => false);
          }
        } else {
          next[key] = entry;
        }
      }
      if (changed) commit(next);
    },
    [commit],
  );

  return {
    entries,
    begin,
    setQueryId,
    end,
    isRunning,
    isCurrentToken,
    tabIdsFor,
    cancelAndClearTab,
    cancelAndClearConnection,
  };
}
