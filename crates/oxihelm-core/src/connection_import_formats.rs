//! 外部客户端配置格式解析器：DBeaver JSON / DataGrip XML / Navicat NCX（`connection_import` 子模块）。

use oxihelm_types::{ConnectionKind, DbSslMode, ExternalConnectionCandidate, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use super::parse::{
    default_port, kind_from_label, parse_connection_url, redact_connection_detail,
    supported_import_kind,
};

pub(super) fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

pub(super) fn attr_value(tag: &str, names: &[&str]) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    for name in names {
        let needle = format!("{}=", name.to_ascii_lowercase());
        let mut from = 0usize;
        while let Some(pos) = lower[from..].find(&needle) {
            let abs = from + pos;
            let prev_ok = abs == 0
                || lower.as_bytes()[abs - 1].is_ascii_whitespace()
                || lower.as_bytes()[abs - 1] == b'<';
            if prev_ok {
                let after = abs + needle.len();
                let rest = tag[after..].trim_start();
                let quote = rest.chars().next();
                if matches!(quote, Some('"') | Some('\'')) {
                    let quote_char = quote.unwrap_or('"');
                    let start = tag.len() - rest.len() + 1;
                    if let Some(end) = tag[start..].find(quote_char) {
                        let value = xml_unescape(tag[start..start + end].trim());
                        if !value.is_empty() {
                            return Some(value);
                        }
                    }
                }
            }
            from = abs + needle.len();
        }
    }
    None
}

pub(super) fn child_text(block: &str, names: &[&str]) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    for name in names {
        let open_prefix = format!("<{}", name.to_ascii_lowercase());
        let mut from = 0usize;
        while let Some(pos) = lower[from..].find(&open_prefix) {
            let abs = from + pos;
            let after = abs + open_prefix.len();
            let next = lower.as_bytes().get(after).copied();
            if !matches!(
                next,
                Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n') | Some(b'>') | Some(b'/')
            ) {
                from = after;
                continue;
            }
            let Some(gt_rel) = block[abs..].find('>') else {
                break;
            };
            let gt = abs + gt_rel;
            if block[abs..gt].trim_end().ends_with('/') {
                from = gt + 1;
                continue;
            }
            let close_prefix = format!("</{}>", name.to_ascii_lowercase());
            let Some(close_rel) = lower[gt + 1..].find(&close_prefix) else {
                break;
            };
            let content = block[gt + 1..gt + 1 + close_rel].trim();
            let content = content
                .strip_prefix("<![CDATA[")
                .and_then(|c| c.strip_suffix("]]>"))
                .unwrap_or(content)
                .trim();
            if !content.is_empty() {
                return Some(xml_unescape(content));
            }
            from = gt + 1 + close_rel + close_prefix.len();
        }
    }
    None
}

/// 深度感知提取 XML 中同名标签块（支持 Navicat 的 `<Connection>` 嵌套结构）。
pub(super) fn extract_blocks(xml: &str, tag: &str) -> Vec<String> {
    let lower = xml.to_ascii_lowercase();
    let open_prefix = format!("<{}", tag.to_ascii_lowercase());
    let close_prefix = format!("</{}", tag.to_ascii_lowercase());
    let mut blocks = Vec::new();
    let mut cursor = 0usize;
    while let Some(pos) = lower[cursor..].find(&open_prefix) {
        let start = cursor + pos;
        let after = start + open_prefix.len();
        let next = lower.as_bytes().get(after).copied();
        if !matches!(
            next,
            Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n') | Some(b'>') | Some(b'/')
        ) {
            cursor = after;
            continue;
        }
        let Some(gt_rel) = xml[start..].find('>') else {
            break;
        };
        let gt = start + gt_rel;
        if xml[start..gt].trim_end().ends_with('/') {
            blocks.push(xml[start..=gt].to_owned());
            cursor = gt + 1;
            continue;
        }
        let mut depth = 1usize;
        let mut scan = gt + 1;
        let mut end_pos = None;
        while depth > 0 {
            let next_open = lower[scan..].find(&open_prefix).map(|p| scan + p);
            let next_close = lower[scan..].find(&close_prefix).map(|p| scan + p);
            match (next_open, next_close) {
                (None, None) => break,
                (Some(o), Some(c)) if o < c => {
                    let o_after = o + open_prefix.len();
                    if matches!(
                        lower.as_bytes().get(o_after).copied(),
                        Some(b' ')
                            | Some(b'\t')
                            | Some(b'\r')
                            | Some(b'\n')
                            | Some(b'>')
                            | Some(b'/')
                    ) {
                        if let Some(gt2_rel) = xml[o..].find('>') {
                            let gt2 = o + gt2_rel;
                            if !xml[o..gt2].trim_end().ends_with('/') {
                                depth += 1;
                            }
                            scan = gt2 + 1;
                            continue;
                        }
                    }
                    scan = o_after;
                }
                (Some(o), Some(c)) if c < o => {
                    depth -= 1;
                    scan = c + close_prefix.len();
                    if depth == 0 {
                        if let Some(gt2_rel) = xml[scan..].find('>') {
                            end_pos = Some(scan + gt2_rel + 1);
                        }
                    }
                }
                (_, Some(c)) => {
                    depth -= 1;
                    scan = c + close_prefix.len();
                    if depth == 0 {
                        if let Some(gt2_rel) = xml[scan..].find('>') {
                            end_pos = Some(scan + gt2_rel + 1);
                        }
                    }
                }
                (Some(o), None) => {
                    depth += 1;
                    scan = o + open_prefix.len();
                }
            }
        }
        match end_pos {
            Some(end) => {
                blocks.push(xml[start..end].to_owned());
                cursor = end;
            }
            None => break,
        }
    }
    blocks
}

pub(super) fn inner_content<'a>(block: &'a str, tag: &str) -> &'a str {
    let Some(open_end) = block.find('>') else {
        return "";
    };
    let close_marker = format!("</{}", tag.to_ascii_lowercase());
    let lower = block.to_ascii_lowercase();
    let Some(close_start) = lower.rfind(&close_marker) else {
        return "";
    };
    if open_end + 1 >= close_start {
        ""
    } else {
        &block[open_end + 1..close_start]
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn push_candidate(
    warnings: &mut Vec<String>,
    candidates: &mut Vec<ExternalConnectionCandidate>,
    format: &str,
    name: Option<String>,
    kind: Option<ConnectionKind>,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    database: Option<String>,
    ssl_mode: Option<DbSslMode>,
    detail: Option<String>,
) {
    let label = name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "未命名连接".to_owned());
    let Some(kind) = kind else {
        warnings.push(format!("已跳过 `{label}`：无法识别数据库类型"));
        return;
    };
    if !supported_import_kind(kind) {
        warnings.push(format!("已跳过 `{label}`：暂不支持导入 {kind:?} 类型"));
        return;
    }
    let host = host.map(|h| h.trim().to_owned()).unwrap_or_default();
    if host.is_empty() {
        warnings.push(format!("已跳过 `{label}`：缺少主机地址/文件路径"));
        return;
    }
    let port = match port.filter(|p| *p > 0) {
        Some(p) => p,
        None => default_port(kind),
    };
    let mut notices = Vec::new();
    if kind != ConnectionKind::Sqlite {
        notices.push("未导入密码：请保存后编辑连接并单独录入凭据".to_owned());
    }
    let computed_name = if label == "未命名连接" {
        format!("{host} ({})", format_display(kind))
    } else {
        label
    };
    candidates.push(ExternalConnectionCandidate {
        name: computed_name.chars().take(120).collect(),
        kind,
        host,
        port,
        username: username.filter(|s| !s.trim().is_empty()),
        database: database.filter(|s| !s.trim().is_empty()),
        ssl_mode,
        source_format: format.to_owned(),
        source_detail: detail
            .map(|s| redact_connection_detail(&s))
            .filter(|s| !s.trim().is_empty()),
        notices,
    });
}

pub(super) fn format_display(kind: ConnectionKind) -> &'static str {
    match kind {
        ConnectionKind::Mysql => "MySQL",
        ConnectionKind::Mariadb => "MariaDB",
        ConnectionKind::Postgres => "PostgreSQL",
        ConnectionKind::Sqlite => "SQLite",
        ConnectionKind::Redis => "Redis",
        ConnectionKind::Mongodb => "MongoDB",
        ConnectionKind::Clickhouse => "ClickHouse",
        ConnectionKind::Sqlserver => "SQL Server",
        ConnectionKind::Oracle => "Oracle",
        _ => "Database",
    }
}

pub(super) fn parse_dbeaver(
    text: &str,
) -> OxiResult<(Vec<ExternalConnectionCandidate>, Vec<String>)> {
    let value: JsonValue = serde_json::from_str(text)
        .map_err(|e| OxiError::Validation(format!("DBeaver data-sources.json 解析失败: {e}")))?;
    let entries: Vec<&JsonValue> =
        if let Some(conns) = value.get("connections").and_then(|v| v.as_object()) {
            conns.values().collect()
        } else if let Some(arr) = value.as_array() {
            arr.iter().collect()
        } else if value.get("provider").is_some() || value.get("configuration").is_some() {
            vec![&value]
        } else {
            return Err(OxiError::Validation(
                "DBeaver 配置缺少 connections 节点（请确认导出的是 data-sources.json）".into(),
            ));
        };
    let mut candidates = Vec::new();
    let mut warnings = Vec::new();
    for entry in entries {
        let config = entry.get("configuration").unwrap_or(entry);
        let name = entry
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let provider = entry
            .get("provider")
            .or_else(|| entry.get("driver"))
            .and_then(|v| v.as_str());
        let url = json_text(config, &["url", "jdbcUrl"])
            .or_else(|| json_text(entry, &["url", "jdbcUrl"]));
        let parsed = url.as_deref().map(parse_connection_url).unwrap_or_default();
        let cfg_kind = provider.and_then(kind_from_label).or(parsed.kind);
        let host = json_text(config, &["host", "serverName", "hostName"]).or(parsed.host);
        let port = json_port(config, &["port"]).or(parsed.port);
        let database = json_text(config, &["database", "db", "databaseName"]).or(parsed.database);
        let username = json_text(config, &["userName", "user", "username"]).or(parsed.username);
        let ssl_mode = json_ssl_mode(config).or(parsed.ssl_mode);
        push_candidate(
            &mut warnings,
            &mut candidates,
            "dbeaver",
            name,
            cfg_kind,
            host,
            port,
            username,
            database,
            ssl_mode,
            provider.map(str::to_owned).or(url),
        );
    }
    Ok((candidates, warnings))
}

fn json_text(obj: &JsonValue, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = obj.get(*key) {
            if let Some(s) = value.as_str() {
                if !s.trim().is_empty() {
                    return Some(s.trim().to_owned());
                }
            } else if let Some(n) = value.as_u64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

fn json_port(obj: &JsonValue, keys: &[&str]) -> Option<u16> {
    for key in keys {
        match obj.get(*key) {
            Some(JsonValue::Number(n)) => {
                if let Some(p) = n.as_u64().and_then(|v| u16::try_from(v).ok()) {
                    return Some(p);
                }
            }
            Some(JsonValue::String(s)) => {
                if let Ok(p) = s.trim().parse::<u16>() {
                    return Some(p);
                }
            }
            _ => {}
        }
    }
    None
}

fn json_ssl_mode(obj: &JsonValue) -> Option<DbSslMode> {
    let raw = obj.get("ssl").or_else(|| obj.get("useSSL"))?;
    match raw {
        JsonValue::Bool(true) => Some(DbSslMode::Preferred),
        JsonValue::Bool(false) => Some(DbSslMode::Disabled),
        JsonValue::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "required" | "require" => Some(DbSslMode::Preferred),
            "false" | "0" | "no" | "disable" => Some(DbSslMode::Disabled),
            "verify-ca" | "verify_ca" | "verify-full" => Some(DbSslMode::VerifyCa),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn parse_datagrip(
    text: &str,
) -> OxiResult<(Vec<ExternalConnectionCandidate>, Vec<String>)> {
    let blocks = extract_blocks(text, "data-source");
    if blocks.is_empty() {
        return Err(OxiError::Validation(
            "DataGrip dataSources.xml 中未找到 <data-source> 条目".into(),
        ));
    }
    let mut candidates = Vec::new();
    let mut warnings = Vec::new();
    for block in blocks {
        let open_tag = &block[..block.find('>').map(|i| i + 1).unwrap_or(block.len())];
        let name = attr_value(open_tag, &["name"]);
        let driver_ref = child_text(&block, &["driver-ref"]);
        let jdbc_driver = child_text(&block, &["jdbc-driver"]);
        let url = child_text(&block, &["jdbc-url", "url"]);
        let username = child_text(&block, &["user-name", "user"]);
        let parsed = url.as_deref().map(parse_connection_url).unwrap_or_default();
        let kind = driver_ref
            .as_deref()
            .and_then(kind_from_label)
            .or_else(|| jdbc_driver.as_deref().and_then(kind_from_label))
            .or(parsed.kind);
        let host = child_text(&block, &["host"]).or(parsed.host);
        let port = child_text(&block, &["port"])
            .and_then(|p| p.parse::<u16>().ok())
            .or(parsed.port);
        let database = child_text(&block, &["database", "schema"]).or(parsed.database);
        push_candidate(
            &mut warnings,
            &mut candidates,
            "datagrip",
            name,
            kind,
            host,
            port,
            username.or(parsed.username),
            database,
            parsed.ssl_mode,
            url.or(driver_ref).or(jdbc_driver),
        );
    }
    Ok((candidates, warnings))
}

pub(super) fn pick_field(open_tag: &str, block: &str, names: &[&str]) -> Option<String> {
    attr_value(open_tag, names).or_else(|| child_text(block, names))
}

fn strip_nested_sections(block: &str) -> String {
    let mut current = block.to_owned();
    for tag in ["connections", "ssh"] {
        loop {
            let blocks = extract_blocks(&current, tag);
            if blocks.is_empty() {
                break;
            }
            let before = current.len();
            for nested in blocks {
                current = current.replacen(&nested, "", 1);
            }
            if current.len() == before {
                break;
            }
        }
    }
    current
}

pub(super) fn parse_navicat(
    text: &str,
) -> OxiResult<(Vec<ExternalConnectionCandidate>, Vec<String>)> {
    let outer_blocks = extract_blocks(text, "connection");
    if outer_blocks.is_empty() {
        return Err(OxiError::Validation(
            "Navicat .ncx 中未找到 <Connection> 条目（可能为加密/新版格式）".into(),
        ));
    }
    let mut candidates = Vec::new();
    let mut warnings = Vec::new();
    for outer in outer_blocks {
        let outer_open = &outer[..outer.find('>').map(|i| i + 1).unwrap_or(outer.len())];
        let outer_direct = strip_nested_sections(&outer);
        let outer_name = attr_value(outer_open, &["name", "connectionname"])
            .or_else(|| child_text(&outer_direct, &["name", "connectionname"]));
        let outer_type = attr_value(
            outer_open,
            &[
                "type",
                "conntype",
                "connectiontype",
                "dbtype",
                "serverversion",
            ],
        )
        .or_else(|| {
            child_text(
                &outer_direct,
                &["type", "conntype", "connectiontype", "dbtype"],
            )
        });
        let inner_region = inner_content(&outer, "connection");
        let inner_blocks = extract_blocks(inner_region, "connection");
        let targets: Vec<(String, String)> = if inner_blocks.is_empty() {
            vec![(outer_open.to_owned(), outer_direct)]
        } else {
            inner_blocks
                .iter()
                .map(|inner| {
                    let inner_open =
                        &inner[..inner.find('>').map(|i| i + 1).unwrap_or(inner.len())];
                    (inner_open.to_owned(), strip_nested_sections(inner))
                })
                .collect()
        };
        for (idx, (open_tag, block)) in targets.iter().enumerate() {
            let open_tag = open_tag.as_str();
            let block = block.as_str();
            let kind_label = pick_field(
                open_tag,
                block,
                &["type", "conntype", "connectiontype", "dbtype", "engine"],
            )
            .or_else(|| outer_type.clone());
            let kind = kind_label.as_deref().and_then(kind_from_label);
            let mut host = pick_field(open_tag, block, &["host", "hostname", "server"]);
            let database = pick_field(
                open_tag,
                block,
                &["database", "initialdatabase", "db", "filename", "file"],
            );
            if kind == Some(ConnectionKind::Sqlite) && host.is_none() {
                host = database.clone();
            }
            let port =
                pick_field(open_tag, block, &["port"]).and_then(|p| p.trim().parse::<u16>().ok());
            let username = pick_field(
                open_tag,
                block,
                &["username", "user", "userid", "user_name"],
            );
            let ssl_mode =
                pick_field(open_tag, block, &["ssl", "usessl", "sslmode"]).and_then(|v| {
                    let lower = v.trim().to_ascii_lowercase();
                    if matches!(lower.as_str(), "true" | "1" | "yes" | "required") {
                        Some(DbSslMode::Preferred)
                    } else if matches!(lower.as_str(), "false" | "0" | "no") {
                        Some(DbSslMode::Disabled)
                    } else {
                        None
                    }
                });
            // 嵌套分支优先使用子连接自己的 ConnectionName / Name，缺省才回落外层名称
            let base_name = pick_field(open_tag, block, &["connectionname", "name"])
                .or_else(|| outer_name.clone());
            let name = match (base_name, targets.len() > 1) {
                (Some(base), true) => Some(format!("{base} #{}", idx + 1)),
                (Some(base), false) => Some(base),
                (None, _) => None,
            };
            push_candidate(
                &mut warnings,
                &mut candidates,
                "navicat",
                name,
                kind,
                host,
                port,
                username,
                database,
                ssl_mode,
                kind_label,
            );
        }
    }
    Ok((candidates, warnings))
}
