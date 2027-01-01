//! SQL Server 结果集与受影响行数归集回归测试（位于 tests/ 目录，避免撑大源码模块行数）。

use crate::sqlserver_batch::statement_kinds;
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
            Event::Meta(cols) => {
                tracker.on_metadata(cols.iter().map(|c| (*c).to_string()).collect())
            }
            Event::Row(row) => tracker.on_row(row.clone()),
            Event::Done(n) => tracker.on_rows_affected(*n),
        }
    }
    let (columns, rows, _truncated, affected) = tracker.finish();
    (columns, rows, affected)
}

fn assert_dynamic(sql: &str) {
    let analysis = analyze_batch(sql);
    assert!(analysis.dynamic, "应判定为 dynamic 批次: {sql}");
    assert!(
        analysis.kinds.is_empty(),
        "dynamic 批次不得输出静态语句队列: {sql}"
    );
}

#[test]
fn collector_resets_boundary_on_each_result_set_without_mixing_columns() {
    let mut collector = MssqlResultCollector::default();
    collector.start_result_set(vec!["a".into(), "b".into()]);
    collector.push_row(vec![json!(1), json!(2)]);
    collector.push_row(vec![json!(3), json!(4)]);
    collector.start_result_set(vec!["c".into()]);
    collector.push_row(vec![json!(5)]);
    let (columns, rows, truncated) = collector.finish();
    assert_eq!(columns, vec!["c"]);
    assert_eq!(rows, vec![vec![json!(5)]]);
    assert!(!truncated);

    let mut full = MssqlResultCollector::default();
    full.start_result_set(vec!["x".into()]);
    for i in 0..=MAX_PREVIEW_ROWS {
        full.push_row(vec![json!(i as i64)]);
    }
    let (_, rows, truncated) = full.finish();
    assert_eq!(rows.len(), MAX_PREVIEW_ROWS);
    assert!(truncated);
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
    assert_eq!(
        normalize_mssql_columns(&[String::new(), "name".into()]),
        vec!["col_1", "name"]
    );
}

#[test]
fn minimal_exact_surface_counts_simple_dml_output_and_trailing_select() {
    use StmtKind::*;

    // 简单 DML + 末尾纯 SELECT：同时得到 affected 与结果行
    let sql = "INSERT INTO t VALUES (1); SELECT SCOPE_IDENTITY()";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![Write, RowQuery]);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(42)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(42)]]);

    // INSERT ... OUTPUT
    let sql = "INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_eq!(statement_kinds(sql), vec![OutputDml]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // CASE ... WHEN ... ELSE ... END 内的 ELSE 不影响简单 UPDATE + OUTPUT 识别
    let sql_case =
        "UPDATE t SET a = CASE WHEN 1=1 THEN 2 ELSE 3 END OUTPUT inserted.id WHERE id = 1";
    assert_eq!(statement_kinds(sql_case), vec![OutputDml]);
    assert!(!analyze_batch(sql_case).dynamic);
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

    // 表提示 WITH (...) 仍属简单 UPDATE
    let sql = "UPDATE t WITH (ROWLOCK) SET a=1 OUTPUT inserted.id WHERE id=1";
    assert_eq!(statement_kinds(sql), vec![OutputDml]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);

    // OUTPUT ... INTO @log 不返回行：按 Write 统计；末尾 SELECT 行数不计入
    let sql = "UPDATE t SET a=1 OUTPUT inserted.id INTO @log; SELECT * FROM t";
    assert_eq!(statement_kinds(sql), vec![Write, RowQuery]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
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

    // 列名恰好为 output 的简单写入不是 OUTPUT 子句
    let sql = "INSERT INTO t (output) VALUES (1); UPDATE t SET output = 2 WHERE output IN (1)";
    assert_eq!(statement_kinds(sql), vec![Write, Write]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(1)]);
    assert_eq!(affected, 2);

    // 多条简单 DML（含 INSERT ... SELECT 源查询 / DELETE OUTPUT）累计 affected
    let sql = "INSERT INTO t SELECT a FROM s; DELETE FROM t OUTPUT deleted.id WHERE id = 1";
    assert_eq!(statement_kinds(sql), vec![Write, OutputDml]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(2),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Row(vec![json!(2)]),
            Event::Row(vec![json!(3)]),
            Event::Done(3),
        ],
    );
    assert_eq!(affected, 5);
    assert_eq!(rows.len(), 3);

    let sql = "INSERT INTO t VALUES (1); UPDATE t SET a = a + 1; DELETE FROM t WHERE id = 9";
    assert_eq!(statement_kinds(sql), vec![Write, Write, Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(2), Event::Done(3)]);
    assert_eq!(affected, 6);

    // UNION 纯查询单条静态；INSERT 源查询后接 UNION SELECT 仍属同一 INSERT
    let sql = "SELECT 1 UNION SELECT 2";
    assert_eq!(statement_kinds(sql), vec![RowQuery]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["n"]),
            Event::Row(vec![json!(1)]),
            Event::Row(vec![json!(2)]),
            Event::Done(2),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows.len(), 2);

    let sql = "INSERT INTO t SELECT 1 UNION SELECT 2";
    assert_eq!(statement_kinds(sql), vec![Write]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(2)]);
    assert_eq!(affected, 2);
}

#[test]
fn every_non_simple_form_is_dynamic_and_abandons_affected_but_keeps_rows() {
    // 审阅列出的所有动态/非简单形态：DDL、权限、控制流、EXEC/过程、SET、WAITFOR、无分号多语句、MERGE、CTE 等
    let dynamic_sqls = [
        "IF 1=0 INSERT INTO t OUTPUT inserted.id VALUES (1) ELSE SELECT 1",
        "WHILE 1=0 INSERT INTO t VALUES (1); INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "WHILE @i<2 BEGIN SELECT 1; INSERT INTO t VALUES (@i); SET @i=@i+1; END; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "[dbo].[usp_two]; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "[dbo].[usp_report]; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "EXEC sp_rename 'old','new'; INSERT INTO t VALUES (1)",
        "sp_who",
        "dbo.usp_report",
        "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "ALTER TABLE t ALTER COLUMN c INT NULL; INSERT INTO t OUTPUT inserted.id VALUES (1)",
        "ALTER TABLE t ALTER COLUMN c INT NULL\nINSERT INTO t OUTPUT inserted.id VALUES (1)",
        "ALTER TABLE t ADD c INT\nSET NOCOUNT OFF\nINSERT INTO t VALUES (1)",
        "ALTER TABLE t ADD c INT\nWAITFOR DELAY '00:00:01'\nINSERT INTO t VALUES (1)",
        "ALTER TABLE t ADD c INT\nDROP INDEX ix ON t\nINSERT INTO t VALUES (1)",
        "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (x) REFERENCES p(id) ON DELETE CASCADE ON UPDATE CASCADE; INSERT INTO t VALUES (1)",
        "CREATE TRIGGER tr ON t AFTER INSERT AS SELECT 1; SELECT 2",
        "CREATE TABLE t(a int); INSERT INTO t VALUES (1)",
        "CREATE TABLE t(a int)\nINSERT INTO t VALUES (1)",
        "DROP TABLE t\nINSERT INTO t VALUES (1)",
        "GRANT SELECT ON t TO [webapp]\nINSERT INTO t VALUES (1)",
        "REVOKE SELECT ON t FROM \"webapp\"\nINSERT INTO t VALUES (1)",
        "SET NOCOUNT ON; INSERT INTO t VALUES (1)",
        "WAITFOR DELAY '00:00:01'; SELECT 1",
        "DECLARE @x INT; SELECT @x=1; SELECT @x",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.a = s.a;",
        "WITH c AS (SELECT 1 a) SELECT * FROM c",
        "WITH c AS (SELECT 1 a) INSERT INTO t SELECT a FROM c",
        "INSERT INTO t VALUES (1)\nSELECT * FROM t",
        "INSERT INTO t VALUES (1)\nUPDATE t SET a = 1",
        "SELECT 1; SELECT 2",
        "SELECT 1; INSERT INTO t VALUES (1)",
        "INSERT INTO t VALUES (1); SELECT 1; INSERT INTO t VALUES (2)",
        "UPDATE t SET a = 1 SELECT * FROM t",
        "UPDATE t SET a = 1; DELETE FROM t; SELECT 1; DELETE FROM t",
    ];
    for sql in dynamic_sqls {
        assert_dynamic(sql);
        // 动态批即使事件里混入写入 Done 与结果集：affected 必须为 0，最后结果集完整保留
        let (_, rows, affected) = run_tracker(
            sql,
            &[
                Event::Done(1),
                Event::Done(1),
                Event::Meta(&["id"]),
                Event::Row(vec![json!(9)]),
                Event::Done(1),
            ],
        );
        assert_eq!(affected, 0, "动态批不得伪造 affected_rows: {sql}");
        assert_eq!(
            rows,
            vec![vec![json!(9)]],
            "动态批结果集必须完整保留: {sql}"
        );
    }
}

#[test]
fn output_clause_position_parsing_and_mismatch_fail_closed() {
    use StmtKind::*;

    // OUTPUT CASE ... END 与 OUTPUT [inserted].[id] 均为合法 OUTPUT 子句表达式
    let sql = "INSERT INTO t OUTPUT CASE WHEN c=1 THEN inserted.id ELSE 0 END VALUES (1); INSERT INTO t VALUES (2)";
    assert_eq!(statement_kinds(sql), vec![OutputDml, Write]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 2);
    assert_eq!(rows, vec![vec![json!(1)]]);

    let sql = "INSERT INTO t OUTPUT [inserted].[id] VALUES (1); INSERT INTO t VALUES (2)";
    assert_eq!(statement_kinds(sql), vec![OutputDml, Write]);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 2);

    // OUTPUT ... INTO @log 仍为非客户端结果集（Write），CASE 表达式同样支持
    let sql =
        "UPDATE t SET a = 1 OUTPUT CASE WHEN c=1 THEN inserted.id ELSE 0 END INTO @log WHERE id=1; SELECT * FROM t";
    assert_eq!(statement_kinds(sql), vec![Write, RowQuery]);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Done(4),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 4);

    // 列名 output 出现在 SET/WHERE/表名位置不是 OUTPUT 子句
    let sql = "UPDATE output SET a = output WHERE output = 1";
    assert_eq!(statement_kinds(sql), vec![Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1)]);
    assert_eq!(affected, 1);

    // 队首期望与事件形态失配（期望写却来了结果集）：fail-closed 重置已累计值
    let sql = "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)";
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(9)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0, "失配后必须清零已累计 affected_rows");
    assert_eq!(rows, vec![vec![json!(9)]]);

    // 期望结果集事件却收到无结果集 Done：同样 fail-closed
    let sql = "INSERT INTO t OUTPUT inserted.id VALUES (1); INSERT INTO t VALUES (2)";
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(1)]);
    assert_eq!(affected, 0);

    // 事件数多于静态队列（多余 Done）：fail-closed
    let sql = "INSERT INTO t VALUES (1)";
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(5)]);
    assert_eq!(affected, 0);
}

#[test]
fn non_simple_statement_forms_are_dynamic() {
    for sql in [
        "UPDATE t SET a = 1\nSET NOCOUNT ON",
        "UPDATE t SET a = 1\nOPEN cur",
        "UPDATE t SET a = 1\nFETCH NEXT FROM cur",
        "UPDATE t SET a = 1\nCLOSE cur",
        "UPDATE t SET a = 1\nDEALLOCATE cur",
        "UPDATE t SET a = 1\nRECEIVE TOP(1) * FROM q",
        "INSERT INTO t VALUES (1); FETCH NEXT FROM cur",
        "INSERT INTO t VALUES (1); OPEN cur",
        "INSERT INTO t VALUES (1); CLOSE cur",
        "INSERT INTO t VALUES (1); DEALLOCATE cur",
        "INSERT INTO t VALUES (1); RECEIVE TOP(1) * FROM q",
        "SELECT * INTO #tmp FROM t",
        "SELECT a INTO new_table FROM t",
        "UPDATE STATISTICS t",
        "UPDATE STATISTICS t WITH FULLSCAN",
    ] {
        let analysis = analyze_batch(sql);
        assert!(analysis.dynamic, "应判定为 dynamic: {sql}");
        assert!(
            analysis.kinds.is_empty(),
            "dynamic 批次不得输出静态队列: {sql}"
        );
        let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(1)]);
        assert_eq!(affected, 0, "非简单语句不得输出精确 affected: {sql}");
    }
    // 合法简单 UPDATE 仍保持静态精确
    let sql = "UPDATE t SET a = 1 WHERE id = 2";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![StmtKind::Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1)]);
    assert_eq!(affected, 1);
}
