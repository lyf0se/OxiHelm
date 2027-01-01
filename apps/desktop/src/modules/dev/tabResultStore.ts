import { useCallback, useState } from "react";
import type { ExplainPanelState } from "./ExplainPlanPanel";
import type { SqlResultEntry } from "./SqlResultPanel";

/** 结果区状态作用域键：按连接 + 标签隔离，避免并行标签互相覆盖结果与执行计划。 */
export function resultScopeKey(connId: string, tabId: string): string {
  return `${connId}::${tabId}`;
}

const EMPTY_RESULTS: SqlResultEntry[] = [];

/** 按标签作用域隔离的查询结果 / 活动结果索引 / 视图模式 / EXPLAIN 状态存储。 */
export interface TabResultStore {
  setResults(scope: string, entries: SqlResultEntry[]): void;
  setActiveIdx(scope: string, idx: number): void;
  setViewMode(scope: string, mode: "results" | "explain"): void;
  setExplain(scope: string, state: ExplainPanelState): void;
  updateExplain(scope: string, updater: (cur: ExplainPanelState) => ExplainPanelState): void;
  clearExplain(scope: string): void;
  clearScope(scope: string): void;
  resultsFor(scope: string): SqlResultEntry[];
  activeIdxFor(scope: string): number;
  viewModeFor(scope: string): "results" | "explain";
  explainFor(scope: string): ExplainPanelState | null;
}

export function useTabResultStore(): TabResultStore {
  const [resultsByScope, setResultsByScope] = useState<Record<string, SqlResultEntry[]>>({});
  const [activeIdxByScope, setActiveIdxByScope] = useState<Record<string, number>>({});
  const [viewModeByScope, setViewModeByScope] = useState<Record<string, "results" | "explain">>(
    {},
  );
  const [explainByScope, setExplainByScope] = useState<Record<string, ExplainPanelState>>({});

  const setResults = useCallback((scope: string, entries: SqlResultEntry[]) => {
    setResultsByScope((prev) => ({ ...prev, [scope]: entries }));
  }, []);

  const setActiveIdx = useCallback((scope: string, idx: number) => {
    setActiveIdxByScope((prev) => ({ ...prev, [scope]: idx }));
  }, []);

  const setViewMode = useCallback((scope: string, mode: "results" | "explain") => {
    setViewModeByScope((prev) => ({ ...prev, [scope]: mode }));
  }, []);

  const setExplain = useCallback((scope: string, state: ExplainPanelState) => {
    setExplainByScope((prev) => ({ ...prev, [scope]: state }));
  }, []);

  const updateExplain = useCallback(
    (scope: string, updater: (cur: ExplainPanelState) => ExplainPanelState) => {
      setExplainByScope((prev) => {
        const cur = prev[scope];
        if (!cur) return prev;
        return { ...prev, [scope]: updater(cur) };
      });
    },
    [],
  );

  const clearExplain = useCallback((scope: string) => {
    setExplainByScope((prev) => {
      if (!(scope in prev)) return prev;
      const next = { ...prev };
      delete next[scope];
      return next;
    });
  }, []);

  const clearScope = useCallback((scope: string) => {
    setResultsByScope((prev) => {
      if (!(scope in prev)) return prev;
      const next = { ...prev };
      delete next[scope];
      return next;
    });
    setActiveIdxByScope((prev) => {
      if (!(scope in prev)) return prev;
      const next = { ...prev };
      delete next[scope];
      return next;
    });
    setViewModeByScope((prev) => {
      if (!(scope in prev)) return prev;
      const next = { ...prev };
      delete next[scope];
      return next;
    });
    setExplainByScope((prev) => {
      if (!(scope in prev)) return prev;
      const next = { ...prev };
      delete next[scope];
      return next;
    });
  }, []);

  const resultsFor = useCallback(
    (scope: string) => resultsByScope[scope] ?? EMPTY_RESULTS,
    [resultsByScope],
  );
  const activeIdxFor = useCallback(
    (scope: string) => activeIdxByScope[scope] ?? 0,
    [activeIdxByScope],
  );
  const viewModeFor = useCallback(
    (scope: string): "results" | "explain" => viewModeByScope[scope] ?? "results",
    [viewModeByScope],
  );
  const explainFor = useCallback(
    (scope: string) => explainByScope[scope] ?? null,
    [explainByScope],
  );

  return {
    setResults,
    setActiveIdx,
    setViewMode,
    setExplain,
    updateExplain,
    clearExplain,
    clearScope,
    resultsFor,
    activeIdxFor,
    viewModeFor,
    explainFor,
  };
}
