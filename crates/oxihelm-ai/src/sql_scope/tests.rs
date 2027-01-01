use super::*;

fn scope(sql: &str) -> StatementScope {
    classify_statement_scope(sql, Some("mysql"))
}

#[test]
fn read_statements_classify_as_read() {
    for sql in [
        "SELECT * FROM orders WHERE id = 1",
        "WITH cte AS (SELECT 1 AS x) SELECT * FROM cte",
        "SHOW TABLES",
        "DESCRIBE orders",
        "EXPLAIN SELECT * FROM orders",
        "(SELECT 1) UNION (SELECT 2)",
        "SELECT 1; SELECT 2;",
    ] {
        assert_eq!(scope(sql), StatementScope::Read, "sql={sql}");
    }
}

#[test]
fn write_statements_classify_as_write() {
    for sql in [
        "INSERT INTO t (a) VALUES (1)",
        "UPDATE t SET a = 1 WHERE id = 2",
        "DELETE FROM t WHERE id = 1",
        "REPLACE INTO t (a) VALUES (1)",
        "WITH cte AS (SELECT 1) INSERT INTO t SELECT * FROM cte",
        "SELECT * INTO backup_t FROM t",
        "SELECT 1; UPDATE t SET a = 1;",
    ] {
        assert_eq!(scope(sql), StatementScope::Write, "sql={sql}");
    }
}

#[test]
fn ddl_and_admin_statements_classify_as_ddl() {
    for sql in [
        "CREATE TABLE t (id INT PRIMARY KEY)",
        "ALTER TABLE t ADD COLUMN c VARCHAR(10)",
        "DROP TABLE IF EXISTS t",
        "TRUNCATE TABLE t",
        "CREATE INDEX idx_t ON t (a)",
        "GRANT SELECT ON t TO u",
        "SET time_zone = '+00:00'",
        "SET NAMES utf8mb4",
        "CALL refresh_stats()",
        "BEGIN",
        "COMMIT",
    ] {
        assert_eq!(scope(sql), StatementScope::Ddl, "sql={sql}");
    }
}

#[test]
fn multi_statement_scope_takes_highest_precedence() {
    assert_eq!(
        scope("SELECT 1; INSERT INTO t VALUES (1)"),
        StatementScope::Write
    );
    assert_eq!(
        scope("INSERT INTO t VALUES (1); CREATE TABLE x (id INT)"),
        StatementScope::Ddl
    );
    assert_eq!(
        scope("UPDATE t SET a = 1; SELECT * FROM t"),
        StatementScope::Write
    );
}

#[test]
fn explain_analyze_inherits_inner_statement_scope() {
    assert_eq!(
        scope("EXPLAIN ANALYZE SELECT * FROM t"),
        StatementScope::Read
    );
    assert_eq!(
        scope("EXPLAIN ANALYZE INSERT INTO t VALUES (1)"),
        StatementScope::Write
    );
    assert_eq!(
        scope("EXPLAIN ANALYZE CREATE TABLE x AS SELECT 1"),
        StatementScope::Ddl
    );
    let pg = classify_statement_scope(
        "EXPLAIN (ANALYZE, COSTS TRUE) DELETE FROM t WHERE id = 1",
        Some("postgres"),
    );
    assert_eq!(pg, StatementScope::Write);
}

#[test]
fn dialect_hint_changes_parsing_for_engine_specific_syntax() {
    // ClickHouse 的 FINAL / SETTINGS 语法在 MySQL 方言下可能解析失败，回退首关键字仍判为读
    assert_eq!(
        classify_statement_scope(
            "SELECT * FROM events FINAL SETTINGS max_threads = 2",
            Some("clickhouse")
        ),
        StatementScope::Read
    );
    // 无分号的语句与带注释语句
    assert_eq!(scope("-- 注释 SELECT\nSELECT 1"), StatementScope::Read);
    assert_eq!(scope("/* INSERT */ SELECT 1"), StatementScope::Read);
}

#[test]
fn lexical_fallback_is_conservative_for_unknown_statements() {
    assert_eq!(scope("VACUUM FULL"), StatementScope::Ddl);
    assert_eq!(scope("PRAGMA table_info('t')"), StatementScope::Ddl);
    assert_eq!(scope(""), StatementScope::Read);
    assert_eq!(
        classify_statement_scope("SELECT * FROM t; CREATE TABLE x (id INT)", None),
        StatementScope::Ddl
    );
    // 回退路径：未闭合引号导致解析失败，但首关键字明确为 SELECT → 读
    assert_eq!(scope("SELECT 'unterminated"), StatementScope::Read);
    assert_eq!(
        scope("INSERT INTO t VALUES ('unterminated"),
        StatementScope::Write
    );
}
#[test]
fn data_modifying_ctes_classify_as_write() {
    let pg = |sql: &str| classify_statement_scope(sql, Some("postgres"));
    assert_eq!(
        pg("WITH ins AS (INSERT INTO t (a) VALUES (1) RETURNING a) SELECT * FROM ins"),
        StatementScope::Write
    );
    assert_eq!(
        pg("WITH upd AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM upd"),
        StatementScope::Write
    );
    assert_eq!(
        pg("WITH del AS (DELETE FROM t RETURNING *) SELECT * FROM del"),
        StatementScope::Write
    );
    assert_eq!(
        pg("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x"),
        StatementScope::Write
    );
    assert_eq!(
        pg("WITH x AS (SELECT 1) SELECT * FROM x"),
        StatementScope::Read
    );
    // 多 CTE 中第二个为写操作
    assert_eq!(
        pg("WITH a AS (SELECT 1), b AS (DELETE FROM t RETURNING *) SELECT * FROM b"),
        StatementScope::Write
    );
    // MySQL 方言解析可能失败，词法回退同样判写
    assert_eq!(
        scope("WITH x AS (SELECT 1) DELETE FROM t WHERE id = 1"),
        StatementScope::Write
    );
    assert_eq!(
        scope("WITH a AS (SELECT 1), b AS (UPDATE t SET c = 2) SELECT * FROM b"),
        StatementScope::Write
    );
}

#[test]
fn mysql_executable_comments_are_reclassified() {
    let mysql = |sql: &str| classify_statement_scope(sql, Some("mysql"));
    assert_eq!(
        mysql("/*! INSERT INTO t VALUES (1) */"),
        StatementScope::Write
    );
    assert_eq!(mysql("/*!40000 DROP TABLE t */"), StatementScope::Ddl);
    assert_eq!(
        mysql("/*!40000 ALTER TABLE t DISABLE KEYS */"),
        StatementScope::Ddl
    );
    assert_eq!(
        classify_statement_scope("/*M! INSERT INTO t VALUES (1) */", Some("mariadb")),
        StatementScope::Write
    );
    assert_eq!(
        mysql("SELECT 1 /*!50000 , (SELECT 1) */"),
        StatementScope::Read
    );
    assert_eq!(
        mysql("SELECT 1; /*! DELETE FROM t WHERE id = 1 */"),
        StatementScope::Write
    );
    // 可执行注释出现在字符串字面量中不是注释
    assert_eq!(
        mysql("SELECT '/*! DROP TABLE t */' AS txt"),
        StatementScope::Read
    );
    // 可执行注释内的普通 SET 会话语句 → Ddl（不限时），不误判为 Read
    assert_eq!(
        mysql("/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE */"),
        StatementScope::Ddl
    );
}
