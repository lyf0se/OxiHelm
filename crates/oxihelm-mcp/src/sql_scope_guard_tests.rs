//! SQL 作用域守卫单元测试（SQLite ATTACH/跨库限定名/多引擎前缀/表名参数越权）。

use super::*;

use oxihelm_types::EnvironmentTag;

fn conn(name: &str, kind: ConnectionKind, database: Option<&str>) -> ConnectionSummary {
    ConnectionSummary {
        id: format!("id-{name}"),
        name: name.to_string(),
        kind,
        env: EnvironmentTag::Dev,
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

fn scoped(spec: &str, allow_write: bool) -> McpPolicy {
    McpPolicy::parse(
        allow_write,
        crate::policy::ConfirmPolicy::Off,
        &[spec.into()],
    )
    .unwrap()
}

#[test]
fn sqlite_scope_blocks_attach_detach_vacuum_into_and_other_schemas() {
    let c = conn("allowed", ConnectionKind::Sqlite, Some("main"));
    let policy = scoped("name:allowed/main", false);
    assert!(validate_scoped_sql(&policy, &c, Some("main"), "SELECT * FROM t").is_ok());
    assert!(validate_scoped_sql(&policy, &c, Some("main"), "SELECT * FROM main.t").is_ok());
    assert!(validate_scoped_sql(&policy, &c, Some("main"), "SELECT * FROM temp.t").is_ok());
    for sql in [
        "ATTACH DATABASE '/tmp/denied.sqlite' AS x",
        "attach database 'x.db' as x",
        "DETACH DATABASE x",
        "VACUUM INTO '/tmp/copy.sqlite'",
        "SELECT * FROM other.t",
        "INSERT INTO x.t VALUES (1)",
    ] {
        let err = validate_scoped_sql(&policy, &c, Some("main"), sql)
            .expect_err(&format!("应拒绝越界 SQL: {sql}"));
        let text = err["content"][0]["text"].as_str().unwrap_or_default();
        assert!(text.contains("超出 MCP 作用域限权"), "{sql} => {text}");
    }
    // 字符串字面量中的关键字不误伤
    assert!(validate_scoped_sql(&policy, &c, Some("main"), "SELECT 'attach' AS word").is_ok());
    // CTE 名称属于单段标识符，正常放行
    assert!(validate_scoped_sql(
        &policy,
        &c,
        Some("main"),
        "WITH c AS (SELECT * FROM main.t) SELECT * FROM c"
    )
    .is_ok());
}

#[test]
fn mysql_clickhouse_sqlserver_oracle_qualified_names_respect_scope() {
    let mysql = conn("m", ConnectionKind::Mysql, Some("shop_a"));
    let mp = scoped("name:m/shop_*", false);
    assert!(validate_scoped_sql(&mp, &mysql, Some("shop_a"), "SELECT * FROM shop_b.t").is_ok());
    assert!(validate_scoped_sql(&mp, &mysql, Some("shop_a"), "SELECT * FROM t").is_ok());
    for sql in [
        "SELECT * FROM billing.t",
        "INSERT INTO billing.t VALUES (1)",
        "UPDATE billing.t SET x = 1",
        "DELETE FROM billing.t WHERE id = 1",
        "DROP TABLE billing.t",
        "CREATE VIEW billing.v AS SELECT 1",
        "SELECT * FROM (SELECT * FROM billing.t) x",
    ] {
        assert!(
            validate_scoped_sql(&mp, &mysql, Some("shop_a"), sql).is_err(),
            "MySQL 跨库 SQL 应被拒绝: {sql}"
        );
    }
    // 无法解析 SQL 时 fail-closed
    assert!(validate_scoped_sql(&mp, &mysql, Some("shop_a"), "SELECT FROM WHERE ???").is_err());

    let sqlserver = conn("ms", ConnectionKind::Sqlserver, Some("shop"));
    let sp = scoped("name:ms/shop", false);
    assert!(validate_scoped_sql(
        &sp,
        &sqlserver,
        Some("shop"),
        "SELECT [id] FROM [dbo].[users]"
    )
    .is_ok());
    assert!(validate_scoped_sql(
        &sp,
        &sqlserver,
        Some("shop"),
        "SELECT * FROM [shop].[dbo].[users]"
    )
    .is_ok());
    assert!(validate_scoped_sql(
        &sp,
        &sqlserver,
        Some("shop"),
        "SELECT * FROM [other].[dbo].[users]"
    )
    .is_err());
    assert!(validate_scoped_sql(
        &sp,
        &sqlserver,
        Some("shop"),
        "SELECT * FROM [srv].[shop].[dbo].[users]"
    )
    .is_err());

    let oracle = conn("ora", ConnectionKind::Oracle, Some("SCOTT"));
    let op = scoped("name:ora/SCOTT", false);
    assert!(validate_scoped_sql(&op, &oracle, Some("SCOTT"), "SELECT * FROM SCOTT.EMP").is_ok());
    assert!(validate_scoped_sql(&op, &oracle, Some("SCOTT"), "SELECT * FROM EMP").is_ok());
    assert!(
        validate_scoped_sql(&op, &oracle, Some("SCOTT"), "SELECT * FROM DENIED.USERS").is_err()
    );

    let clickhouse = conn("ch", ConnectionKind::Clickhouse, Some("analytics"));
    let cp = scoped("name:ch/analytics*", false);
    assert!(validate_scoped_sql(
        &cp,
        &clickhouse,
        Some("analytics"),
        "SELECT * FROM analytics.events"
    )
    .is_ok());
    assert!(validate_scoped_sql(
        &cp,
        &clickhouse,
        Some("analytics"),
        "SELECT * FROM other.events"
    )
    .is_err());
    assert!(validate_scoped_sql(
        &cp,
        &clickhouse,
        Some("analytics"),
        "SELECT * FROM file('x.csv')"
    )
    .is_err());
}

#[test]
fn qualified_table_argument_cannot_override_scope() {
    let oracle = conn("ora", ConnectionKind::Oracle, Some("SCOTT"));
    let op = scoped("name:ora/SCOTT", false);
    assert!(validate_scoped_table_name(&op, &oracle, "EMP").is_ok());
    assert!(validate_scoped_table_name(&op, &oracle, "SCOTT.EMP").is_ok());
    assert!(validate_scoped_table_name(&op, &oracle, "DENIED.USERS").is_err());
    assert!(validate_scoped_table_name(&op, &oracle, "\"DENIED\".\"USERS\"").is_err());

    let mysql = conn("m", ConnectionKind::Mysql, Some("shop_a"));
    let mp = scoped("name:m/shop_*", false);
    assert!(validate_scoped_table_name(&mp, &mysql, "shop_b.orders").is_ok());
    assert!(validate_scoped_table_name(&mp, &mysql, "`billing`.orders").is_err());

    let sqlite = conn("s", ConnectionKind::Sqlite, Some("main"));
    let sp = scoped("name:s/main", false);
    assert!(validate_scoped_table_name(&sp, &sqlite, "main.users").is_ok());
    assert!(validate_scoped_table_name(&sp, &sqlite, "other.users").is_err());

    let pg = conn("pg", ConnectionKind::Postgres, Some("app"));
    let pp = scoped("name:pg/app", false);
    assert!(validate_scoped_table_name(&pp, &pg, "sales.orders").is_ok());

    // 未启用或该连接不受库路径约束时全部放行
    let unrestricted = McpPolicy::parse(false, crate::policy::ConfirmPolicy::Off, &[]).unwrap();
    assert!(validate_scoped_table_name(&unrestricted, &oracle, "DENIED.USERS").is_ok());
    assert!(validate_scoped_sql(
        &unrestricted,
        &sqlite,
        Some("main"),
        "ATTACH DATABASE 'x' AS x"
    )
    .is_ok());
}
