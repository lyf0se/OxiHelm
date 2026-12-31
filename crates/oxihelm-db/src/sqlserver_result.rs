//! SQL Server 结果集归集与批处理路由（独立模块，避免撑大 `sqlserver.rs`）。
//!
//! - `MssqlResultCollector` 以每次 `QueryItem::Metadata` 为新结果集边界重置列名/行缓冲，
//!   避免多语句返回多个结果集时把后续结果集的行混进首结果集表头；
//! - `batch_returns_rows` 词法判断批处理是否可能产出结果集：纯写/DDL 批走 `Client::execute`
//!   以取得准确 `affected_rows`，可能返回行的批走 `simple_query` 流式读取。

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

/// 不会返回结果集的 T-SQL 前导关键字（纯写 / DDL / 会话控制语句）。
const NON_ROW_KEYWORDS: &[&str] = &[
    "INSERT",
    "UPDATE",
    "DELETE",
    "MERGE",
    "CREATE",
    "ALTER",
    "DROP",
    "TRUNCATE",
    "USE",
    "SET",
    "GRANT",
    "REVOKE",
    "DENY",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVE",
    "PRINT",
    "WAITFOR",
    "BACKUP",
    "RESTORE",
    "CHECKPOINT",
    "RECONFIGURE",
    "KILL",
    "SHUTDOWN",
    "DECLARE",
    "ENABLE",
    "DISABLE",
    "BULK",
    "RAISERROR",
    "THROW",
    "RETURN",
    "WRITETEXT",
    "UPDATETEXT",
];

fn is_word_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_' || ch == '@' || ch == '#'
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '@' | '#' | '$')
}

/// 跳过单引号字符串字面量（含 `''` 转义），返回结束后下一个字符下标。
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

/// 跳过方括号标识符（含 `]]` 转义），返回结束后下一个字符下标。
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

/// 跳过块注释（支持 T-SQL 嵌套 `/* /* */ */`），返回结束后下一个字符下标。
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

/// 单条语句的分类状态：首 token 是否为非结果集关键字、是否出现 `OUTPUT` 子句。
#[derive(Default)]
struct StatementState {
    open: bool,
    starts_with_word: bool,
    first_word: Option<String>,
    has_output: bool,
}

impl StatementState {
    fn push_word(&mut self, word: String) {
        if !self.open {
            self.open = true;
            self.starts_with_word = true;
            self.first_word = Some(word);
        } else if word == "OUTPUT" {
            self.has_output = true;
        }
    }

    fn mark_other(&mut self) {
        if !self.open {
            self.open = true;
            self.starts_with_word = false;
        }
    }

    /// 该语句是否可能产出结果集（保守判断：无法识别的前导一律视为可能产出）。
    fn may_return_rows(&self) -> bool {
        if !self.open {
            return false;
        }
        if self.has_output {
            return true;
        }
        if self.starts_with_word {
            if let Some(kw) = self.first_word.as_deref() {
                return !NON_ROW_KEYWORDS.contains(&kw);
            }
        }
        true
    }

    fn reset(&mut self) {
        *self = Self::default();
    }
}

/// 判断一个 T-SQL 批处理是否可能返回结果集（识别字符串/注释/方括号标识符，避免误判）。
pub(crate) fn batch_returns_rows(sql: &str) -> bool {
    let chars: Vec<char> = sql.chars().collect();
    let len = chars.len();
    let mut state = StatementState::default();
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
        } else if ch == '\'' {
            state.mark_other();
            i = skip_quoted(&chars, i, '\'');
        } else if ch == '"' {
            state.mark_other();
            i = skip_quoted(&chars, i, '"');
        } else if ch == '[' {
            state.mark_other();
            i = skip_bracket_ident(&chars, i);
        } else if ch == ';' {
            if state.may_return_rows() {
                return true;
            }
            state.reset();
            i += 1;
        } else if is_word_start(ch) {
            let start = i;
            i += 1;
            while i < len && is_word_char(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i]
                .iter()
                .collect::<String>()
                .to_ascii_uppercase();
            state.push_word(word);
        } else {
            state.mark_other();
            i += 1;
        }
    }
    state.may_return_rows()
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
        // 第二条语句返回新结果集：必须清空上一结果集的行并替换列名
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
    fn batch_returns_rows_classifies_pure_writes_and_ddl_as_false() {
        assert!(!batch_returns_rows("INSERT INTO t (a) VALUES (1)"));
        assert!(!batch_returns_rows(
            "UPDATE t SET a = 1 WHERE id = 2; DELETE FROM t WHERE id = 3;"
        ));
        assert!(!batch_returns_rows("INSERT INTO t SELECT * FROM s"));
        assert!(!batch_returns_rows(
            "CREATE TABLE t (id INT); DROP TABLE old_t"
        ));
        assert!(!batch_returns_rows(
            "SET NOCOUNT ON; TRUNCATE TABLE t; INSERT INTO t VALUES (1)"
        ));
        assert!(!batch_returns_rows(
            "INSERT INTO [select] ([output]) VALUES (1)"
        ));
        assert!(!batch_returns_rows(
            "-- SELECT 1\nINSERT INTO t VALUES ('SELECT 2')"
        ));
        assert!(!batch_returns_rows("DECLARE @x INT; SET @x = 1"));
        assert!(!batch_returns_rows("   "));
    }

    #[test]
    fn batch_returns_rows_is_conservative_true_for_queries_and_output_clause() {
        assert!(batch_returns_rows("SELECT 1"));
        assert!(batch_returns_rows("  /* lead */ select id from t"));
        assert!(batch_returns_rows(
            "WITH c AS (SELECT 1 AS a) SELECT * FROM c"
        ));
        assert!(batch_returns_rows(
            "INSERT INTO t OUTPUT inserted.id VALUES (1)"
        ));
        assert!(batch_returns_rows(
            "UPDATE t SET a = 1 OUTPUT inserted.* WHERE id = 1"
        ));
        assert!(batch_returns_rows("EXEC sp_who"));
        assert!(batch_returns_rows(
            "DECLARE @x INT; SELECT @x = 1; SELECT @x"
        ));
        assert!(batch_returns_rows("DBCC SQLPERF(LOGSPACE)"));
        assert!(batch_returns_rows("(SELECT 1) UNION ALL (SELECT 2)"));
        assert!(batch_returns_rows(
            "INSERT INTO t VALUES (1); SELECT @@ROWCOUNT"
        ));
    }
}
