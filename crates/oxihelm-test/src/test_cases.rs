//! 离线启发式 API 测试用例生成与自动化断言执行器。
//!
//! 覆盖：
//! - 纯本地离线生成正向/负向/边界/安全 4 类可执行用例（零网络、零 AI Key 也可立即使用）；
//! - 内置轻量 JSON 路径提取（`$.data.items[0].id`、`data.ok` 等）与 8 种断言判定；
//! - 顺序执行套件（1..=50 条）、汇总通过率并导出中文 Markdown 测试报告。

use std::time::Instant;

use chrono::Utc;
use oxihelm_types::{
    ApiTestCase, AssertionKind, AssertionOutcome, EnvironmentTag, GenerateTestCasesInput,
    GenerateTestCasesResult, HttpHeader, HttpRequestInput, HttpResponseResult, OxiError, OxiResult,
    RunTestSuiteInput, TestAssertion, TestCaseCategory, TestCaseRunResult, TestSuiteRunResult,
};
use reqwest::Url;
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::http_client::send_request;

/// 单次测试套件最多允许执行的用例数量。
const MAX_SUITE_CASES: usize = 50;
/// 报告中响应体预览最大字符数。
const RESPONSE_PREVIEW_CHARS: usize = 400;

/// 基于接口请求信息与可选响应样本，离线生成 4 类高质量自动化测试用例。
pub fn generate_offline_test_cases(
    input: &GenerateTestCasesInput,
) -> OxiResult<GenerateTestCasesResult> {
    let raw_url = input.url.trim();
    if raw_url.is_empty() {
        return Err(OxiError::Validation("目标 URL 不能为空".to_string()));
    }
    let parsed_url =
        Url::parse(raw_url).map_err(|e| OxiError::Validation(format!("目标 URL 格式非法: {e}")))?;
    if !matches!(parsed_url.scheme(), "http" | "https") {
        return Err(OxiError::Validation(format!(
            "仅支持 http/https 协议，不支持 `{}`",
            parsed_url.scheme()
        )));
    }

    let method = input.method.trim().to_uppercase();
    if reqwest::Method::from_bytes(method.as_bytes()).is_err() {
        return Err(OxiError::Validation(format!(
            "不支持的 HTTP 方法: {method}"
        )));
    }

    let is_write = !matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS");
    let base_name = if input.name.trim().is_empty() {
        parsed_url.path().to_string()
    } else {
        input.name.trim().to_string()
    };

    // 1. 正向基准验证
    let mut pos_assertions = vec![match input.sample_response_status {
        Some(code) => TestAssertion {
            kind: AssertionKind::StatusEquals,
            target: None,
            expected: code.to_string(),
        },
        None => TestAssertion {
            kind: AssertionKind::StatusInRange,
            target: None,
            expected: "200..299".to_string(),
        },
    }];
    pos_assertions.push(TestAssertion {
        kind: AssertionKind::ResponseTimeLtMs,
        target: None,
        expected: "3000".to_string(),
    });
    if let Some(sample_body) = input.sample_response_body.as_deref() {
        if let Ok(JsonValue::Object(map)) = serde_json::from_str::<JsonValue>(sample_body) {
            if let Some(first_key) = map.keys().next() {
                pos_assertions.push(TestAssertion {
                    kind: AssertionKind::JsonPathExists,
                    target: Some(format!("$.{first_key}")),
                    expected: "true".to_string(),
                });
            }
        }
    }
    let positive_case = ApiTestCase {
        id: Uuid::new_v4().to_string(),
        name: format!("{base_name} · 正向基准"),
        category: TestCaseCategory::Positive,
        description: "使用当前合法请求参数验证服务可用性、响应状态与延迟".to_string(),
        method: method.clone(),
        url: raw_url.to_string(),
        headers: input.headers.clone(),
        body: input.body.clone(),
        assertions: pos_assertions,
    };

    // 2. 负向鉴权 / 非法载荷 / 不存在路径校验
    let has_auth_header = input.headers.iter().any(|h| {
        h.enabled && {
            let k = h.key.to_ascii_lowercase();
            k == "authorization" || k == "x-api-key" || k == "cookie"
        }
    });
    let negative_case = if has_auth_header {
        let stripped_headers: Vec<HttpHeader> = input
            .headers
            .iter()
            .filter(|h| {
                let k = h.key.to_ascii_lowercase();
                k != "authorization" && k != "x-api-key" && k != "cookie"
            })
            .cloned()
            .collect();
        ApiTestCase {
            id: Uuid::new_v4().to_string(),
            name: format!("{base_name} · 缺失鉴权拦截"),
            category: TestCaseCategory::Negative,
            description: "移除鉴权请求头，校验服务端返回 4xx 未授权/拒绝访问".to_string(),
            method: method.clone(),
            url: raw_url.to_string(),
            headers: stripped_headers,
            body: input.body.clone(),
            assertions: vec![TestAssertion {
                kind: AssertionKind::StatusInRange,
                target: None,
                expected: "400..499".to_string(),
            }],
        }
    } else if is_write {
        ApiTestCase {
            id: Uuid::new_v4().to_string(),
            name: format!("{base_name} · 畸形 JSON 容错"),
            category: TestCaseCategory::Negative,
            description: "发送语法错误的 JSON 请求体，预期服务端返回 4xx 而非 500".to_string(),
            method: method.clone(),
            url: raw_url.to_string(),
            headers: input.headers.clone(),
            body: Some("{invalid_json".to_string()),
            assertions: vec![TestAssertion {
                kind: AssertionKind::StatusInRange,
                target: None,
                expected: "400..499".to_string(),
            }],
        }
    } else {
        let mut not_found_url = parsed_url.clone();
        let base_path = not_found_url.path().trim_end_matches('/');
        not_found_url.set_path(&format!("{base_path}/__oxihelm_not_found_probe"));
        ApiTestCase {
            id: Uuid::new_v4().to_string(),
            name: format!("{base_name} · 不存在资源探测"),
            category: TestCaseCategory::Negative,
            description: "访问不存在子路径，校验返回 4xx 且不触发服务端内部错误".to_string(),
            method: method.clone(),
            url: not_found_url.to_string(),
            headers: input.headers.clone(),
            body: None,
            assertions: vec![TestAssertion {
                kind: AssertionKind::StatusInRange,
                target: None,
                expected: "400..499".to_string(),
            }],
        }
    };

    // 3. 边界空值 / 空参数校验
    let (boundary_url, boundary_body, boundary_desc) = if is_write {
        (
            raw_url.to_string(),
            Some("{}".to_string()),
            "提交空 JSON 对象 `{}`，验证服务端参数校验不发生 5xx 崩溃",
        )
    } else {
        let mut b_url = parsed_url.clone();
        b_url
            .query_pairs_mut()
            .append_pair("limit", "0")
            .append_pair("page", "-1");
        (
            b_url.to_string(),
            None,
            "传入极值分页参数 `limit=0&page=-1`，验证接口稳定不返回 5xx",
        )
    };
    let boundary_case = ApiTestCase {
        id: Uuid::new_v4().to_string(),
        name: format!("{base_name} · 边界空值参数"),
        category: TestCaseCategory::Boundary,
        description: boundary_desc.to_string(),
        method: method.clone(),
        url: boundary_url,
        headers: input.headers.clone(),
        body: boundary_body,
        assertions: vec![
            TestAssertion {
                kind: AssertionKind::StatusInRange,
                target: None,
                expected: "200..499".to_string(),
            },
            TestAssertion {
                kind: AssertionKind::ResponseTimeLtMs,
                target: None,
                expected: "5000".to_string(),
            },
        ],
    };

    // 4. 安全防信息泄露探测
    let mut sec_url = parsed_url;
    sec_url
        .query_pairs_mut()
        .append_pair("oxi_probe", "' OR '1'='1");
    let security_case = ApiTestCase {
        id: Uuid::new_v4().to_string(),
        name: format!("{base_name} · 异常堆栈防泄露"),
        category: TestCaseCategory::Security,
        description: "附加特殊字符探测参数，确保响应体不暴露内部堆栈或数据库报错信息".to_string(),
        method,
        url: sec_url.to_string(),
        headers: input.headers.clone(),
        body: input.body.clone(),
        assertions: vec![
            TestAssertion {
                kind: AssertionKind::BodyNotContains,
                target: None,
                expected: "stack trace".to_string(),
            },
            TestAssertion {
                kind: AssertionKind::BodyNotContains,
                target: None,
                expected: "SQLSyntaxError".to_string(),
            },
        ],
    };

    Ok(GenerateTestCasesResult {
        source: "offline_template".to_string(),
        model: None,
        cases: vec![positive_case, negative_case, boundary_case, security_case],
        notice: Some(
            "已通过纯本地离线启发式引擎生成 4 类标准用例（可按需编辑断言后执行）".to_string(),
        ),
    })
}

/// 轻量 JSON 路径解析（支持 `$.data.items[0].id`、`data.ok`、`[0].name` 等表达式）。
pub fn resolve_json_path<'a>(root: &'a JsonValue, path: &str) -> Option<&'a JsonValue> {
    let trimmed = path.trim();
    let trimmed = trimmed
        .strip_prefix("$.")
        .or_else(|| trimmed.strip_prefix('$'))
        .unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Some(root);
    }

    let mut current = root;
    for segment in trimmed.split('.') {
        if segment.is_empty() {
            continue;
        }
        let mut rest = segment;
        while let Some(open_idx) = rest.find('[') {
            let key = &rest[..open_idx];
            if !key.is_empty() {
                current = current.get(key)?;
            }
            let after_open = &rest[open_idx + 1..];
            let close_idx = after_open.find(']')?;
            let idx_str = &after_open[..close_idx];
            let idx = idx_str.parse::<usize>().ok()?;
            current = current.get(idx)?;
            rest = &after_open[close_idx + 1..];
        }
        if !rest.is_empty() {
            current = current.get(rest)?;
        }
    }
    Some(current)
}

/// 对单条 HTTP 响应执行一条断言规则并返回对比说明。
pub fn evaluate_assertion(
    assertion: &TestAssertion,
    resp: &HttpResponseResult,
) -> AssertionOutcome {
    let target_label = assertion.target.as_deref().unwrap_or("").trim();
    let expected = assertion.expected.trim();

    match assertion.kind {
        AssertionKind::StatusEquals => {
            let actual = resp.status.to_string();
            let passed = expected.parse::<u16>().ok() == Some(resp.status);
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: actual.clone(),
                message: if passed {
                    format!("状态码等于 {expected}")
                } else {
                    format!("期望状态码 {expected}，实际 {actual}")
                },
            }
        }
        AssertionKind::StatusInRange => {
            let actual = resp.status.to_string();
            let (low, high) = expected
                .split_once("..")
                .and_then(|(a, b)| {
                    Some((a.trim().parse::<u16>().ok()?, b.trim().parse::<u16>().ok()?))
                })
                .unwrap_or((200, 299));
            let passed = (low..=high).contains(&resp.status);
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: actual.clone(),
                message: if passed {
                    format!("状态码 {actual} 落在 {low}..{high} 范围内")
                } else {
                    format!("期望状态码 {low}..{high}，实际 {actual}")
                },
            }
        }
        AssertionKind::ResponseTimeLtMs => {
            let limit = expected.parse::<u64>().unwrap_or(3000);
            let passed = resp.elapsed_ms < limit;
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: format!("{} ms", resp.elapsed_ms),
                message: if passed {
                    format!("耗时 {} ms < {limit} ms", resp.elapsed_ms)
                } else {
                    format!("耗时 {} ms 未低于阈值 {limit} ms", resp.elapsed_ms)
                },
            }
        }
        AssertionKind::BodyContains => {
            let passed = resp.body.contains(expected);
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: if passed {
                    format!("已包含 `{expected}`")
                } else {
                    truncate_chars(&resp.body, 80)
                },
                message: if passed {
                    format!("响应体包含 `{expected}`")
                } else {
                    format!("响应体未包含 `{expected}`")
                },
            }
        }
        AssertionKind::BodyNotContains => {
            let lower_body = resp.body.to_ascii_lowercase();
            let lower_exp = expected.to_ascii_lowercase();
            let passed = !lower_body.contains(&lower_exp);
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: if passed {
                    "未命中敏感/异常关键词".to_string()
                } else {
                    format!("命中 `{expected}`")
                },
                message: if passed {
                    format!("响应体未包含 `{expected}`")
                } else {
                    format!("响应体意外包含 `{expected}`")
                },
            }
        }
        AssertionKind::HeaderEquals => {
            let found = resp
                .headers
                .iter()
                .find(|h| h.key.eq_ignore_ascii_case(target_label))
                .map(|h| h.value.as_str());
            let actual = found.unwrap_or("<缺失>").to_string();
            let passed = found
                .map(|v| v.eq_ignore_ascii_case(expected))
                .unwrap_or(false);
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: actual.clone(),
                message: if passed {
                    format!("响应头 `{target_label}` 等于 `{expected}`")
                } else {
                    format!("期望响应头 `{target_label}` 为 `{expected}`，实际 `{actual}`")
                },
            }
        }
        AssertionKind::JsonPathEquals => {
            let parsed = serde_json::from_str::<JsonValue>(&resp.body).ok();
            let val = parsed
                .as_ref()
                .and_then(|root| resolve_json_path(root, target_label));
            let actual = match val {
                Some(JsonValue::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => "<路径不存在>".to_string(),
            };
            let passed = val.is_some() && actual == expected;
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual: actual.clone(),
                message: if passed {
                    format!("JSON `{target_label}` 等于 `{expected}`")
                } else {
                    format!("期望 `{target_label}` 为 `{expected}`，实际 `{actual}`")
                },
            }
        }
        AssertionKind::JsonPathExists => {
            let parsed = serde_json::from_str::<JsonValue>(&resp.body).ok();
            let val = parsed
                .as_ref()
                .and_then(|root| resolve_json_path(root, target_label));
            let passed = val.is_some();
            let actual = match val {
                Some(v) => truncate_chars(&v.to_string(), 60),
                None => "<路径不存在>".to_string(),
            };
            AssertionOutcome {
                assertion: assertion.clone(),
                passed,
                actual,
                message: if passed {
                    format!("JSON 路径 `{target_label}` 存在")
                } else {
                    format!("JSON 路径 `{target_label}` 不存在或响应非合法 JSON")
                },
            }
        }
    }
}

/// 顺序执行整套自动化测试用例并生成 Markdown 测试报告。
pub async fn run_test_suite(input: &RunTestSuiteInput) -> OxiResult<TestSuiteRunResult> {
    if input.cases.is_empty() {
        return Err(OxiError::Validation(
            "测试套件至少需要 1 条用例".to_string(),
        ));
    }
    if input.cases.len() > MAX_SUITE_CASES {
        return Err(OxiError::Validation(format!(
            "单次最多执行 {MAX_SUITE_CASES} 条用例，当前为 {} 条",
            input.cases.len()
        )));
    }

    let suite_start = Instant::now();
    let mut results = Vec::with_capacity(input.cases.len());
    let mut passed_cases = 0usize;

    for case in &input.cases {
        let req = HttpRequestInput {
            id: Some(case.id.clone()),
            name: case.name.clone(),
            method: case.method.clone(),
            url: case.url.clone(),
            headers: case.headers.clone(),
            body: case.body.clone(),
            timeout_ms: Some(input.timeout_ms.unwrap_or(15_000).clamp(500, 60_000)),
            follow_redirects: input.follow_redirects,
            env: EnvironmentTag::Dev,
            confirmed: true,
            confirm_phrase: None,
        };

        match send_request(&req).await {
            Ok(resp) => {
                let assertion_results: Vec<AssertionOutcome> = case
                    .assertions
                    .iter()
                    .map(|a| evaluate_assertion(a, &resp))
                    .collect();
                let all_passed = assertion_results.iter().all(|o| o.passed);
                if all_passed {
                    passed_cases += 1;
                }
                results.push(TestCaseRunResult {
                    case_id: case.id.clone(),
                    case_name: case.name.clone(),
                    category: case.category,
                    method: case.method.clone(),
                    url: case.url.clone(),
                    passed: all_passed,
                    status: resp.status,
                    elapsed_ms: resp.elapsed_ms,
                    error: None,
                    assertion_results,
                    response_preview: truncate_chars(&resp.body, RESPONSE_PREVIEW_CHARS),
                });
            }
            Err(err) => {
                results.push(TestCaseRunResult {
                    case_id: case.id.clone(),
                    case_name: case.name.clone(),
                    category: case.category,
                    method: case.method.clone(),
                    url: case.url.clone(),
                    passed: false,
                    status: 0,
                    elapsed_ms: 0,
                    error: Some(err.to_string()),
                    assertion_results: Vec::new(),
                    response_preview: String::new(),
                });
            }
        }
    }

    let total_cases = results.len();
    let failed_cases = total_cases - passed_cases;
    let pass_rate_pct =
        ((passed_cases as f64 * 100.0 / total_cases as f64) * 100.0).round() / 100.0;
    let total_elapsed_ms = suite_start.elapsed().as_millis() as u64;
    let suite_name = if input.suite_name.trim().is_empty() {
        "API 自动化测试套件".to_string()
    } else {
        input.suite_name.trim().to_string()
    };

    let mut suite_res = TestSuiteRunResult {
        suite_name,
        total_cases,
        passed_cases,
        failed_cases,
        pass_rate_pct,
        total_elapsed_ms,
        results,
        markdown_report: String::new(),
    };
    suite_res.markdown_report = generate_suite_markdown_report(&suite_res);
    Ok(suite_res)
}

fn generate_suite_markdown_report(res: &TestSuiteRunResult) -> String {
    let ts = Utc::now().format("%Y-%m-%d %H:%M:%S UTC");
    let mut md = format!(
        "# OxiHelm API 自动化测试报告\n\n\
        - **套件名称**：{}\n\
        - **执行时间**：{}\n\
        - **总用例数**：{}（通过 {} / 失败 {}）\n\
        - **通过率**：{:.2}%\n\
        - **累计耗时**：{} ms\n\n\
        ## 用例结果总览\n\n\
        | 状态 | 用例名称 | 方法 | 状态码 | 耗时 | 说明 |\n\
        | :---: | :--- | :---: | :---: | :---: | :--- |\n",
        res.suite_name,
        ts,
        res.total_cases,
        res.passed_cases,
        res.failed_cases,
        res.pass_rate_pct,
        res.total_elapsed_ms
    );

    for item in &res.results {
        let badge = if item.passed { "PASS" } else { "FAIL" };
        let summary = if let Some(ref e) = item.error {
            format!("异常: {e}")
        } else {
            let failed_msgs: Vec<&str> = item
                .assertion_results
                .iter()
                .filter(|a| !a.passed)
                .map(|a| a.message.as_str())
                .collect();
            if failed_msgs.is_empty() {
                format!("{} 条断言全部通过", item.assertion_results.len())
            } else {
                failed_msgs.join("；")
            }
        };
        md.push_str(&format!(
            "| {badge} | {} | `{}` | {} | {} ms | {} |\n",
            item.case_name, item.method, item.status, item.elapsed_ms, summary
        ));
    }

    md
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let mut s: String = text.chars().take(max).collect();
        s.push('…');
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn test_json_path_and_all_assertions() {
        let resp = HttpResponseResult {
            status: 200,
            status_text: "OK".to_string(),
            elapsed_ms: 45,
            size_bytes: 64,
            headers: vec![HttpHeader {
                key: "Content-Type".to_string(),
                value: "application/json".to_string(),
                enabled: true,
            }],
            body: r#"{"ok":true,"data":{"items":[{"id":7,"name":"oxihelm"}]}}"#.to_string(),
            content_type: Some("application/json".to_string()),
            is_json: true,
        };

        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::StatusEquals,
                    target: None,
                    expected: "200".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::StatusInRange,
                    target: None,
                    expected: "200..299".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::ResponseTimeLtMs,
                    target: None,
                    expected: "100".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::BodyContains,
                    target: None,
                    expected: "oxihelm".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::BodyNotContains,
                    target: None,
                    expected: "SQLSyntaxError".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::HeaderEquals,
                    target: Some("content-type".to_string()),
                    expected: "application/json".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::JsonPathEquals,
                    target: Some("$.data.items[0].id".to_string()),
                    expected: "7".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::JsonPathExists,
                    target: Some("$.data.items[0].name".to_string()),
                    expected: "true".to_string(),
                },
                &resp
            )
            .passed
        );
        assert!(
            !evaluate_assertion(
                &TestAssertion {
                    kind: AssertionKind::JsonPathEquals,
                    target: Some("$.data.items[0].id".to_string()),
                    expected: "99".to_string(),
                },
                &resp
            )
            .passed
        );
    }

    #[tokio::test]
    async fn test_offline_generation_and_loopback_suite_run() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let (status_line, body) = if req.contains("__oxihelm_not_found_probe") {
                        ("404 Not Found", r#"{"error":"not found"}"#)
                    } else if !req
                        .to_ascii_lowercase()
                        .contains("authorization: bearer good")
                    {
                        ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
                    } else {
                        ("200 OK", r#"{"ok":true,"msg":"hello"}"#)
                    };
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        let generated = generate_offline_test_cases(&GenerateTestCasesInput {
            name: "用户接口".to_string(),
            method: "GET".to_string(),
            url: format!("http://{addr}/users"),
            headers: vec![HttpHeader {
                key: "Authorization".to_string(),
                value: "Bearer good".to_string(),
                enabled: true,
            }],
            body: None,
            sample_response_status: Some(200),
            sample_response_body: Some(r#"{"ok":true}"#.to_string()),
            use_ai: false,
        })
        .unwrap();
        assert_eq!(generated.source, "offline_template");
        assert_eq!(generated.cases.len(), 4);

        let report = run_test_suite(&RunTestSuiteInput {
            suite_name: "用户回归套件".to_string(),
            cases: generated.cases,
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap();

        assert_eq!(report.total_cases, 4);
        assert_eq!(report.passed_cases, 4);
        assert_eq!(report.failed_cases, 0);
        assert_eq!(report.pass_rate_pct, 100.0);
        assert!(report.markdown_report.contains("用户回归套件"));

        server.abort();
    }
}
