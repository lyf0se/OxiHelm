//! SQL Server 结果集与受影响行数归集回归测试（位于 tests/ 目录，避免撑大源码模块行数）。

use crate::sqlserver_result::*;
use serde_json::json;
use serde_json::Value as JsonValue;

enum Event {
    Meta(&'static [&'static str]),
    Row(Vec<JsonValue>),
    Done(u64),
}

fn run_tracker(sql: &str, events: &[Event]) -> (Vec<String>, Vec<Vec<JsonValue>>, u64) {
    let mut tracker = MssqlResultTracker::new(sql);
    for ev in events {
        match ev {
            Event::Meta(cols) => tracker.on_metadata(cols.iter().map(|s| s.to_string()).collect()),
            Event::Row(vals) => tracker.on_row(vals.clone()),
            Event::Done(n) => tracker.on_rows_affected(*n),
        }
    }
    let (cols, rows, _truncated, affected) = tracker.finish();
    (cols, rows, affected)
}

#[test]
fn collector_resets_boundary_on_each_result_set_without_mixing_columns() {
    let mut c = MssqlResultCollector::default();
    c.start_result_set(vec!["id".into(), "name".into()]);
    c.push_row(vec![json!(1), json!("alice")]);
    c.start_result_set(normalize_mssql_columns(&["total".into(), "".into()]));
    assert_eq!(c.finish().0, vec!["total".to_string(), "col_2".to_string()]);

    let mut c = MssqlResultCollector::default();
    c.start_result_set(vec!["id".into()]);
    c.push_row(vec![json!(1)]);
    c.start_result_set(vec!["code".into(), "label".into()]);
    c.push_row(vec![json!("A"), json!("甲")]);
    let (cols, rows, truncated) = c.finish();
    assert_eq!(cols, vec!["code".to_string(), "label".to_string()]);
    assert_eq!(rows, vec![vec![json!("A"), json!("甲")]]);
    assert!(!truncated);
}

#[test]
fn collector_marks_truncated_after_preview_limit() {
    let mut c = MssqlResultCollector::default();
    c.start_result_set(vec!["n".into()]);
    for i in 0..(MAX_PREVIEW_ROWS + 5) {
        c.push_row(vec![json!(i)]);
    }
    let (_, rows, truncated) = c.finish();
    assert_eq!(rows.len(), MAX_PREVIEW_ROWS);
    assert!(truncated);
}

#[test]
fn statement_kinds_covers_ctes_table_hints_output_into_bracket_procs_and_control_flow() {
    use StmtKind::*;
    let cases: &[(&str, &[StmtKind])] = &[
        ("SELECT 1", &[RowQuery]),
        (
            "WITH c AS (SELECT 1 AS a) SELECT * FROM c",
            &[RowQuery],
        ),
        ("WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM c", &[Write]),
        (
            "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM c\nSELECT * FROM t",
            &[Write, RowQuery],
        ),
        ("INSERT INTO t VALUES (1)", &[Write]),
        ("INSERT INTO t (output) VALUES (1)", &[Write]),
        (
            "INSERT INTO t VALUES (1)\nSELECT * FROM t",
            &[Write, RowQuery],
        ),
        (
            "INSERT INTO t VALUES (1); SELECT SCOPE_IDENTITY()",
            &[Write, RowQuery],
        ),
        (
            "UPDATE t SET a = 1\nSELECT * FROM t",
            &[Write, RowQuery],
        ),
        (
            "UPDATE t SET output = 1 WHERE output IN (1, 2) AND output LIKE 'a%'",
            &[Write],
        ),
        ("DELETE FROM t WHERE output IN (1) OR output LIKE 'x'", &[Write]),
        (
            "INSERT INTO t OUTPUT inserted.id VALUES (1)",
            &[OutputDml],
        ),
        (
            "UPDATE t SET a = 1 OUTPUT inserted.* WHERE id = 1",
            &[OutputDml],
        ),
        ("DELETE FROM t OUTPUT deleted.id WHERE id = 1", &[OutputDml]),
        (
            "WITH c AS (SELECT 1 AS a) INSERT INTO t OUTPUT inserted.id SELECT a FROM c",
            &[OutputDml],
        ),
        (
            "UPDATE t WITH (ROWLOCK) SET a = 1 OUTPUT inserted.id WHERE id = 1",
            &[OutputDml],
        ),
        (
            "UPDATE t SET a = 1 OUTPUT inserted.id INTO @log; SELECT * FROM t",
            &[Write, RowQuery],
        ),
        (
            "[dbo].[usp_report]; INSERT INTO t OUTPUT inserted.id VALUES (1)",
            &[RowQuery, OutputDml],
        ),
        (
            "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH; INSERT INTO t OUTPUT inserted.id VALUES (1)",
            &[RowQuery, OutputDml],
        ),
        (
            "BEGIN TRY INSERT INTO t VALUES (1); SELECT * FROM t END TRY BEGIN CATCH SELECT 2 END CATCH",
            &[Write, RowQuery],
        ),
        (
            "DECLARE @x INT; SELECT @x = 1; SELECT @x",
            &[NoCount, RowQuery, RowQuery],
        ),
        ("SET NOCOUNT ON; INSERT INTO t VALUES (1)", &[NoCount, Write]),
        ("SELECT 1 UNION SELECT 2", &[RowQuery]),
        ("EXEC sp_who", &[RowQuery]),
        ("sp_who", &[RowQuery]),
        ("dbo.usp_report", &[RowQuery]),
        (
            "SELECT 1; INSERT INTO t VALUES (1); SELECT 2",
            &[RowQuery, Write, RowQuery],
        ),
    ];
    for (sql, expected) in cases {
        assert_eq!(statement_kinds(sql), *expected, "SQL: {sql}");
    }
}

#[test]
fn tracker_collects_rows_and_affected_rows_from_single_token_stream() {
    // INSERT ...; SELECT SCOPE_IDENTITY()：同一 token 流同时拿到受影响行数与查询结果
    let (cols, rows, affected) = run_tracker(
        "INSERT INTO t VALUES (1); SELECT SCOPE_IDENTITY()",
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(42)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(cols, vec!["id".to_string()]);
    assert_eq!(rows, vec![vec![json!(42)]]);

    // 无分号写读：INSERT 的 Done 无元数据直接累计；随后的 SELECT Done 行数忽略
    let (_, rows, affected) = run_tracker(
        "INSERT INTO t VALUES (1)\nSELECT * FROM t",
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows.len(), 1);

    // CTE 写入后无分号 SELECT
    let (_, rows, affected) = run_tracker(
        "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM c\nSELECT * FROM t",
        &[
            Event::Done(1),
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows.len(), 1);

    // TRY/CATCH 写读：写语句 Done 累计、读语句 Done 忽略
    let (_, rows, affected) = run_tracker(
        "BEGIN TRY INSERT INTO t VALUES (1); SELECT * FROM t END TRY BEGIN CATCH SELECT 2 END CATCH",
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows.len(), 1);

    // INSERT ... OUTPUT：同一 token 流既保留 OUTPUT 行，又累计受影响行数
    let (cols, rows, affected) = run_tracker(
        "INSERT INTO t OUTPUT inserted.id VALUES (1)",
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(cols, vec!["id".to_string()]);
    assert_eq!(rows, vec![vec![json!(7)]]);
    assert_eq!(affected, 1);
}

#[test]
fn tracker_fixes_review_probe_cases_with_row_counts_and_branch_flow() {
    // UPDATE ... WITH (ROWLOCK) ... OUTPUT：表提示不得被当作 CTE，必须识别为 OutputDml
    let (_, rows, affected) = run_tracker(
        "UPDATE t WITH (ROWLOCK) SET a = 1 OUTPUT inserted.id WHERE id = 1",
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(1)]]);

    // OUTPUT ... INTO @log 不返回客户端结果集：UPDATE 的 Done(3) 计入，SELECT 的 Done(4) 不计入
    let (_, rows, affected) = run_tracker(
        "UPDATE t SET a = 1 OUTPUT inserted.id INTO @log; SELECT * FROM t",
        &[
            Event::Done(3),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Row(vec![json!(2)]),
            Event::Row(vec![json!(3)]),
            Event::Row(vec![json!(4)]),
            Event::Done(4),
        ],
    );
    assert_eq!(affected, 3);
    assert_eq!(rows.len(), 4);

    // [dbo].[usp_report]; INSERT ... OUTPUT ...：先消费查询的 Done 行数，再累计 OUTPUT 写入 1 行
    let (_, rows, affected) = run_tracker(
        "[dbo].[usp_report]; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        &[
            Event::Meta(&["spid"]),
            Event::Row(vec![json!(52)]),
            Event::Row(vec![json!(53)]),
            Event::Done(2),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // TRY/CATCH 分支（TRY 成功执行 SELECT）之后的 INSERT ... OUTPUT：CATCH 内 SELECT 不进入队列，不得错位
    let (_, rows, affected) = run_tracker(
        "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        &[
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // DECLARE + SELECT @x=1 赋值（无结果集）+ SELECT @x：任何 Done 行数都不得计为受影响行数
    let (_, rows, affected) = run_tracker(
        "DECLARE @x INT; SELECT @x = 1; SELECT @x",
        &[
            Event::Done(0),
            Event::Done(1),
            Event::Meta(&["x"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(1)]]);
}

#[test]
fn tracker_handles_pure_select_writes_and_bare_proc_calls() {
    // 纯 SELECT：Done 行数等于返回行数，不得计入受影响行数
    let (_, rows, affected) = run_tracker(
        "SELECT 1",
        &[
            Event::Meta(&["x"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows.len(), 1);

    // 列名为 output 的纯写：无元数据 → Done 行数全部累计
    let (_, _, affected) = run_tracker(
        "INSERT INTO t (output) VALUES (1); UPDATE t SET output = 2 WHERE output IN (1)",
        &[Event::Done(1), Event::Done(1)],
    );
    assert_eq!(affected, 2);

    // 裸存储过程调用返回结果集：行保留、受影响行数保持 0
    for sql in ["sp_who", "dbo.usp_report", "[dbo].[usp_report]"] {
        let (_, rows, affected) = run_tracker(
            sql,
            &[
                Event::Meta(&["spid"]),
                Event::Row(vec![json!(52)]),
                Event::Row(vec![json!(53)]),
                Event::Done(2),
            ],
        );
        assert_eq!(affected, 0, "SQL: {sql}");
        assert_eq!(rows.len(), 2, "SQL: {sql}");
    }

    // 多结果集 SELECT：两个 Done 行数均忽略
    let (cols, rows, affected) = run_tracker(
        "SELECT 1; SELECT 2",
        &[
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Meta(&["b"]),
            Event::Row(vec![json!(2)]),
            Event::Done(1),
        ],
    );
    assert_eq!(cols, vec!["b".to_string()]);
    assert_eq!(rows, vec![vec![json!(2)]]);
    assert_eq!(affected, 0);
}

#[test]
fn export_metadata_boundary_rejects_second_result_set_after_columns_emitted() {
    assert_eq!(
        mssql_export_on_metadata(false),
        MssqlExportMetadataAction::ReplaceColumns
    );
    assert_eq!(
        mssql_export_on_metadata(true),
        MssqlExportMetadataAction::RejectMultiResult
    );
}

#[test]
fn tracker_handles_ddl_compound_keywords_privileges_and_dynamic_control_flow() {
    use StmtKind::*;
    // CREATE OR ALTER VIEW / CREATE TRIGGER FOR INSERT 等 DDL 复合关键字只登记一条 Write
    assert_eq!(
        statement_kinds("CREATE OR ALTER VIEW v AS SELECT 1; SELECT 2"),
        vec![Write, RowQuery]
    );
    assert_eq!(
        statement_kinds("CREATE TRIGGER tr ON t AFTER INSERT, UPDATE AS SELECT 1; SELECT 2"),
        vec![Write, RowQuery]
    );
    // 权限语句内部的 INSERT/SELECT 关键字不是独立写入/查询
    assert_eq!(
        statement_kinds("GRANT INSERT ON t TO u; SELECT 1"),
        vec![NoCount, RowQuery]
    );
    assert_eq!(
        statement_kinds("GRANT SELECT ON t TO u; REVOKE UPDATE ON t FROM u; SELECT 1"),
        vec![NoCount, NoCount, RowQuery]
    );
    // IF/ELSE：ELSE 分支不登记；WHILE 循环体不登记
    assert_eq!(
        statement_kinds(
            "IF 1=1 SELECT 1 ELSE SELECT 2; INSERT INTO t OUTPUT inserted.id VALUES (1)"
        ),
        vec![RowQuery, OutputDml]
    );
    assert_eq!(
        statement_kinds("WHILE 1=0 INSERT INTO t VALUES (1); SELECT * FROM t"),
        vec![Write, RowQuery]
    );

    // CREATE OR ALTER VIEW ...; SELECT 2：DDL Done(0) 计入 0，SELECT 的 Done 行数忽略 → affected=0
    let (_, rows, affected) = run_tracker(
        "CREATE OR ALTER VIEW v AS SELECT 1; SELECT 2",
        &[
            Event::Done(0),
            Event::Meta(&["v"]),
            Event::Row(vec![json!(2)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(2)]]);

    // IF/ELSE 分支后的 INSERT ... OUTPUT：分支不污染队列，OUTPUT 写入准确计 1
    let (_, rows, affected) = run_tracker(
        "IF 1=1 SELECT 1 ELSE SELECT 2; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        &[
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // GRANT ...; SELECT 1：权限词 INSERT 不被误登记为写入 → affected=0
    let (_, rows, affected) = run_tracker(
        "GRANT INSERT ON t TO u; SELECT 1",
        &[
            Event::Done(0),
            Event::Meta(&["x"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows.len(), 1);

    // WHILE 1=0 INSERT ...; SELECT * FROM t：真实事件只有随后的 SELECT（循环体未执行）→ affected=0 且保留查询行
    let (_, rows, affected) = run_tracker(
        "WHILE 1=0 INSERT INTO t VALUES (1); SELECT * FROM t",
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(2)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(2)]]);

    // WHILE 1=1 INSERT ...; SELECT * FROM t：循环体执行 1 次时写语句 Done 正确计 1，后续 SELECT 行数忽略
    let (_, rows, affected) = run_tracker(
        "WHILE 1=1 INSERT INTO t VALUES (1); SELECT * FROM t",
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(1)]]);
}

#[test]
fn tracker_fixes_review4_probes_queue_advance_case_whiles_and_ddl_without_semicolon() {
    use StmtKind::*;
    // EXEC sp_rename 不返回结果集：Done 无元数据时推进队首 RowQuery 而不阻塞后续 INSERT 写入
    assert_eq!(
        statement_kinds("EXEC sp_rename 'old','new'; INSERT INTO t VALUES (1)"),
        vec![RowQuery, Write]
    );
    let (_, rows, affected) = run_tracker(
        "EXEC sp_rename 'old','new'; INSERT INTO t VALUES (1)",
        &[Event::Done(0), Event::Done(1)],
    );
    assert_eq!(affected, 1);
    assert!(rows.is_empty());

    // CASE ... WHEN ... ELSE ... END 内的 ELSE 不是控制流分支，不得吞掉 OUTPUT 子句
    let sql_case =
        "UPDATE t SET a = CASE WHEN 1=1 THEN 2 ELSE 3 END OUTPUT inserted.id WHERE id = 1";
    assert_eq!(statement_kinds(sql_case), vec![OutputDml]);
    let (_, rows, affected) = run_tracker(
        sql_case,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(1)]]);

    // WHILE 循环体（BEGIN...END）内 SELECT + SET 与循环后 INSERT ... OUTPUT 精确对齐：循环查询行数不计为 affected
    let sql_while = "DECLARE @i INT=0; WHILE @i<1 BEGIN SELECT 1 UNION SELECT 2; SET @i=1; END; INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_eq!(
        statement_kinds(sql_while),
        vec![NoCount, RowQuery, NoCount, OutputDml]
    );
    let (_, rows, affected) = run_tracker(
        sql_while,
        &[
            Event::Done(0),
            Event::Meta(&["n"]),
            Event::Row(vec![json!(1)]),
            Event::Row(vec![json!(2)]),
            Event::Done(2),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // CREATE TABLE (...) 后无分号紧跟 INSERT：DDL 括号闭合后应恢复识别新语句
    let sql_ddl_then_insert = "CREATE TABLE t(a int)\nINSERT INTO t VALUES (1)";
    assert_eq!(statement_kinds(sql_ddl_then_insert), vec![Write, Write]);
    let (_, _, affected) = run_tracker(sql_ddl_then_insert, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 1);
}
