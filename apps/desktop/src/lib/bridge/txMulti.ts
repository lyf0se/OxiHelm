import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./shared";
import type {
  DbMultiQueryInput,
  DbMultiQueryResult,
  DbTxActionResult,
  DbTxExecuteInput,
  DbTxSessionInfo,
} from "../../types/multiQuery";
import type { DbQueryResult } from "../../types/oxihelm";

const DESKTOP_ONLY = "该功能需在桌面端运行";

export const txMultiBridge = {
  async dbExecuteMultiResult(input: DbMultiQueryInput): Promise<DbMultiQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbMultiQueryResult>("db_execute_multi_result", { input });
  },
  async dbBeginTransaction(connectionId: string, database?: string | null): Promise<DbTxSessionInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbTxSessionInfo>("db_begin_transaction", { connectionId, database: database ?? null });
  },
  async dbExecuteInTransaction(input: DbTxExecuteInput): Promise<DbQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbQueryResult>("db_execute_in_transaction", { input });
  },
  async dbCommitTransaction(txId: string): Promise<DbTxActionResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbTxActionResult>("db_commit_transaction", { txId });
  },
  async dbRollbackTransaction(txId: string): Promise<DbTxActionResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    return invoke<DbTxActionResult>("db_rollback_transaction", { txId });
  },
};
