//! 外部客户端连接配置解析的通用 URL / 类型 / 端口纯函数（`connection_import` 子模块）。

use oxihelm_types::{ConnectionKind, DbSslMode};

pub(super) fn default_port(kind: ConnectionKind) -> u16 {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => 3306,
        ConnectionKind::Postgres => 5432,
        ConnectionKind::Redis => 6379,
        ConnectionKind::Mongodb => 27017,
        ConnectionKind::Clickhouse => 8123,
        ConnectionKind::Sqlserver => 1433,
        ConnectionKind::Oracle => 1521,
        _ => 0,
    }
}

pub(super) fn supported_import_kind(kind: ConnectionKind) -> bool {
    matches!(
        kind,
        ConnectionKind::Mysql
            | ConnectionKind::Mariadb
            | ConnectionKind::Postgres
            | ConnectionKind::Sqlite
            | ConnectionKind::Redis
            | ConnectionKind::Mongodb
            | ConnectionKind::Clickhouse
            | ConnectionKind::Sqlserver
            | ConnectionKind::Oracle
    )
}

pub(super) fn kind_from_label(label: &str) -> Option<ConnectionKind> {
    let lower = label.to_ascii_lowercase();
    let has = |needle: &str| lower.contains(needle);
    if has("maria") {
        return Some(ConnectionKind::Mariadb);
    }
    if has("mysql") {
        return Some(ConnectionKind::Mysql);
    }
    if has("sqlite") {
        return Some(ConnectionKind::Sqlite);
    }
    if has("sql server") || has("sqlserver") || has("mssql") || has("microsoft") {
        return Some(ConnectionKind::Sqlserver);
    }
    if has("postgres") || has("postgre") || lower == "pg" || has("pgsql") {
        return Some(ConnectionKind::Postgres);
    }
    if has("oracle") || has("ora") && has("thin") {
        return Some(ConnectionKind::Oracle);
    }
    if has("clickhouse") {
        return Some(ConnectionKind::Clickhouse);
    }
    if has("mongo") {
        return Some(ConnectionKind::Mongodb);
    }
    if has("redis") {
        return Some(ConnectionKind::Redis);
    }
    None
}

pub(super) fn strip_prefix_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() >= prefix.len()
        && text.is_char_boundary(prefix.len())
        && text[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        Some(&text[prefix.len()..])
    } else {
        None
    }
}

pub(super) fn infer_ssl_from_query(query: &str) -> Option<DbSslMode> {
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim().to_ascii_lowercase();
        match key.as_str() {
            "sslmode" => match value.as_str() {
                "disable" | "disabled" => return Some(DbSslMode::Disabled),
                "allow" | "require" | "required" => return Some(DbSslMode::Required),
                "prefer" | "preferred" => return Some(DbSslMode::Preferred),
                "verify-ca" | "verify_ca" | "verify-full" => return Some(DbSslMode::VerifyCa),
                _ => {}
            },
            "ssl" | "usessl" | "requiressl" | "tls" => {
                if matches!(value.as_str(), "true" | "1" | "yes" | "required") {
                    return Some(DbSslMode::Preferred);
                }
                if matches!(value.as_str(), "false" | "0" | "no") {
                    return Some(DbSslMode::Disabled);
                }
            }
            _ => {}
        }
    }
    None
}

#[derive(Debug, Default, Clone)]
pub(super) struct ParsedUrl {
    pub(super) kind: Option<ConnectionKind>,
    pub(super) host: Option<String>,
    pub(super) port: Option<u16>,
    pub(super) database: Option<String>,
    pub(super) username: Option<String>,
    pub(super) ssl_mode: Option<DbSslMode>,
}

/// 解析 `[userinfo@]host[:port]`（支持 IPv6 方括号），返回 `(username, host, port)`。
pub(super) fn parse_authority(authority: &str) -> (Option<String>, Option<String>, Option<u16>) {
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((user, rest)) => (Some(user), rest),
        None => (None, authority),
    };
    let username = userinfo
        .and_then(|u| u.split(':').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let hostport = hostport.trim().trim_end_matches('/');
    if hostport.is_empty() {
        return (username, None, None);
    }
    if let Some(rest) = hostport.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = tail
                .strip_prefix(':')
                .and_then(|p| p.trim().parse::<u16>().ok());
            return (username, Some(host.to_owned()), port);
        }
    }
    match hostport.rsplit_once(':') {
        Some((host, port_text)) if !host.contains(':') => match port_text.trim().parse::<u16>() {
            Ok(port) => (username, Some(host.to_owned()), Some(port)),
            Err(_) => (username, Some(hostport.to_owned()), None),
        },
        _ => (username, Some(hostport.to_owned()), None),
    }
}

/// 解析 JDBC / 原生连接 URL 为统一连接元数据片段。
pub(super) fn parse_connection_url(raw: &str) -> ParsedUrl {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ParsedUrl::default();
    }
    let mut out = ParsedUrl::default();

    // SQLite JDBC：路径即 host
    if let Some(rest) = strip_prefix_ci(trimmed, "jdbc:sqlite:") {
        out.kind = Some(ConnectionKind::Sqlite);
        let path = rest.trim().trim_start_matches("//").trim();
        if !path.is_empty() {
            out.host = Some(path.to_owned());
        }
        return out;
    }

    // Oracle JDBC：jdbc:oracle:thin:@//host:port/service 或 @host:port:sid
    if let Some(rest) = strip_prefix_ci(trimmed, "jdbc:oracle:") {
        out.kind = Some(ConnectionKind::Oracle);
        if let Some((_, target)) = rest.split_once('@') {
            let target = target.trim().trim_start_matches("//");
            let (hostport, db) = match target.split_once('/') {
                Some((hp, service)) => (hp, Some(service.trim().to_owned())),
                None => match target.rsplit_once(':') {
                    Some((hp, sid))
                        if hp.contains(':') || sid.chars().all(|c| c.is_ascii_alphanumeric()) =>
                    {
                        (hp, Some(sid.trim().to_owned()))
                    }
                    _ => (target, None),
                },
            };
            let (_, host, port) = parse_authority(hostport);
            out.host = host;
            out.port = port;
            out.database = db.filter(|s| !s.is_empty());
        }
        return out;
    }

    // SQL Server JDBC：jdbc:sqlserver://host:port;databaseName=db;encrypt=true
    if let Some(rest) = strip_prefix_ci(trimmed, "jdbc:sqlserver:") {
        out.kind = Some(ConnectionKind::Sqlserver);
        let body = rest.trim().trim_start_matches("//");
        let mut parts = body.split(';');
        let authority = parts.next().unwrap_or("");
        let (_, host, port) = parse_authority(authority);
        out.host = host;
        out.port = port;
        for part in parts {
            if let Some((k, v)) = part.split_once('=') {
                match k.trim().to_ascii_lowercase().as_str() {
                    "databasename" | "database" => {
                        out.database = Some(v.trim().to_owned()).filter(|s| !s.is_empty())
                    }
                    "encrypt" => {
                        let lower = v.trim().to_ascii_lowercase();
                        if lower == "true" {
                            out.ssl_mode = Some(DbSslMode::Required);
                        } else if lower == "false" {
                            out.ssl_mode = Some(DbSslMode::Disabled);
                        }
                    }
                    _ => {}
                }
            }
        }
        return out;
    }

    // MongoDB / Redis 原生 URI
    if let Some(rest) = strip_prefix_ci(trimmed, "mongodb+srv://") {
        out.kind = Some(ConnectionKind::Mongodb);
        fill_native_uri(&mut out, rest, 27017);
        return out;
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "mongodb://") {
        out.kind = Some(ConnectionKind::Mongodb);
        fill_native_uri(&mut out, rest, 27017);
        return out;
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "rediss://") {
        out.kind = Some(ConnectionKind::Redis);
        fill_native_uri(&mut out, rest, 6379);
        if out.ssl_mode.is_none() {
            out.ssl_mode = Some(DbSslMode::Required);
        }
        return out;
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "redis://") {
        out.kind = Some(ConnectionKind::Redis);
        fill_native_uri(&mut out, rest, 6379);
        return out;
    }

    // 其余 JDBC / 普通 scheme
    let jdbc_rest = strip_prefix_ci(trimmed, "jdbc:").unwrap_or(trimmed);
    let (scheme, rest) = match jdbc_rest.split_once("://") {
        Some((scheme, rest)) => (scheme, Some(rest)),
        None => match jdbc_rest.split_once(':') {
            Some((scheme, rest)) if rest.starts_with("//") => (scheme, Some(&rest[2..])),
            _ => (jdbc_rest, None),
        },
    };
    out.kind = kind_from_label(scheme);
    if let Some(rest) = rest {
        let port_default = default_port(out.kind.unwrap_or(ConnectionKind::Mysql));
        fill_native_uri(&mut out, rest, port_default);
    }
    out
}

/// 对连接详情 / URL 强制脱敏：剥离 `scheme://user:password@host` 中的整个 userinfo，
/// 并把 query（`?`/`&`）与分号段（SQL Server JDBC `;password=...`）中的凭据参数值替换为 `***`。
/// 确保外部配置文件中的明文密码绝不会透传到前端预览或日志。
pub(super) fn redact_connection_detail(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = trimmed.to_owned();
    if let Some(scheme_end) = out.find("://") {
        let auth_start = scheme_end + 3;
        let auth_end = out[auth_start..]
            .find(['/', '?', ';', '#'])
            .map(|pos| auth_start + pos)
            .unwrap_or(out.len());
        if let Some(at_rel) = out[auth_start..auth_end].rfind('@') {
            let at = auth_start + at_rel;
            // 整体移除 user:password@，仅保留 scheme://host 起点的无凭据目标
            out.replace_range(auth_start..=at, "");
        }
    } else if let Some(at) = out.find('@') {
        // Oracle thin 风格 `jdbc:oracle:thin:user/password@host`（无 `://`）：保留用户名并遮蔽 password 段
        if let Some(colon) = out[..at].rfind(':') {
            let creds = out[colon + 1..at].to_owned();
            if let Some(slash) = creds.find('/') {
                out.replace_range(colon + 1..at, &format!("{}/***", &creds[..slash]));
            } else if !creds.is_empty() {
                out.replace_range(colon + 1..at, "***");
            }
        }
    }
    redact_secret_params(&out)
}

fn redact_secret_params(input: &str) -> String {
    const SECRET_KEYS: [&str; 4] = ["password", "pwd", "passwd", "pass"];
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let Some(next_delim) = rest.find(['?', '&', ';']) else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..=next_delim]);
        rest = &rest[next_delim + 1..];
        let key_end = rest.find(['=', '&', ';', '?']).unwrap_or(rest.len());
        let key = &rest[..key_end];
        out.push_str(key);
        if key_end < rest.len() && rest[key_end..].starts_with('=') {
            out.push('=');
            let value_start = key_end + 1;
            let value_end = rest[value_start..]
                .find(['&', ';', '?'])
                .map(|pos| value_start + pos)
                .unwrap_or(rest.len());
            let key_lower = key.trim().to_ascii_lowercase();
            if SECRET_KEYS.contains(&key_lower.as_str()) {
                out.push_str("***");
            } else {
                out.push_str(&rest[value_start..value_end]);
            }
            rest = &rest[value_end..];
        } else {
            rest = &rest[key_end..];
        }
    }
    out
}

fn fill_native_uri(out: &mut ParsedUrl, rest: &str, default_port_value: u16) {
    let (without_fragment, query) = match rest.split_once('?') {
        Some((left, q)) => (left, Some(q)),
        None => (rest, None),
    };
    let (authority, path) = match without_fragment.split_once('/') {
        Some((a, p)) => (a, p),
        None => (without_fragment, ""),
    };
    let (user, host, port) = parse_authority(authority);
    out.username = user;
    out.host = host;
    out.port = port.or(Some(default_port_value)).filter(|p| *p > 0);
    let db = path.trim().trim_start_matches('/');
    if !db.is_empty() {
        if out.kind == Some(ConnectionKind::Redis) {
            let numeric = db.split('/').next().unwrap_or(db);
            if numeric.chars().all(|c| c.is_ascii_digit()) {
                out.database = Some(numeric.to_owned());
            }
        } else {
            out.database = Some(db.to_owned());
        }
    }
    if let Some(q) = query {
        out.ssl_mode = infer_ssl_from_query(q).or(out.ssl_mode);
    }
}
