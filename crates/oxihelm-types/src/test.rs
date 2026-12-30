use crate::connection::EnvironmentTag;
use crate::http::HttpHeader;
use serde::{Deserialize, Serialize};

// ===========================================================================
// AI / 离线自动化测试用例生成与断言执行器共享模型（Phase 2.5）
// ===========================================================================

/// 自动化测试用例分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TestCaseCategory {
    /// 正向基准验证。
    Positive,
    /// 负向异常/鉴权校验。
    Negative,
    /// 边界空值/极值参数测试。
    Boundary,
    /// 安全防泄露与注入探测。
    Security,
}

/// 接口响应断言类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssertionKind {
    /// HTTP 状态码精确等于期望值（如 `200`）。
    StatusEquals,
    /// HTTP 状态码落在闭区间（如 `200..299`）。
    StatusInRange,
    /// 响应耗时小于指定毫秒数（如 `3000`）。
    ResponseTimeLtMs,
    /// 响应体包含指定子串。
    BodyContains,
    /// 响应体不包含指定子串。
    BodyNotContains,
    /// 指定响应头忽略大小写等于期望值（`target` 为头名）。
    HeaderEquals,
    /// JSON 路径取值精确等于期望值（`target` 为路径，如 `$.data.ok`）。
    JsonPathEquals,
    /// JSON 路径存在且非缺失（`target` 为路径）。
    JsonPathExists,
}

/// 单条断言规则定义。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAssertion {
    /// 断言类型。
    pub kind: AssertionKind,
    /// 断言目标键或路径（仅 Header / JsonPath 类断言需要）。
    pub target: Option<String>,
    /// 期望值文本表示。
    pub expected: String,
}

/// 单条可执行的 API 自动化测试用例。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiTestCase {
    /// 用例唯一 ID。
    pub id: String,
    /// 用例名称。
    pub name: String,
    /// 用例分类。
    pub category: TestCaseCategory,
    /// 用例说明。
    pub description: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 请求头列表。
    pub headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    pub body: Option<String>,
    /// 断言列表。
    pub assertions: Vec<TestAssertion>,
}

/// 生成测试用例输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTestCasesInput {
    /// 基准接口名称。
    pub name: String,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 请求头列表（AI 模式会自动脱敏敏感头）。
    pub headers: Vec<HttpHeader>,
    /// 请求体样本（可选）。
    pub body: Option<String>,
    /// 最近一次响应状态码样本（可选）。
    pub sample_response_status: Option<u16>,
    /// 最近一次响应体样本（可选）。
    pub sample_response_body: Option<String>,
    /// 是否使用已配置的 BYOK 大模型生成（`false` 时使用纯本地离线模板）。
    pub use_ai: bool,
}

/// 生成测试用例输出结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTestCasesResult {
    /// 生成来源（`ai` 或 `offline_template`）。
    pub source: String,
    /// 使用的模型名（离线模式为 `None`）。
    pub model: Option<String>,
    /// 生成的可执行测试用例集合。
    pub cases: Vec<ApiTestCase>,
    /// 提示或脱敏说明（可选）。
    pub notice: Option<String>,
}

/// 执行自动化测试套件输入参数（受 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTestSuiteInput {
    /// 套件名称（用于报告标题与 PROD 风控口令）。
    pub suite_name: String,
    /// 待执行测试用例集合（1..=50 条）。
    pub cases: Vec<ApiTestCase>,
    /// 单用例超时时间（毫秒）。
    pub timeout_ms: Option<u64>,
    /// 是否自动跟随 3xx 重定向。
    pub follow_redirects: bool,
    /// 所属环境标签（PROD 环境一律升级为 L2 红线确认）。
    pub env: EnvironmentTag,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 单条断言执行对比结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionOutcome {
    /// 原断言定义。
    pub assertion: TestAssertion,
    /// 是否通过。
    pub passed: bool,
    /// 实际观测值。
    pub actual: String,
    /// 中文判定说明。
    pub message: String,
}

/// 单条测试用例执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseRunResult {
    /// 用例 ID。
    pub case_id: String,
    /// 用例名称。
    pub case_name: String,
    /// 用例分类。
    pub category: TestCaseCategory,
    /// HTTP 方法。
    pub method: String,
    /// 目标 URL。
    pub url: String,
    /// 用例整体是否通过（无请求异常且全部断言通过）。
    pub passed: bool,
    /// HTTP 响应状态码（网络异常时为 0）。
    pub status: u16,
    /// 请求耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 网络/执行异常消息（可选）。
    pub error: Option<String>,
    /// 逐条断言结果明细。
    pub assertion_results: Vec<AssertionOutcome>,
    /// 响应体截断预览。
    pub response_preview: String,
}

/// 测试套件汇总报告结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSuiteRunResult {
    /// 套件名称。
    pub suite_name: String,
    /// 总用例数。
    pub total_cases: usize,
    /// 通过用例数。
    pub passed_cases: usize,
    /// 失败用例数。
    pub failed_cases: usize,
    /// 通过率百分比（0..=100）。
    pub pass_rate_pct: f64,
    /// 累计执行耗时（毫秒）。
    pub total_elapsed_ms: u64,
    /// 每条用例详细结果。
    pub results: Vec<TestCaseRunResult>,
    /// 自动生成的中文 Markdown 测试报告全文。
    pub markdown_report: String,
}
