import { useCallback } from "react";
import { blockReadOnlyWrite } from "./readOnly";
import { buildDraftRowsFromClone, buildDraftRowsFromMatrix } from "./bulkRowDrafts";
import type { DraftRowsContext } from "./bulkRowDrafts";
import type { PendingInsertRowSpec } from "../devSqlMutation";
import type { DevTab } from "./helpers";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/** 表网格 TSV 批量粘贴 / 克隆行 → 追加待提交新增草稿行的 Hook。 */
export interface TableDraftRowInsertionArgs {
  connection: ConnectionSummary | null;
  activeTab: DevTab | null;
  setPendingInsertsByTab: Dispatch<SetStateAction<Record<string, PendingInsertRowSpec[]>>>;
  onNotify: (msg: string) => void;
  nextTempId: () => string;
}

export function useTableDraftRowInsertion({
  connection,
  activeTab,
  setPendingInsertsByTab,
  onNotify,
  nextTempId,
}: TableDraftRowInsertionArgs) {
  const buildContext = useCallback((): DraftRowsContext | null => {
    if (!connection || !activeTab || activeTab.kind !== "table") return null;
    const columns =
      activeTab.result && activeTab.result.columns.length > 0
        ? activeTab.result.columns
        : (activeTab.structure?.columns.map((c) => c.name) ?? []);
    if (columns.length === 0) return null;
    const colMetaMap = new Map<string, DbColumnMeta>();
    for (const col of activeTab.structure?.columns ?? []) {
      colMetaMap.set(col.name, col);
    }
    return { kind: connection.kind, columns, colMetaMap, nextTempId };
  }, [connection, activeTab, nextTempId]);

  const appendDrafts = useCallback(
    (tabId: string, drafts: PendingInsertRowSpec[], label: string) => {
      if (drafts.length === 0) return;
      setPendingInsertsByTab((prev) => ({
        ...prev,
        [tabId]: [...(prev[tabId] ?? []), ...drafts],
      }));
      onNotify(`已新增 ${drafts.length} 行待提交草稿（${label}），提交变更时统一风控确认`);
    },
    [setPendingInsertsByTab, onNotify],
  );

  const guard = useCallback(
    (actionLabel: string): DraftRowsContext | null => {
      if (!connection || !activeTab || activeTab.kind !== "table" || activeTab.isView) return null;
      if (blockReadOnlyWrite(connection, actionLabel, onNotify)) return null;
      const ctx = buildContext();
      if (!ctx) onNotify("未能获取表字段列表，请先刷新表结构后重试");
      return ctx;
    },
    [connection, activeTab, buildContext, onNotify],
  );

  const handleBulkPasteRows = useCallback(
    (rows: string[][], startColIndex: number) => {
      const ctx = guard("批量粘贴新增");
      if (!ctx || !activeTab || activeTab.kind !== "table") return;
      appendDrafts(activeTab.id, buildDraftRowsFromMatrix(ctx, rows, startColIndex), "粘贴");
    },
    [guard, activeTab, appendDrafts],
  );

  const handleCloneRows = useCallback(
    (rows: unknown[][], startColIndex: number) => {
      const ctx = guard("克隆行");
      if (!ctx || !activeTab || activeTab.kind !== "table") return;
      appendDrafts(activeTab.id, buildDraftRowsFromClone(ctx, rows, startColIndex), "克隆");
    },
    [guard, activeTab, appendDrafts],
  );

  return { handleBulkPasteRows, handleCloneRows };
}
