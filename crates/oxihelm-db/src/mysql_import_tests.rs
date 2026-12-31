//! MySQL 顺序导入事务状态机执行语义回归测试（顺序、会话上下文、隐式提交、保存点）。

use crate::mysql_import::{classify_statement_kind, MysqlImportPlanner, StatementKind, TxAction};

#[derive(Debug, PartialEq, Eq)]
enum TraceEvent {
    Tx(TxAction),
    Exec(String, bool),
}

fn simulate(statements: &[&str]) -> Vec<TraceEvent> {
    let mut planner = MysqlImportPlanner::default();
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
fn test_statement_kind_classification_accurate_implicit_commit_semantics() {
    // 真正会隐式提交的 DDL / 锁 / 权限 / txn 控制
    for stmt in [
        "DROP TABLE IF EXISTS `users`",
        "CREATE TABLE `users` (`id` INT PRIMARY KEY)",
        "-- comment\nALTER TABLE `users` ADD COLUMN `x` INT",
        "/* block */ TRUNCATE TABLE `orders`",
        "LOCK TABLES `users` WRITE",
        "UNLOCK TABLES",
        "GRANT ALL ON *.* TO 'a'@'%'",
        "CREATE TEMPORARY TABLE `t` (id INT)",
    ] {
        let expected = if stmt.starts_with("CREATE TEMPORARY") {
            StatementKind::SessionNeutral
        } else {
            StatementKind::ImplicitCommit
        };
        assert_eq!(classify_statement_kind(stmt), expected, "{stmt}");
    }
    // 可执行注释内的 DDL 必须按真实执行语义识别为隐式提交
    assert_eq!(
        classify_statement_kind("/*!50003 CREATE TABLE `t` (id INT) */"),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind("/*M!100300 ALTER TABLE `t` ADD COLUMN b INT */"),
        StatementKind::ImplicitCommit
    );
    // 对象/列名包含 temporary 不得被误判为临时表（按语法位置判定）
    for stmt in [
        "CREATE TABLE `temporary` (id INT)",
        "CREATE TABLE t (`temporary` INT)",
        "CREATE TABLE t (temporary INT)",
        "DROP TABLE `temporary`",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::ImplicitCommit,
            "{stmt}"
        );
    }
    assert_eq!(
        classify_statement_kind("DROP TEMPORARY TABLE tmp"),
        StatementKind::SessionNeutral
    );
    // 字符串/用户变量内容里的 password / SET 字样不得触发隐式提交误判
    for stmt in [
        "SET @x='password'",
        "SET @sql='SET autocommit=1'",
        "SET @password='x'",
        "SET @autocommit = 1",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::SessionNeutral,
            "{stmt}"
        );
    }
    for stmt in [
        "SET @@autocommit = 1",
        "SET SESSION autocommit=ON",
        "SET autocommit='1'",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::ImplicitCommit,
            "{stmt}"
        );
    }
    // 非隐式提交的 SET 变体
    assert_eq!(
        classify_statement_kind("SET autocommit = 1"),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind("SET PASSWORD FOR 'u'@'%' = 'x'"),
        StatementKind::ImplicitCommit
    );
    // SET @var / SET FOREIGN_KEY_CHECKS / SET NAMES / USE 不提交事务
    for stmt in [
        "SET @x=1",
        "SET FOREIGN_KEY_CHECKS=0",
        "SET FOREIGN_KEY_CHECKS=1",
        "SET NAMES utf8mb4",
        "SET autocommit = 0",
        "/*!40101 SET NAMES utf8 */",
        "/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */",
        "USE `shop`",
        "CREATE TEMPORARY TABLE tmp (id INT)",
        "DROP TEMPORARY TABLE tmp",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::SessionNeutral,
            "{stmt}"
        );
    }
    // 保存点控制不结束事务
    for stmt in [
        "SAVEPOINT sp1",
        "RELEASE SAVEPOINT sp1",
        "ROLLBACK TO SAVEPOINT sp1",
        "ROLLBACK WORK TO sp1",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::SavepointControl,
            "{stmt}"
        );
    }
    assert_eq!(
        classify_statement_kind("START TRANSACTION"),
        StatementKind::TxBegin
    );
    assert_eq!(classify_statement_kind("BEGIN"), StatementKind::TxBegin);
    assert_eq!(classify_statement_kind("COMMIT"), StatementKind::TxEnd);
    assert_eq!(classify_statement_kind("ROLLBACK"), StatementKind::TxEnd);
    for stmt in [
        "INSERT INTO `users` VALUES (1, 'a')",
        "UPDATE `users` SET `x` = 1 WHERE `id` = 1",
        "DELETE FROM `users` WHERE `id` = 2",
        "REPLACE INTO `users` VALUES (2, 'b')",
        "SELECT 1",
    ] {
        assert_eq!(
            classify_statement_kind(stmt),
            StatementKind::Transactional,
            "{stmt}"
        );
    }
}

#[test]
fn test_planner_begin_insert_set_var_insert_rollback_does_not_precommit() {
    // 复现：BEGIN; INSERT; SET @x=1; INSERT; ROLLBACK 不得在 SET 前提前提交首条 INSERT
    let statements = [
        "BEGIN",
        "INSERT INTO t VALUES (1)",
        "SET @x=1",
        "INSERT INTO t VALUES (2)",
        "ROLLBACK",
    ];
    let trace = simulate(&statements);
    assert_eq!(
        trace,
        vec![
            TraceEvent::Exec("BEGIN".into(), false),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Exec("SET @x=1".into(), false),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            TraceEvent::Exec("ROLLBACK".into(), false),
        ],
        "SET @x=1 不得触发提交；两条 INSERT 必须同处脚本显式事务内被 ROLLBACK 一起回滚"
    );
    assert!(!trace.iter().any(|e| matches!(e, TraceEvent::Tx(_))));
}

#[test]
fn test_planner_savepoint_controls_stay_inside_transaction() {
    let statements = [
        "BEGIN",
        "INSERT INTO t VALUES (1)",
        "SAVEPOINT sp1",
        "INSERT INTO t VALUES (2)",
        "ROLLBACK TO SAVEPOINT sp1",
        "RELEASE SAVEPOINT sp1",
        "INSERT INTO t VALUES (3)",
        "COMMIT",
    ];
    let trace = simulate(&statements);
    let executed: Vec<(&str, bool)> = trace
        .iter()
        .filter_map(|e| match e {
            TraceEvent::Exec(s, in_tx) => Some((s.as_str(), *in_tx)),
            _ => None,
        })
        .collect();
    assert_eq!(
        executed,
        vec![
            ("BEGIN", false),
            ("INSERT INTO t VALUES (1)", true),
            ("SAVEPOINT sp1", false),
            ("INSERT INTO t VALUES (2)", true),
            ("ROLLBACK TO SAVEPOINT sp1", false),
            ("RELEASE SAVEPOINT sp1", false),
            ("INSERT INTO t VALUES (3)", true),
            ("COMMIT", false),
        ]
    );
    // ROLLBACK TO SAVEPOINT 后事务仍活跃：后续 INSERT 不再额外 Begin，也没有中途 Commit
    assert!(!trace.iter().any(|e| matches!(e, TraceEvent::Tx(_))));
}

#[test]
fn test_planner_executable_comment_ddl_triggers_commit_before_it() {
    let statements = [
        "INSERT INTO t VALUES (1)",
        "/*!50003 CREATE TABLE `t` (id INT) */",
        "INSERT INTO t VALUES (2)",
    ];
    let trace = simulate(&statements);
    assert_eq!(
        trace,
        vec![
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
            TraceEvent::Exec("/*!50003 CREATE TABLE `t` (id INT) */".into(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
        ]
    );
}

#[test]
fn test_planner_preserves_order_and_session_context_set_lock_use() {
    let statements = [
        "SET FOREIGN_KEY_CHECKS=0",
        "INSERT INTO t VALUES (1)",
        "INSERT INTO t VALUES (2)",
        "SET FOREIGN_KEY_CHECKS=1",
        "LOCK TABLES t WRITE",
        "INSERT INTO t VALUES (3)",
        "UNLOCK TABLES",
        "USE shop2",
        "CREATE TABLE x (id INT)",
        "INSERT INTO x VALUES (9)",
    ];
    let trace = simulate(&statements);
    // 语句执行顺序必须与脚本原始顺序 100% 一致（不重排 DDL/DML）
    let executed: Vec<&str> = trace
        .iter()
        .filter_map(|e| match e {
            TraceEvent::Exec(stmt, _) => Some(stmt.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(executed, statements);
    assert_eq!(
        trace,
        vec![
            TraceEvent::Exec("SET FOREIGN_KEY_CHECKS=0".into(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Exec("INSERT INTO t VALUES (2)".into(), true),
            // SET FOREIGN_KEY_CHECKS=1 不隐式提交，仍保留在同一事务中
            TraceEvent::Exec("SET FOREIGN_KEY_CHECKS=1".into(), false),
            // LOCK TABLES 隐式提交
            TraceEvent::Tx(TxAction::Commit),
            TraceEvent::Exec("LOCK TABLES t WRITE".into(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO t VALUES (3)".into(), true),
            // UNLOCK TABLES 隐式提交
            TraceEvent::Tx(TxAction::Commit),
            TraceEvent::Exec("UNLOCK TABLES".into(), false),
            TraceEvent::Exec("USE shop2".into(), false),
            TraceEvent::Exec("CREATE TABLE x (id INT)".into(), false),
            TraceEvent::Tx(TxAction::Begin),
            TraceEvent::Exec("INSERT INTO x VALUES (9)".into(), true),
            TraceEvent::Tx(TxAction::Commit),
        ]
    );
}

#[test]
fn test_planner_typical_dump_commits_before_each_ddl_and_at_end() {
    let statements = [
        "DROP TABLE IF EXISTS `a`",
        "CREATE TABLE `a` (`id` INT)",
        "INSERT INTO `a` VALUES (1)",
        "DROP TABLE IF EXISTS `b`",
        "CREATE TABLE `b` (`id` INT)",
        "INSERT INTO `b` VALUES (2)",
    ];
    let trace = simulate(&statements);
    let executed: Vec<&str> = trace
        .iter()
        .filter_map(|e| match e {
            TraceEvent::Exec(s, _) => Some(s.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(executed, statements);
    let tx_events: Vec<TxAction> = trace
        .iter()
        .filter_map(|e| match e {
            TraceEvent::Tx(a) => Some(*a),
            _ => None,
        })
        .collect();
    assert_eq!(
        tx_events,
        vec![
            TxAction::Begin,
            TxAction::Commit,
            TxAction::Begin,
            TxAction::Commit
        ]
    );
}

#[test]
fn test_planner_respects_explicit_transaction_control_and_ddl_only_files() {
    let ddl_only = simulate(&["USE shop", "CREATE TABLE t (id INT)", "SET NAMES utf8mb4"]);
    assert!(ddl_only
        .iter()
        .all(|e| matches!(e, TraceEvent::Exec(_, false))));

    let explicit = simulate(&["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]);
    assert_eq!(
        explicit,
        vec![
            TraceEvent::Exec("BEGIN".into(), false),
            TraceEvent::Exec("INSERT INTO t VALUES (1)".into(), true),
            TraceEvent::Exec("COMMIT".into(), false),
        ]
    );
}

#[test]
fn test_splitter_preserves_mariadb_executable_comments_through_classification_chain() {
    let script = "-- header\n/*M!100300 CREATE TABLE maria_t (id INT) */;\nINSERT INTO maria_t VALUES (1);\nSET @sql='SET autocommit=1';\n/*!50003 ALTER TABLE maria_t ADD COLUMN b INT */;\nINSERT INTO maria_t VALUES (2);\n";
    let mut splitter = crate::sql_io::SqlStreamSplitter::new(true);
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
        classify_statement_kind(&statements[0]),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(&statements[1]),
        StatementKind::Transactional
    );
    assert_eq!(
        classify_statement_kind(&statements[2]),
        StatementKind::SessionNeutral
    );
    assert_eq!(
        classify_statement_kind(&statements[3]),
        StatementKind::ImplicitCommit
    );
    assert_eq!(
        classify_statement_kind(&statements[4]),
        StatementKind::Transactional
    );

    let mut planner = MysqlImportPlanner::default();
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
    let mut splitter = crate::sql_io::SqlStreamSplitter::new(true);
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
        classify_statement_kind(&out[0]),
        StatementKind::ImplicitCommit
    );
}
