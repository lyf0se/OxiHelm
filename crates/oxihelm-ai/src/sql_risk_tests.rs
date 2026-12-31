//! SQL 风控绕过回归测试（空格 / 注释 / 换行 / Redis 脚本 / 方言解析）。

use crate::assess_command_risk;
use oxihelm_types::{EnvironmentTag, RiskAssessInput, RiskLevel};

fn sql_req(command: &str) -> RiskAssessInput {
    RiskAssessInput::new(
        oxihelm_types::ActionDomain::Sql,
        command,
        EnvironmentTag::Dev,
        "dev_pg",
    )
}

#[test]
fn test_function_call_whitespace_and_comment_bypass_are_blocked() {
    for cmd in [
        "SELECT pg_terminate_backend(12345)",
        "SELECT pg_terminate_backend (12345)",
        "SELECT pg_terminate_backend\n(12345)",
        "SELECT pg_terminate_backend /* comment */ (12345)",
        "SELECT pg_catalog.pg_terminate_backend ( 12345 )",
        "SELECT \"pg_terminate_backend\" (12345)",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_eq!(r.level, RiskLevel::L2Destructive, "应命中 L2: {cmd}");
    }
    let cancel =
        assess_command_risk(&sql_req("SELECT pg_cancel_backend (12345)").with_dialect("postgres"));
    assert_eq!(cancel.level, RiskLevel::L1WriteChange);
}

#[test]
fn test_new_high_risk_functions_are_detected() {
    for cmd in [
        "SELECT lo_unlink(12345)",
        "SELECT dblink_exec('conn', 'DROP TABLE t')",
        "SELECT load_extension('evil.so')",
        "SELECT pg_execute_server_program('id')",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_eq!(r.level, RiskLevel::L2Destructive, "应命中 L2: {cmd}");
    }
    let setval = assess_command_risk(&sql_req("SELECT setval('seq', 100)"));
    assert_eq!(setval.level, RiskLevel::L1WriteChange);
}

#[test]
fn test_unparsed_keyword_bypass_newline_tab_and_comment() {
    for cmd in [
        "DROP TABLE users",
        "DROP\nTABLE users",
        "DROP\tTABLE users",
        "DROP/**/TABLE users",
        "DROP /* c */ TABLE users",
        "TRUNCATE\nTABLE orders",
        "ALTER\tTABLE users ADD COLUMN x INT",
    ] {
        let r = assess_command_risk(&sql_req(cmd));
        assert_eq!(r.level, RiskLevel::L2Destructive, "应命中 L2: {cmd:?}");
    }
    // MySQL 可执行注释夹带 DROP
    let exec_comment = assess_command_risk(&sql_req("SELECT 1 /*!50000 ; DROP TABLE users */"));
    assert_eq!(exec_comment.level, RiskLevel::L2Destructive);
}

#[test]
fn test_dialect_specific_queries_parse_as_readonly() {
    let mysql_backtick =
        assess_command_risk(&sql_req("SELECT `id` FROM `users`").with_dialect("mysql"));
    assert_eq!(mysql_backtick.level, RiskLevel::L0ReadOnly);
    let pg_cast = assess_command_risk(&sql_req("SELECT '1'::int AS v").with_dialect("postgres"));
    assert_eq!(pg_cast.level, RiskLevel::L0ReadOnly);
    let mssql =
        assess_command_risk(&sql_req("SELECT [id] FROM [dbo].[users]").with_dialect("sqlserver"));
    assert_eq!(mssql.level, RiskLevel::L0ReadOnly);
}

#[test]
fn test_kill_pseudo_commands_and_multistatement() {
    let kill_query = assess_command_risk(&sql_req("KILL /* c */ QUERY 42"));
    assert_eq!(kill_query.level, RiskLevel::L1WriteChange);
    let kill_conn = assess_command_risk(&sql_req("KILL\n42"));
    assert_eq!(kill_conn.level, RiskLevel::L2Destructive);
    let multi = assess_command_risk(&sql_req("SELECT 1; DROP TABLE orders;"));
    assert_eq!(multi.level, RiskLevel::L2Destructive);
}

#[test]
fn test_lexer_ignores_string_literals_and_comments() {
    let r = assess_command_risk(&sql_req(
        "SELECT 'DROP TABLE users; pg_terminate_backend(1)' AS note -- DROP TABLE",
    ));
    assert_eq!(r.level, RiskLevel::L0ReadOnly);
}

#[test]
fn test_cte_dml_and_explain_analyze_are_not_readonly() {
    for cmd in [
        "WITH cte AS (UPDATE users SET name = 'x' WHERE id = 1 RETURNING *) SELECT * FROM cte",
        "WITH cte AS (DELETE FROM users RETURNING *) SELECT * FROM cte",
        "WITH moved AS (INSERT INTO logs (msg) VALUES ('a') RETURNING id) SELECT * FROM moved",
        "WITH cte AS (SELECT 1) UPDATE users SET name = 'x' WHERE id = 1",
        "WITH cte AS (SELECT 1) DELETE FROM users",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_ne!(r.level, RiskLevel::L0ReadOnly, "不得判为只读: {cmd}");
    }
    let explain_delete = assess_command_risk(&sql_req("EXPLAIN ANALYZE DELETE FROM users"));
    assert_eq!(explain_delete.level, RiskLevel::L2Destructive);
    let explain_update = assess_command_risk(&sql_req(
        "EXPLAIN ANALYZE UPDATE users SET name = 'a' WHERE id = 1",
    ));
    assert_eq!(explain_update.level, RiskLevel::L1WriteChange);

    // PostgreSQL 括号形式 EXPLAIN (ANALYZE true/1) 同样会真实执行内部语句
    for cmd in [
        "EXPLAIN (ANALYZE true) DELETE FROM users",
        "EXPLAIN (ANALYZE) DELETE FROM users",
        "EXPLAIN (ANALYZE 1) DELETE FROM users",
        "EXPLAIN (ANALYZE on) DELETE FROM users",
        "EXPLAIN (VERBOSE true, ANALYZE true) UPDATE users SET name = 'x' WHERE id = 1",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_ne!(
            r.level,
            RiskLevel::L0ReadOnly,
            "括号形式 EXPLAIN ANALYZE 不得判为只读: {cmd}"
        );
        if cmd.contains("DELETE") {
            assert_eq!(r.level, RiskLevel::L2Destructive, "{cmd}");
        }
    }
    let explain_analyze_false =
        assess_command_risk(&sql_req("EXPLAIN (ANALYZE false) DELETE FROM users"));
    assert_eq!(explain_analyze_false.level, RiskLevel::L0ReadOnly);

    // 合法关闭写法（off/0/no 及其唯一前缀/字符串）不得被误判为 EXPLAIN ANALYZE 执行
    for cmd in [
        "EXPLAIN (ANALYZE false) DELETE FROM users",
        "EXPLAIN (ANALYZE off) DELETE FROM users",
        "EXPLAIN (ANALYZE 'off') DELETE FROM users",
        "EXPLAIN (ANALYZE 0) DELETE FROM users",
        "EXPLAIN (ANALYZE no) DELETE FROM users",
        "EXPLAIN (ANALYZE 'false') DELETE FROM users",
        "EXPLAIN (ANALYZE f) DELETE FROM users",
        "EXPLAIN (ANALYZE fa) DELETE FROM users",
        "EXPLAIN (ANALYZE fals) DELETE FROM users",
        "EXPLAIN (ANALYZE of) DELETE FROM users",
        "EXPLAIN (ANALYZE n) DELETE FROM users",
        "EXPLAIN (ANALYZE 'f') DELETE FROM users",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_eq!(
            r.level,
            RiskLevel::L0ReadOnly,
            "关闭 ANALYZE 的合法 EXPLAIN 不得误杀: {cmd} -> {:?}",
            r.level
        );
    }
    // 按 PostgreSQL 布尔唯一前缀规则：tr/tru/y/ye 及带引号写法都是有效真值，会真实执行
    for cmd in [
        "EXPLAIN (ANALYZE on) DELETE FROM users",
        "EXPLAIN (ANALYZE 'on') DELETE FROM users",
        "EXPLAIN (ANALYZE tr) DELETE FROM users",
        "EXPLAIN (ANALYZE tru) DELETE FROM users",
        "EXPLAIN (ANALYZE y) DELETE FROM users",
        "EXPLAIN (ANALYZE ye) DELETE FROM users",
        "EXPLAIN (ANALYZE 'tr') DELETE FROM users",
        "EXPLAIN (ANALYZE 'tru') DELETE FROM users",
        "EXPLAIN (ANALYZE 'y') DELETE FROM users",
        "EXPLAIN (ANALYZE 'ye') DELETE FROM users",
        "EXPLAIN (ANALYZE 1) DELETE FROM users",
    ] {
        let r = assess_command_risk(&sql_req(cmd).with_dialect("postgres"));
        assert_eq!(
            r.level,
            RiskLevel::L2Destructive,
            "PostgreSQL 布尔真值前缀必须命中 L2: {cmd} -> {:?}",
            r.level
        );
    }

    // 不实际执行的普通 EXPLAIN 与纯只读 CTE 仍为 L0
    let explain_plain = assess_command_risk(&sql_req("EXPLAIN DELETE FROM users"));
    assert_eq!(explain_plain.level, RiskLevel::L0ReadOnly);
    let plain_with = assess_command_risk(&sql_req("WITH cte AS (SELECT 1) SELECT * FROM cte"));
    assert_eq!(plain_with.level, RiskLevel::L0ReadOnly);
}

#[test]
fn test_lexical_semantics_mismatch_bypasses_are_blocked() {
    let cases = [
        (
            "SELECT '\\'; SELECT pg_terminate_backend(1); -- '",
            RiskLevel::L2Destructive,
        ),
        ("SELECT 1--1; DROP TABLE users;", RiskLevel::L2Destructive),
        (
            "SELECT 1 /*!50000 ; DELETE FROM users */",
            RiskLevel::L2Destructive,
        ),
        (
            "SELECT 1 /*M!100100 ; DROP TABLE users */",
            RiskLevel::L2Destructive,
        ),
    ];
    for (cmd, expected) in cases {
        let r = assess_command_risk(&sql_req(cmd));
        assert_eq!(
            r.level, expected,
            "复现用例应命中 {expected:?}: {cmd:?} -> {:?}",
            r.level
        );
    }
    // 无害可执行注释（内部仅为只读查询）仍为 L0
    let harmless = assess_command_risk(&sql_req("SELECT 1 /*!50000 SELECT 1 */"));
    assert_eq!(harmless.level, RiskLevel::L0ReadOnly);
}

#[test]
fn test_keyword_identifiers_and_alias_are_not_false_positive() {
    for cmd in [
        "SELECT drop FROM users",
        "SELECT 1 AS drop",
        "SELECT \"drop\" FROM users",
        "SELECT `delete` FROM users",
        "SELECT [alter] FROM users",
        "SELECT 1 AS \"delete\"",
    ] {
        let r = assess_command_risk(&sql_req(cmd));
        assert_eq!(
            r.level,
            RiskLevel::L0ReadOnly,
            "合法标识符/别名不得被误判为破坏性 SQL: {cmd} -> {:?}",
            r.level
        );
    }
}
