//! 压测与自动化测试用例生成/断言执行 IPC 命令。

use oxihelm_types::{
    GenerateTestCasesInput, GenerateTestCasesResult, LoadTestInput, LoadTestResult,
    RunTestSuiteInput, TestSuiteRunResult,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(crate) async fn test_run_load_test(
    state: State<'_, AppState>,
    input: LoadTestInput,
) -> Result<LoadTestResult, String> {
    state
        .core
        .test_run_load_test(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn test_stop_load_test(state: State<'_, AppState>) -> Result<bool, String> {
    state.core.test_stop_load_test().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn test_generate_cases(
    state: State<'_, AppState>,
    input: GenerateTestCasesInput,
) -> Result<GenerateTestCasesResult, String> {
    state
        .core
        .test_generate_cases(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn test_run_suite(
    state: State<'_, AppState>,
    input: RunTestSuiteInput,
) -> Result<TestSuiteRunResult, String> {
    state
        .core
        .test_run_suite(input)
        .await
        .map_err(|e| e.to_string())
}
