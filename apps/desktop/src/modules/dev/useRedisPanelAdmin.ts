import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { oxiBridge } from "../../lib/bridge";
import {
  REDIS_CURSOR_PAGE_SIZE,
  buildBatchDeleteRiskCommand,
  initialTtlDraft,
  mergeRedisKeyPages,
  normalizeSlowlogEntries,
  parseTtlInput,
} from "./redisAdmin";
import type {
  ConnectionSummary,
  RedisKeyDetail,
  RedisKeyEntry,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";
import type { RedisSlowlogEntry } from "../../types/redisAdmin";

/** 待用户确认的 Redis 写操作风控请求。 */
export interface PendingRedisRisk {
  request: RiskAssessInput;
  assessment: RiskAssessment;
  execute: (confirmed: boolean, phrase?: string) => Promise<void>;
}

export interface RedisPanelAdminArgs {
  connection: ConnectionSummary;
  activeRedisDb: number;
  redisPattern: string;
  redisKeys: RedisKeyEntry[];
  selectedRedisKey: RedisKeyDetail | null;
  readOnly: boolean;
  /** 重新读取当前选中键详情（TTL 修改后刷新）。 */
  onRefreshKeyDetail: (key: string) => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Redis 面板管理能力 Hook：游标分页扫描（加载更多）、多选批量删除、直接改 TTL 与慢日志。
 * 写操作统一经 `assessCommandRisk` 预评估；需要确认时弹出 `RiskConfirmModal` 后带 confirmed/phrase 重试。
 */
export function useRedisPanelAdmin({
  connection,
  activeRedisDb,
  redisPattern,
  redisKeys,
  selectedRedisKey,
  readOnly,
  onRefreshKeyDetail,
}: RedisPanelAdminArgs) {
  const scopeKey = `${connection.id}|${activeRedisDb}|${redisPattern}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  const [pageKeys, setPageKeys] = useState<RedisKeyEntry[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string>("0");
  // 本面板内已成功删除的键：在外部 props 刷新前先从列表与详情中隐藏，避免陈旧状态继续展示
  const [removedKeys, setRemovedKeys] = useState<Set<string>>(new Set());
  const [cursorScanning, setCursorScanning] = useState(false);
  const [cursorScanned, setCursorScanned] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedKeySet, setSelectedKeySet] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingRisk, setPendingRisk] = useState<PendingRedisRisk | null>(null);

  const [ttlEditing, setTtlEditing] = useState(false);
  const [ttlInput, setTtlInput] = useState("");
  const [ttlPermanent, setTtlPermanent] = useState(false);
  const [ttlBusy, setTtlBusy] = useState(false);
  const [ttlError, setTtlError] = useState<string | null>(null);

  const [slowlogOpen, setSlowlogOpen] = useState(false);
  const [slowlogCount, setSlowlogCountState] = useState(20);
  const [slowlogEntries, setSlowlogEntries] = useState<RedisSlowlogEntry[]>([]);
  const [slowlogLoading, setSlowlogLoading] = useState(false);
  const [slowlogError, setSlowlogError] = useState<string | null>(null);

  // 切换连接 / 逻辑库 / SCAN 模式：重置游标分页与选择状态
  useEffect(() => {
    setPageKeys(null);
    setNextCursor("0");
    setRemovedKeys(new Set());
    setCursorScanned(false);
    setCursorScanning(false);
    setLoadingMore(false);
    setSelectedKeySet(new Set());
    setError(null);
    setNotice(null);
    setTtlEditing(false);
    setTtlError(null);
    setSlowlogOpen(false);
    setSlowlogEntries([]);
    setSlowlogError(null);
  }, [scopeKey]);

  // 外部刷新键列表（DevWorkbench 重新扫描/删除键后 props 身份变化）：退出游标分页模式，回落到 props 列表
  useEffect(() => {
    setPageKeys(null);
    setNextCursor("0");
    setRemovedKeys(new Set());
    setSelectedKeySet(new Set());
  }, [redisKeys]);

  // 已删除的当前选中键：立即隐藏详情与 TTL 编辑入口，避免展示过期/已不存在的键
  const visibleSelectedKey = useMemo(
    () => (selectedRedisKey && !removedKeys.has(selectedRedisKey.key) ? selectedRedisKey : null),
    [selectedRedisKey, removedKeys],
  );
  const selectedKeyName = visibleSelectedKey?.key ?? null;
  useEffect(() => {
    setTtlEditing(false);
    setTtlError(null);
  }, [selectedKeyName]);

  const displayKeys = useMemo(
    () => (pageKeys ?? redisKeys).filter((entry) => !removedKeys.has(entry.key)),
    [pageKeys, redisKeys, removedKeys],
  );
  const displayKeysRef = useRef(displayKeys);
  displayKeysRef.current = displayKeys;
  const slowlogCountRef = useRef(slowlogCount);
  slowlogCountRef.current = slowlogCount;

  const scanPage = useCallback(
    async (cursor: string) => {
      const page = await oxiBridge.redisScanKeysPage(
        {
          connectionId: connection.id,
          pattern: redisPattern,
          count: REDIS_CURSOR_PAGE_SIZE,
          db: activeRedisDb,
        },
        cursor,
      );
      // 游标按十进制字符串透传（后端 u64 游标可能超过 JS 安全整数范围）
      const rawCursor = page?.nextCursor;
      const normalizedCursor =
        typeof rawCursor === "string" ? rawCursor.trim() : String(rawCursor ?? "").trim();
      return {
        entries: Array.isArray(page?.entries) ? page.entries : [],
        nextCursor: normalizedCursor === "" ? "0" : normalizedCursor,
      };
    },
    [connection.id, redisPattern, activeRedisDb],
  );

  const refreshFirstPage = useCallback(async () => {
    const requestScope = scopeRef.current;
    try {
      const page = await scanPage("0");
      if (scopeRef.current !== requestScope) return;
      setPageKeys(page.entries);
      setNextCursor(page.nextCursor);
      setCursorScanned(true);
    } catch (e) {
      if (scopeRef.current === requestScope) setError(errorText(e));
    }
  }, [scanPage]);

  const handleScanClick = useCallback(async () => {
    if (cursorScanning) return;
    const requestScope = scopeRef.current;
    setCursorScanning(true);
    setError(null);
    setNotice(null);
    try {
      const page = await scanPage("0");
      if (scopeRef.current !== requestScope) return;
      setPageKeys(page.entries);
      setNextCursor(page.nextCursor);
      setCursorScanned(true);
      setRemovedKeys(new Set());
      setSelectedKeySet(new Set());
    } catch (e) {
      if (scopeRef.current === requestScope) setError(errorText(e));
    } finally {
      if (scopeRef.current === requestScope) setCursorScanning(false);
    }
  }, [cursorScanning, scanPage]);

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || nextCursor === "0" || nextCursor === "") return;
    const requestScope = scopeRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await scanPage(nextCursor);
      if (scopeRef.current !== requestScope) return;
      // 空页 + 非零游标（稀疏 MATCH）同样保留已收集键，仅推进游标继续后续页
      setPageKeys((prev) => mergeRedisKeyPages(prev ?? displayKeysRef.current, page.entries));
      setNextCursor(page.nextCursor);
      setCursorScanned(true);
    } catch (e) {
      if (scopeRef.current === requestScope) setError(errorText(e));
    } finally {
      if (scopeRef.current === requestScope) setLoadingMore(false);
    }
  }, [loadingMore, nextCursor, scanPage]);

  const toggleKeySelected = useCallback((key: string) => {
    setSelectedKeySet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleAllKeys = useCallback((keys: RedisKeyEntry[]) => {
    setSelectedKeySet((prev) => {
      const allSelected = keys.length > 0 && keys.every((entry) => prev.has(entry.key));
      if (allSelected) return new Set();
      return new Set(keys.map((entry) => entry.key));
    });
  }, []);

  const clearSelection = useCallback(() => setSelectedKeySet(new Set()), []);

  const runWithRisk = useCallback(
    async (command: string, execute: PendingRedisRisk["execute"]) => {
      setError(null);
      setNotice(null);
      try {
        const request: RiskAssessInput = {
          domain: "redis",
          command,
          env: connection.env,
          targetName: connection.name,
        };
        const assessment = await oxiBridge.assessCommandRisk(request);
        if (assessment.requiresConfirmation) {
          setPendingRisk({ request, assessment, execute });
        } else {
          await execute(false);
        }
      } catch (e) {
        setError(errorText(e));
      }
    },
    [connection.env, connection.name],
  );

  const resolveRisk = useCallback(
    (confirmed: boolean, phrase?: string) => {
      const pending = pendingRisk;
      if (!pending) return;
      setPendingRisk(null);
      void pending.execute(confirmed, phrase).catch((e) => setError(errorText(e)));
    },
    [pendingRisk],
  );

  const cancelRisk = useCallback(() => setPendingRisk(null), []);

  const handleDeleteSelected = useCallback(() => {
    if (readOnly) return;
    const keys = Array.from(selectedKeySet.values());
    if (keys.length === 0 || batchDeleting) return;
    void runWithRisk(buildBatchDeleteRiskCommand(keys), async (confirmed, phrase) => {
      const requestScope = scopeRef.current;
      setBatchDeleting(true);
      setError(null);
      try {
        const removed = await oxiBridge.redisDeleteKeys({
          connectionId: connection.id,
          db: activeRedisDb,
          keys,
          confirmed,
          confirmPhrase: phrase ?? null,
        });
        if (scopeRef.current !== requestScope) return;
        // 立即从列表与详情隐藏已删除键（父级 redisKeys props 未必同步刷新）
        setRemovedKeys((prev) => {
          const next = new Set(prev);
          for (const key of keys) next.add(key);
          return next;
        });
        setSelectedKeySet(new Set());
        setNotice(`已删除 ${removed} 个键`);
        await refreshFirstPage();
      } catch (e) {
        if (scopeRef.current === requestScope) setError(errorText(e));
      } finally {
        setBatchDeleting(false);
      }
    });
  }, [
    readOnly,
    selectedKeySet,
    batchDeleting,
    runWithRisk,
    connection.id,
    activeRedisDb,
    refreshFirstPage,
  ]);

  const startTtlEdit = useCallback(() => {
    if (!visibleSelectedKey || readOnly) return;
    const draft = initialTtlDraft(visibleSelectedKey);
    setTtlInput(draft.input);
    setTtlPermanent(draft.permanent);
    setTtlError(null);
    setTtlEditing(true);
  }, [visibleSelectedKey, readOnly]);

  const cancelTtlEdit = useCallback(() => {
    setTtlEditing(false);
    setTtlError(null);
  }, []);

  const submitTtlEdit = useCallback(() => {
    if (!visibleSelectedKey || readOnly || ttlBusy) return;
    const parsed = parseTtlInput(ttlInput, ttlPermanent);
    if (!parsed.ok) {
      setTtlError(parsed.error);
      return;
    }
    const detailKey = visibleSelectedKey.key;
    const expireSecs = parsed.expireSecs;
    setTtlError(null);
    const command = expireSecs === null ? `PERSIST ${detailKey}` : `EXPIRE ${detailKey} ${expireSecs}`;
    void runWithRisk(command, async (confirmed, phrase) => {
      setTtlBusy(true);
      setError(null);
      try {
        const applied = await oxiBridge.redisSetKeyTtl({
          connectionId: connection.id,
          db: activeRedisDb,
          key: detailKey,
          expireSecs,
          confirmed,
          confirmPhrase: phrase ?? null,
        });
        if (!applied) {
          setTtlError("键不存在或已过期，TTL 未修改");
          return;
        }
        setTtlEditing(false);
        setNotice(expireSecs === null ? "已设置键永久不过期" : `已设置键 TTL 为 ${expireSecs} 秒`);
        await onRefreshKeyDetail(detailKey);
        await refreshFirstPage();
      } catch (e) {
        setTtlError(errorText(e));
      } finally {
        setTtlBusy(false);
      }
    });
  }, [
    visibleSelectedKey,
    readOnly,
    ttlBusy,
    ttlInput,
    ttlPermanent,
    runWithRisk,
    connection.id,
    activeRedisDb,
    onRefreshKeyDetail,
    refreshFirstPage,
  ]);

  const refreshSlowlog = useCallback(
    async (countOverride?: number) => {
      const count = countOverride ?? slowlogCountRef.current;
      const requestScope = scopeRef.current;
      setSlowlogLoading(true);
      setSlowlogError(null);
      try {
        const raw = await oxiBridge.redisSlowlog(connection.id, activeRedisDb, count);
        if (scopeRef.current !== requestScope) return;
        setSlowlogEntries(normalizeSlowlogEntries(raw));
      } catch (e) {
        if (scopeRef.current !== requestScope) return;
        setSlowlogEntries([]);
        setSlowlogError(errorText(e));
      } finally {
        if (scopeRef.current === requestScope) setSlowlogLoading(false);
      }
    },
    [connection.id, activeRedisDb],
  );

  const openSlowlog = useCallback(() => {
    setSlowlogOpen(true);
    void refreshSlowlog();
  }, [refreshSlowlog]);

  const closeSlowlog = useCallback(() => setSlowlogOpen(false), []);

  const setSlowlogCount = useCallback(
    (count: number) => {
      setSlowlogCountState(count);
      void refreshSlowlog(count);
    },
    [refreshSlowlog],
  );

  const dismissFeedback = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  return {
    displayKeys,
    visibleSelectedKey,
    nextCursor,
    hasMore: nextCursor !== "0" && nextCursor !== "",
    cursorScanning,
    cursorScanned,
    loadingMore,
    handleScanClick,
    handleLoadMore,
    selectedKeySet,
    toggleKeySelected,
    toggleAllKeys,
    clearSelection,
    batchDeleting,
    handleDeleteSelected,
    ttlEditing,
    ttlInput,
    setTtlInput,
    ttlPermanent,
    setTtlPermanent,
    ttlBusy,
    ttlError,
    startTtlEdit,
    cancelTtlEdit,
    submitTtlEdit,
    slowlogOpen,
    slowlogCount,
    setSlowlogCount,
    slowlogEntries,
    slowlogLoading,
    slowlogError,
    openSlowlog,
    closeSlowlog,
    refreshSlowlog,
    notice,
    error,
    dismissFeedback,
    pendingRisk,
    resolveRisk,
    cancelRisk,
  };
}

export type RedisPanelAdmin = ReturnType<typeof useRedisPanelAdmin>;
