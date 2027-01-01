//! `policy` 作用域限权与确认策略单元测试。

use super::*;
use oxihelm_types::ConnectionSummary;

fn conn(
    name: &str,
    kind: ConnectionKind,
    env: EnvironmentTag,
    database: Option<&str>,
) -> ConnectionSummary {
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
    let mysql_dev = conn(
        "dev-mysql",
        ConnectionKind::Mysql,
        EnvironmentTag::Dev,
        Some("shop"),
    );
    let pg_prod = conn(
        "prod-pg",
        ConnectionKind::Postgres,
        EnvironmentTag::Prod,
        Some("billing"),
    );
    let sqlite = conn("local", ConnectionKind::Sqlite, EnvironmentTag::Dev, None);
    let redis = conn(
        "cache",
        ConnectionKind::Redis,
        EnvironmentTag::Test,
        Some("0"),
    );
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
}

#[test]
fn scope_connection_list_filter_is_connection_level() {
    let mysql_dealer = conn(
        "dealers",
        ConnectionKind::Mysql,
        EnvironmentTag::Dev,
        Some("crm"),
    );
    let sqlite = conn("local", ConnectionKind::Sqlite, EnvironmentTag::Dev, None);
    let policy =
        McpPolicy::parse(false, ConfirmPolicy::HighRisk, &["group:embedded".into()]).unwrap();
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
fn comma_lists_stay_inside_one_scope_rule() {
    let mysql = conn("a", ConnectionKind::Mysql, EnvironmentTag::Dev, None);
    let pg = conn("b", ConnectionKind::Postgres, EnvironmentTag::Dev, None);
    let sqlite = conn("c", ConnectionKind::Sqlite, EnvironmentTag::Dev, None);
    let policy = McpPolicy::parse(
        false,
        ConfirmPolicy::HighRisk,
        &["kind:mysql,postgres/public_*".into()],
    )
    .unwrap();
    assert_eq!(policy.scopes.len(), 1, "逗号列表不得被拆成多条规则");
    assert!(policy.scope_allows(&mysql, Some("public_a")));
    assert!(policy.scope_allows(&pg, Some("public_b")));
    assert!(!policy.scope_allows(&pg, Some("private_b")));
    assert!(!policy.scope_allows(&sqlite, Some("public_c")));

    let grouped = McpPolicy::parse(
        false,
        ConfirmPolicy::HighRisk,
        &[
            "group:relational,analytics/shop_*".into(),
            "env:test".into(),
        ],
    )
    .unwrap();
    assert_eq!(grouped.scopes.len(), 2);
    let clickhouse = conn("ch", ConnectionKind::Clickhouse, EnvironmentTag::Dev, None);
    assert!(grouped.scope_allows(&clickhouse, Some("shop_events")));
    assert!(!grouped.scope_allows(&clickhouse, Some("other")));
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
