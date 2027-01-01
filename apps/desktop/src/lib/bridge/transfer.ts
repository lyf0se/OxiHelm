import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./shared";
import type {
  TransferDataInput,
  TransferDataResult,
  TransferProgressEvent,
} from "../../types/transfer";

const DESKTOP_ONLY = "数据传输需在桌面端运行";

/** 跨库数据传输桥接：Rust `transfer_runner` 流式执行 + 进度事件订阅 + 任务取消。 */
export const transferBridge = {
  async dbTransferData(
    input: TransferDataInput,
    taskId: string,
    onProgress?: (event: TransferProgressEvent) => void,
  ): Promise<TransferDataResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY);
    const unlisten: UnlistenFn | null = onProgress
      ? await listen<TransferProgressEvent>("db-transfer-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<TransferDataResult>("db_transfer_data", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbCancelTransfer(taskId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_cancel_transfer", { taskId });
  },
};
