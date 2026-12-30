/** 高并发 HTTP 压测引擎（Phase 2.3）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  LoadTestInput,
  LoadTestResult,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const loadTestBridge = {
  async testRunLoadTest(input: LoadTestInput): Promise<LoadTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<LoadTestResult>("test_run_load_test", { input });
  },

  async testStopLoadTest(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("test_stop_load_test");
  },
};
