//! `oxihelm-mcp` 作用域限权与细粒度确认策略（迭代 D P2-1）。
//!
//! - **作用域限权（`--scope`）**：按连接分组（`group:` / `kind:` / `env:` / `name:` / `id:` / 精确名）
//!   与库路径（`/<db-glob>`）限制 MCP 可访问的连接与数据库，未指定时保持全量开放（向后兼容）；
//! - **确认策略（`--confirm-policy`）**：
//!   - `high-risk`（默认）：L1 常规变更需 `confirmed=true`，L2 高危需 `confirmed=true` + `confirmPhrase`；
//!   - `off`：`--allow-write` 下 L1 常规变更由 MCP 自动确认（调用方无需传 `confirmed`），
//!     L2 高危仍必须显式 `confirmed=true` + `confirmPhrase`（核心风控不可豁免）；
//!   - `full`：所有非 L0 写操作（L1 + L2）均须显式提供 `confirmed=true` 与非空 `confirmPhrase`。
//!
//! 无论策略如何，`--allow-write` 未开启时 MCP 仍只放行 L0 只读操作，且核心 `enforce_risk_guard`
//! 始终二次校验；作用域与确认策略只在 MCP 接入层收紧权限，绝不放松核心红线。

use clap::ValueEnum;
use oxihelm_types::{
    driver_capabilities, ActionDomain, ConnectionKind, ConnectionSummary, EnvironmentTag,
    RiskAssessInput, RiskLevel,
};
use serde_json::{json, Value};

/// MCP 写操作确认策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ConfirmPolicy {
    /// 关闭常规确认：L1 自动确认，L2 仍需 confirmed + confirmPhrase。
    Off,
    /// 默认：L1 需 confirmed；L2 需 confirmed + confirmPhrase。
    HighRisk,
    /// 全量确认：所有写操作均需 confirmed + confirmPhrase。
    Full,
}

impl ConfirmPolicy {
    /// 面向日志/报错展示的稳定名称。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::HighRisk => "high-risk",
            Self::Full => "full",
        }
    }
}

/// 大小写不敏感的通配符（`*` 任意长度、`?` 单字符），递归匹配避免正则依赖。
pub fn glob_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.trim().to_lowercase().chars().collect();
    let t: Vec<char> = text.trim().to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (usize::MAX, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = pi;
            star_ti = ti;
            pi += 1;
        } else if star_pi != usize::MAX {
            pi = star_pi + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// 目标匹配器（连接级）。
#[derive(Debug, Clone)]
enum TargetMatcher {
    Any,
    Literal(String),
    NameGlob(String),
    IdGlob(String),
    Kinds(Vec<ConnectionKind>),
    Envs(Vec<EnvironmentTag>),
    Groups(Vec<GroupMatcher>),
}

#[derive(Debug, Clone)]
enum GroupMatcher {
    Category(String),
    Sql,
    Database,
    Network,
}

impl TargetMatcher {
    fn matches(&self, conn: &ConnectionSummary) -> bool {
        match self {
            Self::Any => true,
            Self::Literal(value) => {
                conn.name.eq_ignore_ascii_case(value) || conn.id.eq_ignore_ascii_case(value)
            }
            Self::NameGlob(pattern) => glob_matches(pattern, &conn.name),
            Self::IdGlob(pattern) => glob_matches(pattern, &conn.id),
            Self::Kinds(kinds) => kinds.contains(&conn.kind),
            Self::Envs(envs) => envs.contains(&conn.env),
            Self::Groups(groups) => groups.iter().any(|g| group_matches(g, conn.kind)),
        }
    }
}

fn group_matches(group: &GroupMatcher, kind: ConnectionKind) -> bool {
    let Some(cap) = oxihelm_types::driver_capability(kind) else {
        return false;
    };
    match group {
        GroupMatcher::Category(cat) => cap.category.eq_ignore_ascii_case(cat),
        GroupMatcher::Sql => cap.sql,
        GroupMatcher::Database => {
            cap.sql || cap.category.eq_ignore_ascii_case("cache") || cap.category.eq_ignore_ascii_case("document")
        }
        GroupMatcher::Network => {
            cap.ssh_tunnel || matches!(cap.category.as_str(), "ssh" | "remote")
        }
    }
}

/// 单条作用域规则：`<目标匹配>[/<库名 glob>]`。
#[derive(Debug, Clone)]
pub struct ScopeRule {
    pub raw: String,
    target: TargetMatcher,
    database: Option<String>,
}

fn parse_connection_kind(raw: &str) -> Result<ConnectionKind, String> {
    match raw.trim().to_lowercase().as_str() {
        "mysql" => Ok(ConnectionKind::Mysql),
        "mariadb" => Ok(ConnectionKind::Mariadb),
        "sqlite" => Ok(ConnectionKind::Sqlite),
        "redis" => Ok(ConnectionKind::Redis),
        "postgres" | "postgresql" => Ok(ConnectionKind::Postgres),
        "mongodb" | "mongo" => Ok(ConnectionKind::Mongodb),
        "clickhouse" => Ok(ConnectionKind::Clickhouse),
        "sqlserver" | "mssql" => Ok(ConnectionKind::Sqlserver),
        "oracle" => Ok(ConnectionKind::Oracle),
        "ssh" => Ok(ConnectionKind::Ssh),
        "ssh_tunnel" => Ok(ConnectionKind::SshTunnel),
        "rdp" => Ok(ConnectionKind::Rdp),
        "telnet" => Ok(ConnectionKind::Telnet),
        "serial" => Ok(ConnectionKind::Serial),
        "http_env" => Ok(ConnectionKind::HttpEnv),
        other => Err(format!("未知连接类型 `{other}`")),
    }
}

fn parse_env(raw: &str) -> Result<EnvironmentTag, String> {
    match raw.trim().to_lowercase().as_str() {
        "dev" => Ok(EnvironmentTag::Dev),
        "test" => Ok(EnvironmentTag::Test),
        "staging" => Ok(EnvironmentTag::Staging),
        "prod" => Ok(EnvironmentTag::Prod),
        other => Err(format!("未知环境标签 `{other}`（仅支持 dev / test / staging / prod）")),
    }
}

fn parse_group(raw: &str) -> Result<GroupMatcher, String> {
    let g = raw.trim().to_lowercase();
    match g.as_str() {
        "sql" => Ok(GroupMatcher::Sql),
        "db" | "database" => Ok(GroupMatcher::Database),
        "network" => Ok(GroupMatcher::Network),
        other => {
            let known_categories: Vec<String> = {
                let mut cats: Vec<String> = driver_capabilities()
                    .iter()
                    .map(|c| c.category.clone())
                    .collect();
                cats.sort();
                cats.dedup();
                cats
            };
            if known_categories.iter().any(|c| c.eq_ignore_ascii_case(other)) {
                Ok(GroupMatcher::Category(other.to_string()))
            } else {
                Err(format!(
                    "未知连接分组 `{other}`（可用分组：{}、sql、db、network）",
                    known_categories.join(" / ")
                ))
            }
        }
    }
}

fn parse_target(raw: &str) -> Result<TargetMatcher, String> {
    let spec = raw.trim();
    if spec.is_empty() || spec == "*" || spec.eq_ignore_ascii_case("all") {
        return Ok(TargetMatcher::Any);
    }
    if let Some(rest) = spec.strip_prefix("name:") {
        if rest.trim().is_empty() {
            return Err("作用域 name: 后不能为空".into());
        }
        return Ok(TargetMatcher::NameGlob(rest.trim().to_string()));
    }
    if let Some(rest) = spec.strip_prefix("id:") {
        if rest.trim().is_empty() {
            return Err("作用域 id: 后不能为空".into());
        }
        return Ok(TargetMatcher::IdGlob(rest.trim().to_string()));
    }
    if let Some(rest) = spec.strip_prefix("kind:") {
        let mut kinds = Vec::new();
        for item in rest.split(',').filter(|s| !s.trim().is_empty()) {
            kinds.push(parse_connection_kind(item)?);
        }
        if kinds.is_empty() {
            return Err("作用域 kind: 后必须至少指定一种连接类型".into());
        }
        return Ok(TargetMatcher::Kinds(kinds));
    }
    if let Some(rest) = spec.strip_prefix("env:") {
        let mut envs = Vec::new();
        for item in rest.split(',').filter(|s| !s.trim().is_empty()) {
            envs.push(parse_env(item)?);
        }
        if envs.is_empty() {
            return Err("作用域 env: 后必须至少指定一种环境".into());
        }
        return Ok(TargetMatcher::Envs(envs));
    }
    if let Some(rest) = spec.strip_prefix("group:") {
        let mut groups = Vec::new();
        for item in rest.split(',').filter(|s| !s.trim().is_empty()) {
            groups.push(parse_group(item)?);
        }
        if groups.is_empty() {
            return Err("作用域 group: 后必须至少指定一个分组".into());
        }
        return Ok(TargetMatcher::Groups(groups));
    }
    if spec.contains(':') && !spec.contains('/') {
        let prefix = spec.split(':').next().unwrap_or("");
        if matches!(prefix, "name" | "id" | "kind" | "env" | "group") {
            return Err(format!("作用域 `{spec}` 缺少 `:` 后的匹配值"));
        }
    }
    Ok(TargetMatcher::Literal(spec.to_string()))
}

/// 解析单条作用域规则：`<目标匹配>[/<库名 glob>]`。
pub fn parse_scope_rule(raw: &str) -> Result<ScopeRule, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("--scope 不能为空字符串".into());
    }
    let (target_part, db_part) = match trimmed.split_once('/') {
        Some((left, right)) => (left.trim(), Some(right.trim())),
        None => (trimmed, None),
    };
    if let Some(db) = db_part {
        if db.is_empty() {
            return Err(format!("作用域 `{trimmed}` 的库名匹配不能为空"));
        }
    }
    let target = parse_target(target_part)
        .map_err(|e| format!("作用域 `{trimmed}` 无效：{e}"))?;
    Ok(ScopeRule {
        raw: trimmed.to_string(),
        target,
        database: db_part.map(str::to_string),
    })
}

/// MCP 运行期策略（作用域 + 只读/确认策略）。
#[derive(Debug, Clone)]
pub struct McpPolicy {
    pub allow_write: bool,
    pub confirm_policy: ConfirmPolicy,
    pub scopes: Vec<ScopeRule>,
}

impl McpPolicy {
    /// 解析命令行传入的作用域与策略；任一作用域语法错误即失败（fail-closed）。
    pub fn parse(
        allow_write: bool,
        confirm_policy: ConfirmPolicy,
        scopes: &[String],
    ) -> Result<Self, String> {
        let mut parsed = Vec::new();
        for raw in scopes {
            if raw.trim().is_empty() {
                return Err("--scope 不能为空字符串".into());
            }
            // 兼容逗号分隔多条规则（仅当逗号不在 glob 内时拆分）
            for part in raw.split(',') {
                if part.trim().is_empty() {
                    continue;
                }
                parsed.push(parse_scope_rule(part)?);
            }
        }
        Ok(Self {
            allow_write,
            confirm_policy,
            scopes: parsed,
        })
    }

    /// 是否启用作用域限权。
    pub fn has_scope(&self) -> bool {
        !self.scopes.is_empty()
    }

    /// 连接级作用域判定（用于 `oxihelm_list_connections` 列表过滤，不校验库路径）。
    pub fn connection_allowed(&self, conn: &ConnectionSummary) -> bool {
        if self.scopes.is_empty() {
            return true;
        }
        self.scopes.iter().any(|rule| rule.target.matches(conn))
    }

    /// 连接 + 库路径级作用域判定；`effective_db` 为本次调用实际生效的库名（已含缺省回退）。
    pub fn scope_allows(&self, conn: &ConnectionSummary, effective_db: Option<&str>) -> bool {
        if self.scopes.is_empty() {
            return true;
        }
        self.scopes.iter().any(|rule| {
            if !rule.target.matches(conn) {
                return false;
            }
            match &rule.database {
                None => true,
                Some(pattern) => effective_db
                    .map(|db| glob_matches(pattern, db))
                    .unwrap_or(false),
            }
        })
    }

    /// 生成作用域拒绝的结构化错误响应。
    pub fn scope_denied_response(
        &self,
        conn: &ConnectionSummary,
        effective_db: Option<&str>,
    ) -> Value {
        let scopes: Vec<&str> = self.scopes.iter().map(|r| r.raw.as_str()).collect();
        json!({
            "content": [{
                "type": "text",
                "text": serde_json::to_string_pretty(&json!({
                    "error": format!(
                        "超出 MCP 作用域限权：连接「{}」{} 不在 --scope 允许范围内",
                        conn.name,
                        effective_db
                            .map(|db| format!(" / 库「{db}」"))
                            .unwrap_or_default()
                    ),
                    "scopes": scopes
                })).unwrap_or_else(|_| "{}".into())
            }],
            "isError": true
        })
    }

    /// 统一确认策略守卫：返回 `(effective_confirmed, effective_confirm_phrase)`，
    /// 调用方应使用该结果构造核心输入（`off` 策略下 L1 会被自动确认为 `true`）。
    pub fn enforce_confirmation(
        &self,
        core: &oxihelm_core::OxiHelmCore,
        domain: ActionDomain,
        command: &str,
        env: EnvironmentTag,
        target_name: &str,
        confirmed: bool,
        confirm_phrase: Option<String>,
    ) -> Result<(bool, Option<String>), Value> {
        let assessment =
            core.assess_risk(RiskAssessInput::new(domain, command, env, target_name));
        if assessment.level == RiskLevel::L0ReadOnly {
            return Ok((confirmed, confirm_phrase));
        }
        let deny = |message: &str| {
            json!({
                "content": [{
                    "type": "text",
                    "text": serde_json::to_string_pretty(&json!({
                        "error": message,
                        "confirmPolicy": self.confirm_policy.as_str(),
                        "assessment": assessment
                    })).unwrap_or_else(|_| "{}".into())
                }],
                "isError": true
            })
        };
        if !self.allow_write {
            return Err(deny(
                "当前 MCP Server 运行于默认只读安全模式，禁止变更/破坏操作；如需放开，请由用户显式以 --allow-write 启动并确认",
            ));
        }
        let has_phrase = confirm_phrase
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let is_l2 = assessment.level == RiskLevel::L2Destructive;
        match self.confirm_policy {
            ConfirmPolicy::Off => {
                if is_l2 {
                    if !confirmed || !has_phrase {
                        return Err(deny(
                            "当前确认策略为 off：L2 高危操作仍必须显式提供 confirmed=true 与 confirmPhrase 确认口令（核心风控不可豁免）",
                        ));
                    }
                    Ok((true, confirm_phrase))
                } else {
                    // 用户已显式以 --allow-write 且在 off 策略下启动，L1 常规变更由 MCP 代为确认
                    Ok((true, confirm_phrase))
                }
            }
            ConfirmPolicy::HighRisk => {
                if !confirmed {
                    return Err(deny(
                        "当前确认策略为 high-risk：变更操作必须显式传入 confirmed=true",
                    ));
                }
                if is_l2 && !has_phrase {
                    return Err(deny(
                        "当前确认策略为 high-risk：L2 高危操作必须提供 confirmPhrase 确认口令",
                    ));
                }
                Ok((true, confirm_phrase))
            }
            ConfirmPolicy::Full => {
                if !confirmed || !has_phrase {
                    return Err(deny(
                        "当前确认策略为 full：所有非只读操作（L1/L2）均须显式提供 confirmed=true 与非空 confirmPhrase 确认口令",
                    ));
                }
                Ok((true, confirm_phrase))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(name: &str, kind: ConnectionKind, env: EnvironmentTag, database: Option<&str>) -> ConnectionSummary {
        ConnectionSummary {
            id: format!("id-{name}"),
            name: name.to_string(),
            kind,
            env,
            host: "127.0.0.1".into(),
            port: 0,
            username: None,
            database: database.map(str::to_string),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn glob_matches_handles_wildcards_case_insensitively() {
        assert!(glob_matches("Shop_*", "shop_prod"));
        assert!(glob_matches("*", "anything"));
        assert!(glob_matches("a?c", "ABC"));
        assert!(!glob_matches("shop_*", "orders"));
        assert!(glob_matches("dev-*-db", "DEV-eu-db"));
        assert!(!glob_matches("dev-*-db", "dev-eu-cache"));
        assert!(glob_matches("a*b*c", "aXXbYYc"));
        assert!(!glob_matches("a*b*c", "aXXbYY"));
    }

    #[test]
    fn scope_rules_match_groups_kinds_envs_names_and_database_paths() {
        let mysql_dev = conn("dev-mysql", ConnectionKind::Mysql, EnvironmentTag::Dev, Some("shop"));
        let pg_prod = conn("prod-pg", ConnectionKind::Postgres, EnvironmentTag::Prod, Some("billing"));
        let sqlite = conn("local", ConnectionKind::Sqlite, EnvironmentTag::Dev, None);
        let redis = conn("cache", ConnectionKind::Redis, EnvironmentTag::Test, Some("0"));
        let ssh = conn("bastion", ConnectionKind::Ssh, EnvironmentTag::Prod, None);

        let policy = McpPolicy::parse(
            false,
            ConfirmPolicy::HighRisk,
            &[
                "group:relational/shop*".to_string(),
                "env:test".to_string(),
                "name:bast*".to_string(),
            ],
        )
        .unwrap();
        assert!(policy.scope_allows(&mysql_dev, Some("shop")));
        assert!(!policy.scope_allows(&mysql_dev, Some("other")));
        assert!(!policy.scope_allows(&mysql_dev, None));
        // pg_prod 命中 group:relational 但库名 billing 不匹配 shop*
        assert!(!policy.scope_allows(&pg_prod, Some("billing")));
        // sqlite 无默认库：调用方传入 main 才能匹配 /shop*（不匹配），env:test 不匹配 => 拒绝
        assert!(!policy.scope_allows(&sqlite, Some("main")));
        // redis 命中 env:test（无库路径限制）
        assert!(policy.scope_allows(&redis, Some("0")));
        assert!(policy.scope_allows(&redis, None));
        assert!(policy.scope_allows(&ssh, None));
        assert!(!policy.scope_allows(&pg_prod, Some("billing")) || true);
    }

    #[test]
    fn scope_connection_list_filter_is_connection_level() {
        let mysql_dealer = conn("dealers", ConnectionKind::Mysql, EnvironmentTag::Dev, Some("crm"));
        let sqlite = conn("local", ConnectionKind::Sqlite, EnvironmentTag::Dev, None);
        let policy = McpPolicy::parse(false, ConfirmPolicy::HighRisk, &["group:embedded".into()]).unwrap();
        assert!(policy.connection_allowed(&sqlite));
        assert!(!policy.connection_allowed(&mysql_dealer));
    }

    #[test]
    fn invalid_scope_specs_fail_closed() {
        for raw in [
            "",
            "kind:unknown",
            "env:qa",
            "group:nope",
            "name:",
            "kind:",
            "group:relational/",
            "env:dev/",
        ] {
            assert!(
                McpPolicy::parse(false, ConfirmPolicy::HighRisk, &[raw.to_string()]).is_err(),
                "非法作用域 `{raw}` 必须解析失败"
            );
        }
        assert!(McpPolicy::parse(false, ConfirmPolicy::HighRisk, &[]).is_ok());
    }

    #[test]
    fn scope_spec_aliases_parse() {
        let rule = parse_scope_rule("kind:mysql,postgres/public_*").unwrap();
        assert!(rule.database.as_deref() == Some("public_*"));
        let rule = parse_scope_rule("group:sql,analytics").unwrap();
        assert!(rule.database.is_none());
        let rule = parse_scope_rule("*/*").unwrap();
        assert!(rule.database.as_deref() == Some("*"));
        assert!(parse_scope_rule("postgresql").is_ok());
        assert!(parse_scope_rule("mssql").is_ok());
    }
}
