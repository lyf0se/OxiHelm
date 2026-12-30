/** AI / 离线自动化测试用例生成与断言执行器（Phase 2.5）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  GenerateTestCasesInput,
  GenerateTestCasesResult,
  RunTestSuiteInput,
  TestSuiteRunResult,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const testSuiteBridge = {
  async testGenerateCases(input: GenerateTestCasesInput): Promise<GenerateTestCasesResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<GenerateTestCasesResult>("test_generate_cases", { input });
  },

  async testRunSuite(input: RunTestSuiteInput): Promise<TestSuiteRunResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<TestSuiteRunResult>("test_run_suite", { input });
  },
};
