//! cURL 命令双向解析与导出引擎。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use oxihelm_types::{EnvironmentTag, HttpHeader, HttpRequestInput, OxiError, OxiResult};

/// 解析用户粘贴的 `curl` 命令（支持多行 `\` 续行、`-X`、`-H`、`-d`、`--json`、`-u`）。
pub fn parse_curl(raw: &str) -> OxiResult<HttpRequestInput> {
    let cleaned = raw.replace("\\\r\n", " ").replace("\\\n", " ");
    let tokens = tokenize_shell(&cleaned)?;
    if tokens.is_empty() {
        return Err(OxiError::Validation("cURL 内容不能为空".to_string()));
    }

    let mut method: Option<String> = None;
    let mut url: Option<String> = None;
    let mut headers: Vec<HttpHeader> = Vec::new();
    let mut body: Option<String> = None;

    let mut i = 0;
    if tokens[0].eq_ignore_ascii_case("curl") {
        i = 1;
    }

    while i < tokens.len() {
        let tok = tokens[i].as_str();
        match tok {
            "-X" | "--request" => {
                if let Some(m) = tokens.get(i + 1) {
                    method = Some(m.to_uppercase());
                    i += 2;
                    continue;
                }
            }
            "-H" | "--header" => {
                if let Some(h) = tokens.get(i + 1) {
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push(HttpHeader {
                            key: k.trim().to_string(),
                            value: v.trim().to_string(),
                            enabled: true,
                        });
                    }
                    i += 2;
                    continue;
                }
            }
            "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-urlencode" => {
                if let Some(d) = tokens.get(i + 1) {
                    body = Some(d.clone());
                    if method.is_none() {
                        method = Some("POST".to_string());
                    }
                    i += 2;
                    continue;
                }
            }
            "--json" => {
                if let Some(d) = tokens.get(i + 1) {
                    body = Some(d.clone());
                    if method.is_none() {
                        method = Some("POST".to_string());
                    }
                    if !headers
                        .iter()
                        .any(|h| h.key.eq_ignore_ascii_case("content-type"))
                    {
                        headers.push(HttpHeader {
                            key: "Content-Type".to_string(),
                            value: "application/json".to_string(),
                            enabled: true,
                        });
                    }
                    if !headers.iter().any(|h| h.key.eq_ignore_ascii_case("accept")) {
                        headers.push(HttpHeader {
                            key: "Accept".to_string(),
                            value: "application/json".to_string(),
                            enabled: true,
                        });
                    }
                    i += 2;
                    continue;
                }
            }
            "-u" | "--user" => {
                if let Some(cred) = tokens.get(i + 1) {
                    let encoded = B64.encode(cred.as_bytes());
                    headers.push(HttpHeader {
                        key: "Authorization".to_string(),
                        value: format!("Basic {encoded}"),
                        enabled: true,
                    });
                    i += 2;
                    continue;
                }
            }
            "--url" => {
                if let Some(u) = tokens.get(i + 1) {
                    url = Some(u.clone());
                    i += 2;
                    continue;
                }
            }
            "--compressed" | "-L" | "--location" | "-s" | "--silent" | "-k" | "--insecure"
            | "-i" | "--include" | "-v" | "--verbose" => {
                i += 1;
                continue;
            }
            other if other.starts_with("http://") || other.starts_with("https://") => {
                url = Some(other.to_string());
            }
            other if !other.starts_with('-') && url.is_none() && other.contains('.') => {
                url = Some(format!("https://{other}"));
            }
            _ => {}
        }
        i += 1;
    }

    let final_url =
        url.ok_or_else(|| OxiError::Validation("未在 cURL 中识别到合法 URL".to_string()))?;
    Ok(HttpRequestInput {
        id: None,
        name: derive_request_name(&final_url),
        method: method.unwrap_or_else(|| "GET".to_string()),
        url: final_url,
        headers,
        body,
        timeout_ms: Some(15_000),
        follow_redirects: true,
        env: EnvironmentTag::Dev,
        confirmed: false,
        confirm_phrase: None,
    })
}

/// 将请求定义导出为标准可执行 `curl` 命令。
pub fn export_curl(req: &HttpRequestInput) -> String {
    let mut parts = vec![format!("curl -X {}", req.method.trim().to_uppercase())];
    parts.push(shell_quote(req.url.trim()));

    for h in req
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
    {
        parts.push(format!(
            "-H {}",
            shell_quote(&format!("{}: {}", h.key.trim(), h.value))
        ));
    }
    if let Some(body) = req.body.as_deref().filter(|b| !b.is_empty()) {
        parts.push(format!("-d {}", shell_quote(body)));
    }
    if req.follow_redirects {
        parts.push("-L".to_string());
    }
    parts.join(" \\\n  ")
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

fn derive_request_name(url: &str) -> String {
    url.split('?')
        .next()
        .and_then(|s| s.rsplit('/').find(|seg| !seg.is_empty()))
        .map(|s| s.to_string())
        .unwrap_or_else(|| "导入的请求".to_string())
}

fn tokenize_shell(input: &str) -> OxiResult<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quote: Option<char> = None;
    let mut chars = input.chars().peekable();
    let mut started = false;

    while let Some(ch) = chars.next() {
        match in_quote {
            Some('\'') => {
                if ch == '\'' {
                    in_quote = None;
                } else {
                    current.push(ch);
                }
            }
            Some('"') => {
                if ch == '\\' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else if ch == '"' {
                    in_quote = None;
                } else {
                    current.push(ch);
                }
            }
            Some(_) => {}
            None => {
                if ch.is_whitespace() {
                    if started {
                        tokens.push(std::mem::take(&mut current));
                        started = false;
                    }
                } else if ch == '\'' || ch == '"' {
                    in_quote = Some(ch);
                    started = true;
                } else if ch == '\\' {
                    started = true;
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else {
                    started = true;
                    current.push(ch);
                }
            }
        }
    }

    if in_quote.is_some() {
        return Err(OxiError::Validation(
            "cURL 命令中存在未闭合的引号".to_string(),
        ));
    }
    if started {
        tokens.push(current);
    }
    Ok(tokens)
}
