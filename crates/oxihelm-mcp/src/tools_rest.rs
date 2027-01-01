//! MCP 非数据库工具：概览、风险评估、连接列表、Redis、SSH、HTTP、测试套件、Docker 与运行环境。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, DockerContainerLogsInput, GenerateTestCasesInput, HttpRequestInput,
    RedisCommandInput, RedisScanInput, RiskAssessInput, RunTestSuiteInput, SshExecInput,
};
use serde_json::{json, Value};

use super::tools_common::{
    effective_db, err_text, ok_text, opt_str, parse_domain, parse_env, parse_headers, req_str,
    require_scope, resolve_connection,
};
use crate::policy::{ConfirmRequest, McpPolicy};

/// 分发非数据库类工具调用；未命中返回 `None`。
pub(crate) async fn dispatch(
    core: &OxiHelmCore,
    name: &str,
    args: &Value,
    policy: &McpPolicy,
) -> Option<Value> {
    let result = match name {
        "oxihelm_overview" => match core.overview() {
            Ok(ov) => ok_text(&serde_json::to_value(ov).unwrap_or(Value::Null)),
            Err(e) => err_text(e.to_string()),
        },
        "oxihelm_assess_risk" => handle_assess_risk(core, args),
        "oxihelm_list_connections" => match core.list_connections() {
            Ok(conns) => {
                let filtered: Vec<_> = conns
                    .into_iter()
                    .filter(|c| policy.connection_allowed(c))
                    .collect();
                ok_text(&serde_json::to_value(filtered).unwrap_or(Value::Null))
            }
            Err(e) => err_text(e.to_string()),
        },
        "oxihelm_redis_scan" => handle_redis_scan(core, args, policy).await,
        "oxihelm_redis_exec" => handle_redis_exec(core, args, policy).await,
        "oxihelm_ssh_metrics" => handle_ssh_metrics(core, args, policy).await,
        "oxihelm_ssh_exec" => handle_ssh_exec(core, args, policy).await,
        "oxihelm_http_request" => handle_http_request(core, args, policy).await,
        "oxihelm_test_run_suite" => handle_test_run_suite(core, args, policy).await,
        "oxihelm_docker_overview_and_ps" => handle_docker_overview(core, args).await,
        "oxihelm_docker_logs" => handle_docker_logs(core, args).await,
        "oxihelm_runtime_environments" => {
            let envs = core.runtime_detect_environments().await;
            ok_text(&serde_json::to_value(envs).unwrap_or(Value::Null))
        }
        _ => return None,
    };
    Some(result)
}

fn handle_assess_risk(core: &OxiHelmCore, args: &Value) -> Value {
    let domain_str = match req_str(args, "domain") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let command = match req_str(args, "command") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let domain = match parse_domain(domain_str) {
        Ok(d) => d,
        Err(msg) => return err_text(msg),
    };
    let env = parse_env(args.get("env").and_then(Value::as_str));
    let target_name = args
        .get("targetName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let assessment = core.assess_risk(RiskAssessInput::new(domain, command, env, target_name));
    ok_text(&serde_json::to_value(assessment).unwrap_or(Value::Null))
}

async fn handle_redis_scan(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let db = effective_db(&conn, None);
    if let Err(denied) = require_scope(policy, &conn, db.as_deref()) {
        return denied;
    }
    let pattern = args
        .get("pattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("*")
        .to_string();
    let count = args
        .get("count")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(50)
        .min(200);
    match core
        .redis_scan_keys(RedisScanInput {
            connection_id: conn.id,
            pattern,
            count,
            db: None,
        })
        .await
    {
        Ok(entries) => ok_text(&serde_json::to_value(entries).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_redis_exec(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let command = match req_str(args, "command") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    let db = effective_db(&conn, None);
    if let Err(denied) = require_scope(policy, &conn, db.as_deref()) {
        return denied;
    }
    let confirmed = args
        .get("confirmed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm_phrase = opt_str(args, "confirmPhrase");
    let (effective_confirmed, effective_phrase) = match policy.enforce_confirmation(
        core,
        ConfirmRequest {
            domain: ActionDomain::Redis,
            command,
            env: conn.env,
            target_name: &conn.name,
            connection_kind: Some(conn.kind),
            confirmed,
            confirm_phrase,
        },
    ) {
        Ok(values) => values,
        Err(blocked) => return blocked,
    };
    match core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id,
            command: command.to_string(),
            confirmed: effective_confirmed,
            confirm_phrase: effective_phrase,
            db: None,
        })
        .await
    {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_ssh_metrics(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    if let Err(denied) = require_scope(policy, &conn, conn.database.as_deref()) {
        return denied;
    }
    match core.ssh_host_metrics(&conn.id).await {
        Ok(m) => ok_text(&serde_json::to_value(m).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_ssh_exec(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let target = match req_str(args, "target") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let command = match req_str(args, "command") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let conn = match resolve_connection(core, target) {
        Ok(c) => c,
        Err(e) => return err_text(e.to_string()),
    };
    if let Err(denied) = require_scope(policy, &conn, conn.database.as_deref()) {
        return denied;
    }
    let confirmed = args
        .get("confirmed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm_phrase = opt_str(args, "confirmPhrase");
    let (effective_confirmed, effective_phrase) = match policy.enforce_confirmation(
        core,
        ConfirmRequest {
            domain: ActionDomain::Shell,
            command,
            env: conn.env,
            target_name: &conn.name,
            connection_kind: Some(conn.kind),
            confirmed,
            confirm_phrase,
        },
    ) {
        Ok(values) => values,
        Err(blocked) => return blocked,
    };
    match core
        .ssh_exec_command(SshExecInput {
            connection_id: conn.id,
            command: command.to_string(),
            confirmed: effective_confirmed,
            confirm_phrase: effective_phrase,
        })
        .await
    {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_http_request(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let url = match req_str(args, "url") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let method = args
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .trim()
        .to_uppercase();
    let env = parse_env(args.get("env").and_then(Value::as_str));
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let pseudo_cmd = format!("{method} {}", url.trim());
    let target_name = if name.trim().is_empty() {
        url.trim()
    } else {
        name.trim()
    };
    let confirmed = args
        .get("confirmed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm_phrase = opt_str(args, "confirmPhrase");
    let (effective_confirmed, effective_phrase) = match policy.enforce_confirmation(
        core,
        ConfirmRequest {
            domain: ActionDomain::Http,
            command: &pseudo_cmd,
            env,
            target_name,
            connection_kind: None,
            confirmed,
            confirm_phrase,
        },
    ) {
        Ok(values) => values,
        Err(blocked) => return blocked,
    };
    let input = HttpRequestInput {
        id: None,
        name,
        method,
        url: url.to_string(),
        headers: parse_headers(args.get("headers")),
        body: args.get("body").and_then(Value::as_str).map(str::to_string),
        timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
        follow_redirects: args
            .get("followRedirects")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        env,
        confirmed: effective_confirmed,
        confirm_phrase: effective_phrase,
    };
    match core.http_send_request(input).await {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_test_run_suite(core: &OxiHelmCore, args: &Value, policy: &McpPolicy) -> Value {
    let url = match req_str(args, "url") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let method = args
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .trim()
        .to_uppercase();
    let env = parse_env(args.get("env").and_then(Value::as_str));
    let suite_name = args
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::trim)
        .map(str::to_string)
        .unwrap_or_else(|| format!("MCP 用例套件 - {}", url.trim()));
    let use_ai = args.get("useAi").and_then(Value::as_bool).unwrap_or(false);
    let generated = match core
        .test_generate_cases(GenerateTestCasesInput {
            name: suite_name.clone(),
            method,
            url: url.to_string(),
            headers: parse_headers(args.get("headers")),
            body: args.get("body").and_then(Value::as_str).map(str::to_string),
            sample_response_status: None,
            sample_response_body: None,
            use_ai,
        })
        .await
    {
        Ok(g) => g,
        Err(e) => return err_text(e.to_string()),
    };
    let has_write = generated.cases.iter().any(|c| {
        let m = c.method.trim().to_uppercase();
        !matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS")
    });
    let mode_str = if has_write { "WRITE" } else { "READONLY" };
    let first_url = generated
        .cases
        .first()
        .map(|c| c.url.trim())
        .unwrap_or(url.trim());
    let pseudo_cmd = format!(
        "TESTSUITE {mode_str} CASES={} {first_url}",
        generated.cases.len()
    );
    let confirmed = args
        .get("confirmed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm_phrase = opt_str(args, "confirmPhrase");
    let (effective_confirmed, effective_phrase) = match policy.enforce_confirmation(
        core,
        ConfirmRequest {
            domain: ActionDomain::Http,
            command: &pseudo_cmd,
            env,
            target_name: &suite_name,
            connection_kind: None,
            confirmed,
            confirm_phrase,
        },
    ) {
        Ok(values) => values,
        Err(blocked) => return blocked,
    };
    match core
        .test_run_suite(RunTestSuiteInput {
            suite_name,
            cases: generated.cases,
            timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
            follow_redirects: args
                .get("followRedirects")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            env,
            confirmed: effective_confirmed,
            confirm_phrase: effective_phrase,
        })
        .await
    {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}

async fn handle_docker_overview(core: &OxiHelmCore, args: &Value) -> Value {
    let include_all = args
        .get("includeAll")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let overview = match core.docker_overview().await {
        Ok(o) => o,
        Err(e) => return err_text(e.to_string()),
    };
    let containers = match core.docker_list_containers(include_all, query).await {
        Ok(list) => list,
        Err(e) => return err_text(e.to_string()),
    };
    ok_text(&json!({ "overview": overview, "containers": containers }))
}

async fn handle_docker_logs(core: &OxiHelmCore, args: &Value) -> Value {
    let container_id = match req_str(args, "containerId") {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let tail = args
        .get("tail")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(100);
    let timestamps = args
        .get("timestamps")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match core
        .docker_container_logs(DockerContainerLogsInput {
            container_id: container_id.to_string(),
            tail,
            timestamps,
        })
        .await
    {
        Ok(res) => ok_text(&serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => err_text(e.to_string()),
    }
}
