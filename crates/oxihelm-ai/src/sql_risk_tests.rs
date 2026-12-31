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
