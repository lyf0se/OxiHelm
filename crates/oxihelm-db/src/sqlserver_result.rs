//! SQL Server 结果集归集与批处理路由（独立模块，避免撑大 `sqlserver.rs`）。
//!
//! - `MssqlResultCollector` 以每次 `QueryItem::Metadata` 为新结果集边界重置列名/行缓冲，
//!   避免多语句返回多个结果集时把后续结果集的行混进首结果集表头；
//! - `plan_mssql_batch` 使用 T-SQL 词法分析（字符串 / 注释 / 引号 / 方括号 / 括号深度）规划执行方式：
//!   * 纯写/DDL（含 CTE 写入、`OUTPUT` 列写入）整批走 `Client::execute` 拿准确 `affected_rows`；
//!   * 含结果集的批整批走 `simple_query` 流式读取（含 `INSERT ... SELECT`、`BEGIN TRY SELECT`、
//!     无分号 `UPDATE ... SELECT` 等）；
//!   * 顶层分号分隔且各段均为独立简单语句的写读混合批拆段执行：写段 `execute` 累计受影响行数、
//!     读段 `simple_query` 取结果集（同一连接内顺序执行，保持会话上下文）。

use serde_json::Value as JsonValue;

/// 单次查询最大预览行数。
pub(crate) const MAX_PREVIEW_ROWS: usize = 2000;

/// SQL Server 结果集归集器：每次出现新元数据即开启新结果集（最终保留最后一个结果集）。
#[derive(Debug, Default)]
pub(crate) struct MssqlResultCollector {
    columns: Vec<String>,
    rows: Vec<Vec<JsonValue>>,
    truncated: bool,
}

impl MssqlResultCollector {
    /// 以新结果集的列名重置边界，清空上一结果集的行与截断标记。
    pub(crate) fn start_result_set(&mut self, columns: Vec<String>) {
        self.columns = columns;
        self.rows.clear();
        self.truncated = false;
    }

    /// 追加一行数据；超过预览上限时仅置截断标记，不再收集后续行。
    pub(crate) fn push_row(&mut self, row: Vec<JsonValue>) {
        if self.rows.len() < MAX_PREVIEW_ROWS {
            self.rows.push(row);
        } else {
            self.truncated = true;
        }
    }

    /// 产出最终结果集 `(columns, rows, truncated)`。
    pub(crate) fn finish(self) -> (Vec<String>, Vec<Vec<JsonValue>>, bool) {
        (self.columns, self.rows, self.truncated)
    }
}

/// 将空白列名补位为 `col_N`（保持与既有 SQL Server 驱动输出一致）。
pub(crate) fn normalize_mssql_columns(raw: &[String]) -> Vec<String> {
    raw.iter()
        .enumerate()
        .map(|(i, n)| {
            if n.is_empty() {
                format!("col_{}", i + 1)
            } else {
                n.clone()
            }
        })
        .collect()
}

/// 批处理执行方式规划结果。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MssqlBatchPlan {
    /// 整批只有写入 / DDL：整批走 `Client::execute`，累计 `affected_rows`。
    ExecuteWhole,
    /// 可能返回结果集且无法安全拆分：整批走 `simple_query` 流式读取。
    QueryWhole,
    /// 可安全拆分的写读混合批：按顶层分号拆段，写段走 `execute`、读段走 `simple_query`。
    SplitMixed(Vec<MssqlSegment>),
}

/// 拆段后的单条语句：`returns_rows` 表示该段可能产出结果集。
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct MssqlSegment {
    pub(crate) sql: String,
    pub(crate) returns_rows: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokKind {
    /// 关键字/标识符（统一大写存储；`@x` / `#t` 保留前缀便于识别批内局部符号）。
    Word(String),
    Semicolon,
    /// 字符串、引号标识符、方括号标识符、括号、运算符等非单词 token（`text` 存原文）。
    Other(String),
}

#[derive(Debug, Clone)]
struct Tok {
    kind: TokKind,
    start: usize,
    end: usize,
    /// 该 token 所在括号深度（`(` 与 `)` 记为外层深度）。
    depth: usize,
}

fn is_word_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || matches!(ch, '_' | '@' | '#' | '$')
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '@' | '#' | '$')
}

fn skip_quoted(chars: &[char], start: usize, quote: char) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if chars[i] == quote {
            if chars.get(i + 1) == Some(&quote) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    i
}

fn skip_bracket_ident(chars: &[char], start: usize) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if chars[i] == ']' {
            if chars.get(i + 1) == Some(&']') {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    i
}

fn skip_block_comment(chars: &[char], start: usize) -> usize {
    let mut depth = 1usize;
    let mut i = start + 2;
    while i < chars.len() && depth > 0 {
        if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
            depth += 1;
            i += 2;
        } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

/// 词法切分 T-SQL：跳过空白 / 行注释 / 嵌套块注释，字符串与三类引号标识符整体成 token。
fn tokenize(sql: &str) -> Vec<Tok> {
    let chars: Vec<char> = sql.chars().collect();
    let len = chars.len();
    let mut toks = Vec::new();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < len {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if ch.is_whitespace() {
            i += 1;
        } else if ch == '-' && next == Some('-') {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && next == Some('*') {
            i = skip_block_comment(&chars, i);
        } else if ch == '\'' || ch == '"' {
            let end = skip_quoted(&chars, i, ch);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end.min(len)].iter().collect()),
                start: i,
                end: end.min(len),
                depth,
            });
            i = end.min(len);
        } else if ch == '[' {
            let end = skip_bracket_ident(&chars, i);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end.min(len)].iter().collect()),
                start: i,
                end: end.min(len),
                depth,
            });
            i = end.min(len);
        } else if ch == ';' {
            toks.push(Tok {
                kind: TokKind::Semicolon,
                start: i,
                end: i + 1,
                depth,
            });
            i += 1;
        } else if ch == '(' {
            toks.push(Tok {
                kind: TokKind::Other("(".into()),
                start: i,
                end: i + 1,
                depth,
            });
            depth += 1;
            i += 1;
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            toks.push(Tok {
                kind: TokKind::Other(")".into()),
                start: i,
                end: i + 1,
                depth,
            });
            i += 1;
        } else if is_word_start(ch) {
            let start = i;
            i += 1;
            while i < len && is_word_char(chars[i]) {
                i += 1;
            }
            let text: String = chars[start..i]
                .iter()
                .collect::<String>()
                .to_ascii_uppercase();
            toks.push(Tok {
                kind: TokKind::Word(text),
                start,
                end: i,
                depth,
            });
        } else {
            toks.push(Tok {
                kind: TokKind::Other(ch.to_string()),
                start: i,
                end: i + 1,
                depth,
            });
            i += 1;
        }
    }
    toks
}

/// 按顶层分号把原文与 token 序列切分为非空语句段（保留原文片段，不重排任何字符）。
fn split_segments<'a>(chars: &[char], toks: &'a [Tok]) -> Vec<(String, &'a [Tok])> {
    let mut out: Vec<(String, &'a [Tok])> = Vec::new();
    let mut seg_tok_start = 0usize;
    let mut seg_char_start = 0usize;
    let mut idx = 0usize;
    while idx < toks.len() {
        let is_top_semi = toks[idx].depth == 0 && matches!(toks[idx].kind, TokKind::Semicolon);
        if is_top_semi || idx + 1 == toks.len() {
            let tok_end = if is_top_semi { idx } else { idx + 1 };
            let char_end = if is_top_semi {
                toks[idx].start
            } else {
                toks[idx].end
            };
            if tok_end > seg_tok_start {
                let text: String = chars[seg_char_start..char_end].iter().collect();
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    out.push((trimmed.to_string(), &toks[seg_tok_start..tok_end]));
                }
            }
            seg_tok_start = tok_end + 1;
            seg_char_start = if is_top_semi { toks[idx].end } else { char_end };
        }
        idx += 1;
    }
    out
}

/// 语句头归类：用于区分 `INSERT ... SELECT`（不返回行）与真正的 `SELECT` 语句。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Head {
    None,
    Insert,
    Update,
    Delete,
    Merge,
    With,
    /// `CREATE` / `ALTER VIEW|PROC|FUNCTION|TRIGGER ... AS SELECT` 等 DDL，不向客户端返回行。
    Ddl,
    Other,
}

/// 判断顶层 `OUTPUT` 是否为 DML 的 `OUTPUT` 子句（而非列名或 `SET output = ...` 赋值）。
fn is_output_clause(toks: &[Tok], i: usize) -> bool {
    let prev = i.checked_sub(1).and_then(|p| toks.get(p));
    if let Some(p) = prev {
        match &p.kind {
            TokKind::Word(w) if w == "SET" => return false,
            TokKind::Other(t) if matches!(t.as_str(), "," | "=" | "." | "(") => return false,
            _ => {}
        }
    }
    let Some(next) = toks.get(i + 1) else {
        return false;
    };
    match &next.kind {
        TokKind::Word(w) => !matches!(
            w.as_str(),
            "INTO" | "SELECT" | "VALUES" | "SET" | "WHERE" | "FROM" | "AS" | "IS"
        ),
        TokKind::Other(t) => matches!(t.as_str(), "*" | "("),
        TokKind::Semicolon => false,
    }
}

/// 判断单条语句段是否可能向客户端返回结果集。
fn segment_returns_rows(toks: &[Tok]) -> bool {
    let mut head = Head::None;
    for (i, tok) in toks.iter().enumerate() {
        if tok.depth != 0 {
            continue;
        }
        match &tok.kind {
            TokKind::Word(w) => match w.as_str() {
                "SELECT" => {
                    // `INSERT ... SELECT` 与 DDL 内的 SELECT 不返回行；其余场景（独立 SELECT、
                    // 无分号续写的 SELECT、BEGIN TRY 内 SELECT、CTE 后的 SELECT）均视为返回结果集。
                    if !matches!(head, Head::Insert | Head::Ddl) {
                        return true;
                    }
                }
                "INSERT" => head = Head::Insert,
                "UPDATE" => head = Head::Update,
                "DELETE" => head = Head::Delete,
                "MERGE" => head = Head::Merge,
                "WITH" => head = Head::With,
                "VALUES" => {
                    if head == Head::None {
                        return true;
                    }
                }
                "EXEC" | "EXECUTE" | "DBCC" => return true,
                "CREATE" | "ALTER" => head = Head::Ddl,
                "DROP" | "TRUNCATE" | "USE" | "SET" | "GRANT" | "REVOKE" | "DENY" | "COMMIT"
                | "ROLLBACK" | "SAVE" | "PRINT" | "WAITFOR" | "BACKUP" | "RESTORE"
                | "CHECKPOINT" | "RECONFIGURE" | "KILL" | "SHUTDOWN" | "ENABLE" | "DISABLE"
                | "BULK" | "RAISERROR" | "THROW" | "RETURN" | "WRITETEXT" | "UPDATETEXT"
                | "DECLARE" | "BEGIN" | "END" => head = Head::Other,
                "OUTPUT" if is_output_clause(toks, i) => return true,
                _ => {}
            },
            TokKind::Other(text) => {
                // 以括号开头的查询表达式如 `(SELECT 1) UNION (SELECT 2)` 保守视为返回结果集
                if i == 0 && text == "(" {
                    return true;
                }
            }
            TokKind::Semicolon => {}
        }
    }
    false
}

/// 判断语句段是否可在不改变语义的前提下独立执行（排除批级变量、临时表、块语句与 DDL）。
fn segment_is_simple(toks: &[Tok]) -> bool {
    const SIMPLE_HEADS: &[&str] = &[
        "INSERT", "UPDATE", "DELETE", "MERGE", "SELECT", "WITH", "EXEC", "EXECUTE", "VALUES",
        "DBCC", "TRUNCATE", "DROP",
    ];
    const BLOCK_WORDS: &[&str] = &[
        "BEGIN", "TRY", "CATCH", "IF", "ELSE", "WHILE", "RETURN", "GOTO", "GO", "DECLARE",
    ];
    let first_word = toks.iter().find_map(|t| match &t.kind {
        TokKind::Word(w) if t.depth == 0 => Some(w.as_str()),
        _ => None,
    });
    if !matches!(first_word, Some(w) if SIMPLE_HEADS.contains(&w)) {
        return false;
    }
    for tok in toks {
        if let TokKind::Word(w) = &tok.kind {
            if w.starts_with('@') || w.starts_with('#') {
                return false;
            }
            if BLOCK_WORDS.contains(&w.as_str()) {
                return false;
            }
        }
    }
    true
}

/// 规划 T-SQL 批处理的执行方式（纯函数，便于单测覆盖各类 T-SQL 写法）。
pub(crate) fn plan_mssql_batch(sql: &str) -> MssqlBatchPlan {
    let chars: Vec<char> = sql.chars().collect();
    let toks = tokenize(sql);
    let segments = split_segments(&chars, &toks);
    if segments.is_empty() {
        return MssqlBatchPlan::ExecuteWhole;
    }
    let flags: Vec<bool> = segments
        .iter()
        .map(|(_, seg_toks)| segment_returns_rows(seg_toks))
        .collect();
    let any_rows = flags.iter().any(|&b| b);
    let any_write = flags.iter().any(|&b| !b);
    if !any_rows {
        return MssqlBatchPlan::ExecuteWhole;
    }
    if !any_write || segments.len() < 2 {
        return MssqlBatchPlan::QueryWhole;
    }
    if segments
        .iter()
        .all(|(_, seg_toks)| segment_is_simple(seg_toks))
    {
        let parts = segments
            .into_iter()
            .zip(flags)
            .map(|((segment_sql, _), returns_rows)| MssqlSegment {
                sql: segment_sql,
                returns_rows,
            })
            .collect();
        return MssqlBatchPlan::SplitMixed(parts);
    }
    MssqlBatchPlan::QueryWhole
}

/// 流式导出遇到新结果集元数据时的处理决策。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MssqlExportMetadataAction {
    /// 尚未向 sink 发出列头：用新结果集列名替换（覆盖零行首结果集场景）。
    ReplaceColumns,
    /// 已向 sink 发出列头：拒绝多结果集导出，避免把后续结果集的行混进旧列头。
    RejectMultiResult,
}

/// 判断流式导出遇到新 `Metadata` 时是否必须拒绝（已输出列头后再出现结果集）。
pub(crate) fn mssql_export_on_metadata(columns_emitted: bool) -> MssqlExportMetadataAction {
    if columns_emitted {
        MssqlExportMetadataAction::RejectMultiResult
    } else {
        MssqlExportMetadataAction::ReplaceColumns
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
    fn pure_writes_cte_writes_and_output_column_writes_route_to_execute() {
        for sql in [
            "INSERT INTO t (a) VALUES (1)",
            "UPDATE t SET a = 1 WHERE id = 2; DELETE FROM t WHERE id = 3;",
            "INSERT INTO t SELECT * FROM s",
            "CREATE TABLE t (id INT); DROP TABLE old_t",
            "SET NOCOUNT ON; TRUNCATE TABLE t; INSERT INTO t VALUES (1)",
            "INSERT INTO [select] ([output]) VALUES (1)",
            "INSERT INTO t (output) VALUES (1)",
            "UPDATE t SET output = 1 WHERE id = 2",
            "INSERT INTO t (a, output) SELECT a, output FROM s",
            "DELETE FROM t WHERE output = 1",
            "UPDATE t SET output = output + 1",
            "-- SELECT 1\nINSERT INTO t VALUES ('SELECT 2')",
            "DECLARE @x INT; SET @x = 1; INSERT INTO t VALUES (@x)",
            "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM c",
            "WITH c AS (SELECT id FROM s) UPDATE t SET a = 1 FROM t JOIN c ON t.id = c.id",
            "WITH c AS (SELECT id FROM s) DELETE FROM t WHERE id IN (SELECT id FROM c)",
            "WITH c AS (SELECT id FROM s) MERGE t USING c ON t.id = c.id WHEN MATCHED THEN DELETE;",
            "BEGIN TRY INSERT INTO t VALUES (1) END TRY BEGIN CATCH THROW END CATCH",
            "   ",
        ] {
            assert_eq!(
                plan_mssql_batch(sql),
                MssqlBatchPlan::ExecuteWhole,
                "SQL: {sql}"
            );
        }
    }

    #[test]
    fn query_constructs_route_so_rows_are_never_lost_by_execute() {
        for sql in [
            "SELECT 1",
            "  /* lead */ select id from t",
            "WITH c AS (SELECT 1 AS a) SELECT * FROM c",
            "INSERT INTO t OUTPUT inserted.id VALUES (1)",
            "UPDATE t SET a = 1 OUTPUT inserted.* WHERE id = 1",
            "DELETE FROM t OUTPUT deleted.id WHERE id = 1",
            "WITH c AS (SELECT 1 AS a) INSERT INTO t OUTPUT inserted.id SELECT a FROM c",
            "EXEC sp_who",
            "DECLARE @x INT; SELECT @x = 1; SELECT @x",
            "DBCC SQLPERF(LOGSPACE)",
            "(SELECT 1) UNION ALL (SELECT 2)",
            "UPDATE t SET a = 1\nSELECT * FROM t",
            "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH",
            "INSERT INTO t VALUES (1); SELECT @@ROWCOUNT",
        ] {
            assert_eq!(
                plan_mssql_batch(sql),
                MssqlBatchPlan::QueryWhole,
                "SQL: {sql}"
            );
        }
    }

    #[test]
    fn simple_mixed_batches_split_into_write_and_read_segments() {
        let plan = plan_mssql_batch("INSERT INTO t VALUES (1); SELECT * FROM t");
        match plan {
            MssqlBatchPlan::SplitMixed(segs) => {
                assert_eq!(segs.len(), 2);
                assert_eq!(segs[0].sql, "INSERT INTO t VALUES (1)");
                assert!(!segs[0].returns_rows);
                assert_eq!(segs[1].sql, "SELECT * FROM t");
                assert!(segs[1].returns_rows);
            }
            other => panic!("expected SplitMixed, got {other:?}"),
        }

        // CTE 写入 + 查询：写段走 execute 累计行数、读段取结果
        let plan = plan_mssql_batch(
            "WITH c AS (SELECT id FROM s) INSERT INTO t SELECT id FROM c; SELECT * FROM t;",
        );
        match plan {
            MssqlBatchPlan::SplitMixed(segs) => {
                assert_eq!(segs.len(), 2);
                assert!(!segs[0].returns_rows);
                assert!(segs[1].returns_rows);
            }
            other => panic!("expected SplitMixed, got {other:?}"),
        }
    }

    #[test]
    fn mixed_batches_with_batch_scoped_state_are_not_split() {
        for sql in [
            "DECLARE @x INT = 1; INSERT INTO t VALUES (@x); SELECT @x",
            "SET NOCOUNT ON; INSERT INTO t VALUES (1); SELECT * FROM t",
            "CREATE TABLE #tmp (id INT); INSERT INTO #tmp VALUES (1); SELECT * FROM #tmp",
            "BEGIN TRY INSERT INTO t VALUES (1); SELECT * FROM t END TRY BEGIN CATCH END CATCH",
        ] {
            assert_eq!(
                plan_mssql_batch(sql),
                MssqlBatchPlan::QueryWhole,
                "SQL: {sql}"
            );
        }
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
}
