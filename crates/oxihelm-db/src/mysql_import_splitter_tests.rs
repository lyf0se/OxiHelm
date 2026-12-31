//! MySQL/MariaDB 分引擎可执行注释与 OR REPLACE 临时表回归测试。

use crate::mysql_import::{classify_statement_kind, MysqlImportPlanner, StatementKind, TxAction};
use oxihelm_types::ConnectionKind;

#[derive(Debug, PartialEq, Eq)]
enum TraceEvent {
    Tx(TxAction),
    Exec(String, bool),
}

fn simulate(kind: ConnectionKind, statements: &[&str]) -> Vec<TraceEvent> {
    let mut planner = MysqlImportPlanner::new(kind);
    let mut trace = Vec::new();
    for stmt in statements {
        let step = planner.plan(stmt);
        if let Some(action) = step.tx_before {
            trace.push(TraceEvent::Tx(action));
        }
        trace.push(TraceEvent::Exec(stmt.to_string(), step.in_transaction));
    }
    if let Some(action) = planner.finish_action() {
        trace.push(TraceEvent::Tx(action));
    }
    trace
}

#[test]
fn test_splitter_preserves_mariadb_executable_comments_through_classification_chain() {
    let script = "-- header\n/*M!100300 CREATE TABLE maria_t (id INT) */;\nINSERT INTO maria_t VALUES (1);\nSET @sql='SET autocommit=1';\n/*!50003 ALTER TABLE maria_t ADD COLUMN b INT */;\nINSERT INTO maria_t VALUES (2);\n";
    let mut splitter = crate::sql_io::SqlStreamSplitter::for_kind(ConnectionKind::Mariadb);
    let mut statements = Vec::new();
    for (idx, line) in script.lines().enumerate() {
        for (_, stmt) in splitter.push_line_numbered(&format!("{line}\n"), idx + 1) {
            statements.push(stmt);
        }
    }
    if let Some((_, tail)) = splitter.finish_numbered() {
        statements.push(tail);
    }
    assert_eq!(statements.len(), 5, "statements: {statements:?}");
    assert!(
        statements[0].contains("/*M!100300 CREATE TABLE maria_t"),
        "MariaDB 可执行注释语句必须由 splitter 原样保留: {}",
        statements[0]
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &statements[0]),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &statements[1]),
        StatementKind::Transactional
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &statements[2]),
        StatementKind::SessionNeutral
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &statements[3]),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &statements[4]),
        StatementKind::Transactional
    );

    let mut planner = MysqlImportPlanner::new(ConnectionKind::Mariadb);
    let mut trace = Vec::new();
    for stmt in &statements {
        let step = planner.plan(stmt);
        if let Some(action) = step.tx_before {
            trace.push(TraceEvent::Tx(action));
        }
        trace.push(TraceEvent::Exec(stmt.clone(), step.in_transaction));
    }
    if let Some(action) = planner.finish_action() {
        trace.push(TraceEvent::Tx(action));
    }
    assert_eq!(
        trace,
        vec![
            TraceEvent::Exec(statements[0].clone(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec(statements[1].clone(), true),
            // SET @sql='SET autocommit=1' 内容含关键字但不隐式提交
            TraceEvent::Exec(statements[2].clone(), false),
            // MariaDB 可执行注释内 ALTER 触发隐式提交
            TraceEvent::Tx(TxAction::Commit),
            TraceEvent::Exec(statements[3].clone(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec(statements[4].clone(), true),
            TraceEvent::Tx(TxAction::Commit),
        ]
    );
}

#[test]
fn test_splitter_keeps_executable_comment_internal_semicolon_whole() {
    let mut splitter = crate::sql_io::SqlStreamSplitter::for_kind(ConnectionKind::Mariadb);
    let lines = [
        "/*M!100300 CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET @a=1; END */;\n",
        "SELECT 1;\n",
    ];
    let mut out = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        for (_, stmt) in splitter.push_line_numbered(line, idx + 1) {
            out.push(stmt);
        }
    }
    if let Some((_, tail)) = splitter.finish_numbered() {
        out.push(tail);
    }
    assert_eq!(out.len(), 2, "可执行注释内部的分号不得拆句: {out:?}");
    assert!(out[0].contains("SET @a=1; END"));
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &out[0]),
        StatementKind::ImplicitCommit
    );
}

#[test]
fn test_create_or_replace_temporary_table_is_session_neutral() {
    for stmt in [
        "CREATE OR REPLACE TEMPORARY TABLE tmp (id INT)",
        "CREATE OR REPLACE TEMP TABLE tmp (id INT)",
        "create or replace temporary table `tmp` (id int)",
    ] {
        assert_eq!(
            classify_statement_kind(ConnectionKind::Mariadb, stmt),
            StatementKind::SessionNeutral,
            "{stmt}"
        );
        assert_eq!(
            classify_statement_kind(ConnectionKind::Mysql, stmt),
            StatementKind::SessionNeutral,
            "{stmt}"
        );
    }
    // 非临时表的 OR REPLACE 仍属于隐式提交 DDL
    for stmt in [
        "CREATE OR REPLACE TABLE t (id INT)",
        "CREATE OR REPLACE VIEW v AS SELECT 1",
    ] {
        assert_eq!(
            classify_statement_kind(ConnectionKind::Mariadb, stmt),
            StatementKind::ImplicitCommit,
            "{stmt}"
        );
    }
    // MariaDB 转储常见组合：临时表 DDL 不打断既有事务，末尾统一提交
    let trace = simulate(
        ConnectionKind::Mariadb,
        &[
            "INSERT INTO t VALUES (1)",
            "CREATE OR REPLACE TEMPORARY TABLE tmp (id INT)",
            "INSERT INTO t VALUES (2)",
        ],
    );
    assert_eq!(
        trace,
        vec![
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Exec(
                "CREATE OR REPLACE TEMPORARY TABLE tmp (id INT)".into(),
                false
            ),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
        ],
        "CREATE OR REPLACE TEMPORARY TABLE 不得触发中途 COMMIT"
    );
}

#[test]
fn test_mysql_and_mariadb_executable_comment_semantics_are_engine_specific() {
    let maria_stmt = "/*M!100300 CREATE TABLE maria_t (id INT) */";
    // 分类器：MariaDB 穿透执行 DDL；MySQL 视为普通注释忽略（不得判隐式提交）
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, maria_stmt),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mysql, maria_stmt),
        StatementKind::Transactional,
        "MySQL 不应把 /*M! ... */ 当可执行 DDL"
    );
    // /*! ... */ 在 MySQL 与 MariaDB 均为可执行注释
    let mysql_exec = "/*!50003 CREATE TABLE t (id INT) */";
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mysql, mysql_exec),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, mysql_exec),
        StatementKind::ImplicitCommit
    );

    // 真实 splitter：MySQL 将 /*M! ... */ 当普通注释跳过（不产出该语句）
    let mut mysql_splitter = crate::sql_io::SqlStreamSplitter::for_kind(ConnectionKind::Mysql);
    let lines = [
        "/*M!100300 CREATE TABLE mysql_t (id INT) */;\n",
        "INSERT INTO t VALUES (1);\n",
    ];
    let mut out = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        for (_, stmt) in mysql_splitter.push_line_numbered(line, idx + 1) {
            out.push(stmt);
        }
    }
    if let Some((_, tail)) = mysql_splitter.finish_numbered() {
        out.push(tail);
    }
    assert_eq!(
        out,
        vec!["INSERT INTO t VALUES (1)".to_string()],
        "MySQL splitter 必须忽略 /*M! 注释语句: {out:?}"
    );

    // MariaDB splitter 保留 /*M! ... */ 并进入 ImplicitCommit 执行链路
    let mut mariadb_splitter = crate::sql_io::SqlStreamSplitter::for_kind(ConnectionKind::Mariadb);
    let mut maria_out = Vec::new();
    for (idx, line) in exec_lines().iter().enumerate() {
        for (_, stmt) in mariadb_splitter.push_line_numbered(line, idx + 1) {
            maria_out.push(stmt);
        }
    }
    if let Some((_, tail)) = mariadb_splitter.finish_numbered() {
        maria_out.push(tail);
    }
    assert_eq!(maria_out.len(), 2);
    assert!(maria_out[0].contains("/*M!100300 CREATE TABLE maria_t"));
    assert_eq!(
        classify_statement_kind(ConnectionKind::Mariadb, &maria_out[0]),
        StatementKind::ImplicitCommit
    );

    // MySQL 状态下 /*M! 语句不触发事务提交边界；MariaDB 状态下触发 Commit
    let mysql_trace = simulate(
        ConnectionKind::Mysql,
        &[
            "INSERT INTO t VALUES (1)",
            maria_stmt,
            "INSERT INTO t VALUES (2)",
        ],
    );
    assert_eq!(
        mysql_trace,
        vec![
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Exec(maria_stmt.into(), true),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
        ]
    );
    let maria_trace = simulate(
        ConnectionKind::Mariadb,
        &[
            "INSERT INTO t VALUES (1)",
            maria_stmt,
            "INSERT INTO t VALUES (2)",
        ],
    );
    assert_eq!(
        maria_trace,
        vec![
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
            TraceEvent::Exec(maria_stmt.into(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
        ]
    );
}

fn exec_lines() -> Vec<String> {
    vec![
        "/*M!100300 CREATE TABLE maria_t (id INT) */;\n".to_string(),
        "INSERT INTO maria_t VALUES (1);\n".to_string(),
    ]
}
