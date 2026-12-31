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
    assert!(analyze_batch(sql).dynamic, "应判定为动态批次: {sql}");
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
fn flat_static_batches_count_affected_rows_exactly() {
    use StmtKind::*;
    // 写 + SELECT 身份查询：同一 token 流同时得到 affected 与结果行
    let sql = "INSERT INTO t VALUES (1); SELECT SCOPE_IDENTITY()";
    assert!(!analyze_batch(sql).dynamic);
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

    // INSERT ... OUTPUT：结果行与受影响行数同时保留
    let sql = "INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_eq!(statement_kinds(sql), vec![OutputDml]);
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

    // CASE ... WHEN ... ELSE ... END 内的 ELSE 不是控制流分支，OUTPUT 正常识别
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

    // 表提示 WITH (ROWLOCK) + OUTPUT
    let sql = "UPDATE t WITH (ROWLOCK) SET a=1 OUTPUT inserted.id WHERE id=1";
    assert_eq!(statement_kinds(sql), vec![OutputDml]);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 1);

    // OUTPUT ... INTO @log 不向客户端返回行：按 Write 统计；后续 SELECT 行数不计入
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

    // DECLARE / SELECT @x=1 赋值 / SELECT @x：Done 行数均不计入 affected
    let sql = "DECLARE @x INT; SELECT @x=1; SELECT @x";
    assert_eq!(statement_kinds(sql), vec![NoCount, RowQuery, RowQuery]);
    assert!(!analyze_batch(sql).dynamic);
    let (_, rows, affected) = run_tracker(
        sql,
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

    // 分号分隔的写 + 查 + 写：累计两条写入，结果集取最后一个
    let sql = "INSERT INTO t VALUES (1); SELECT 1; INSERT INTO t VALUES (2)";
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["v"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 2);
    assert_eq!(rows, vec![vec![json!(1)]]);

    // 列名恰好为 output 的写入不是 OUTPUT 子句
    let sql = "INSERT INTO t (output) VALUES (1); UPDATE t SET output = 2 WHERE output IN (1)";
    assert_eq!(statement_kinds(sql), vec![Write, Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(1)]);
    assert_eq!(affected, 2);

    // UNION 查询为单条静态语句
    let sql = "SELECT 1 UNION SELECT 2";
    assert_eq!(statement_kinds(sql), vec![RowQuery]);
    assert!(!analyze_batch(sql).dynamic);

    // CREATE OR ALTER VIEW / CREATE TRIGGER 内部关键字不产生额外写入
    let sql = "CREATE OR ALTER VIEW v AS SELECT 1; SELECT 2";
    assert!(!analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Done(0),
            Event::Meta(&["v"]),
            Event::Row(vec![json!(2)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);

    // 无分号后继语句：CREATE TABLE(...) / DROP TABLE / GRANT ... TO ... 之后应恢复识别并精确累计
    let sql = "CREATE TABLE t(a int)\nINSERT INTO t VALUES (1)";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![Write, Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 1);

    let sql = "DROP TABLE t\nINSERT INTO t VALUES (1)";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![Write, Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 1);

    let sql = "GRANT INSERT ON t TO u\nINSERT INTO t VALUES (1)";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![NoCount, Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 1);

    let sql = "GRANT INSERT ON t TO u WITH GRANT OPTION\nINSERT INTO t VALUES (1)";
    assert!(!analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 1);

    let sql = "GRANT SELECT ON t TO u; SELECT 1";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![NoCount, RowQuery]);
    let (_, _, affected) = run_tracker(
        sql,
        &[
            Event::Done(0),
            Event::Meta(&["x"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);

    // 带分号的纯 CTE 写入仍是平坦静态批
    let sql = "WITH c AS (SELECT 1 a) INSERT INTO t SELECT a FROM c";
    assert!(!analyze_batch(sql).dynamic);
    assert_eq!(statement_kinds(sql), vec![Write]);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(1)]);
    assert_eq!(affected, 1);
}

#[test]
fn dynamic_batches_abandon_affected_rows_but_keep_result_sets() {
    // IF/ELSE：整批放弃精确 affected_rows，结果集完整保留
    let sql = "IF 1=0 INSERT INTO t OUTPUT inserted.id VALUES (1) ELSE SELECT 1";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["v"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(1)]]);

    // 多结果集存储过程 + INSERT ... OUTPUT：两个结果集之后仍保留 OUTPUT 结果集，affected 归零
    let sql = "[dbo].[usp_two]; INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Meta(&["b"]),
            Event::Row(vec![json!(2)]),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(9)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(9)]]);

    // WHILE 未执行循环体后接 INSERT ... OUTPUT
    let sql = "WHILE 1=0 INSERT INTO t VALUES (1); INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["id"]),
            Event::Row(vec![json!(5)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(5)]]);

    // WHILE 两轮查询 + 写入循环后接 INSERT ... OUTPUT
    let sql = "WHILE @i<2 BEGIN SELECT 1; INSERT INTO t VALUES (@i); SET @i=@i+1; END; INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Done(1),
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(9)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(9)]]);

    // EXEC 过程 / 裸过程调用（含方括号与点分）均为动态批
    for sql in [
        "EXEC sp_rename 'old','new'; INSERT INTO t VALUES (1)",
        "sp_who",
        "dbo.usp_report",
        "[dbo].[usp_report]; INSERT INTO t OUTPUT inserted.id VALUES (1)",
    ] {
        assert_dynamic(sql);
        let (_, _, affected) = run_tracker(sql, &[Event::Done(1), Event::Done(1)]);
        assert_eq!(affected, 0, "动态过程批不得伪造 affected_rows: {sql}");
    }

    // TRY/CATCH 分支后接 OUTPUT
    let sql =
        "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH; INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Meta(&["v"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(7)]]);

    // 无分号混排（写 + 查、CTE 写 + 查）为无法确定的动态批，不得伪造 affected_rows
    let sql = "INSERT INTO t VALUES (1)\nSELECT * FROM t";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(1)]]);

    let sql = "WITH c AS (SELECT 1 a) INSERT INTO t SELECT a FROM c\nSELECT * FROM t";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["a"]),
            Event::Row(vec![json!(1)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(1)]]);

    // 动态分支内含 CASE ... ELSE ... END：ELSE/END 不会让分支内容泄露为静态写入
    let sql = "IF 1=0 SELECT 1 ELSE INSERT INTO t VALUES (CASE WHEN 1=1 THEN 1 ELSE 2 END); INSERT INTO t OUTPUT inserted.id VALUES (1)";
    assert_dynamic(sql);
    let (_, rows, affected) = run_tracker(
        sql,
        &[
            Event::Done(1),
            Event::Meta(&["id"]),
            Event::Row(vec![json!(7)]),
            Event::Done(1),
        ],
    );
    assert_eq!(affected, 0);
    assert_eq!(rows, vec![vec![json!(7)]]);
}

#[test]
fn non_parenthesized_ddl_successors_and_bracketed_privilege_principals_stay_exact() {
    // 非括号型 DDL 换行后无分号后继 DML：应识别后继语句并精确累计（或至少不得输出错误 exact）
    for sql in [
        "ALTER TABLE t ADD c INT\nINSERT INTO t VALUES (1)",
        "ALTER DATABASE app SET RECOVERY FULL\nINSERT INTO t VALUES (1)",
        "ALTER INDEX idx ON t REBUILD\nINSERT INTO t VALUES (1)",
        "CREATE ROLE r\nINSERT INTO t VALUES (1)",
    ] {
        let analysis = analyze_batch(sql);
        assert!(!analysis.dynamic, "DDL + 明确后继 DML 应可静态解析: {sql}");
        assert_eq!(
            analysis.kinds,
            vec![StmtKind::Write, StmtKind::Write],
            "{sql}"
        );
        let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
        assert_eq!(affected, 1, "{sql}");
    }
    // 带分号的非括号型 DDL 批同样保持精确
    let (_, _, affected) = run_tracker(
        "ALTER TABLE t ADD c INT; INSERT INTO t VALUES (1)",
        &[Event::Done(0), Event::Done(1)],
    );
    assert_eq!(affected, 1);

    // 方括号 / 双引号主体后无分号后继 DML
    for sql in [
        "GRANT SELECT ON t TO [webapp]\nINSERT INTO t VALUES (1)",
        "REVOKE SELECT ON t FROM [webapp]\nINSERT INTO t VALUES (1)",
        "GRANT SELECT ON t TO \"webapp\"\nINSERT INTO t VALUES (1)",
    ] {
        let analysis = analyze_batch(sql);
        assert!(!analysis.dynamic, "引用标识符主体后应恢复后继语句: {sql}");
        assert_eq!(
            analysis.kinds,
            vec![StmtKind::NoCount, StmtKind::Write],
            "{sql}"
        );
        let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
        assert_eq!(affected, 1, "{sql}");
    }

    // AS 定义体后出现无分号新语句无法可靠划界 → 判 dynamic，不得伪造 exact
    let sql = "CREATE VIEW v AS SELECT 1\nINSERT INTO t VALUES (1)";
    assert!(analyze_batch(sql).dynamic);
    let (_, _, affected) = run_tracker(sql, &[Event::Done(0), Event::Done(1)]);
    assert_eq!(affected, 0);
}
