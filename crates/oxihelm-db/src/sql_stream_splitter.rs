//! 常数内存流式 SQL 语句切分器（兼容 MySQL `DELIMITER`、可执行注释与 PostgreSQL `$`）。

use oxihelm_types::ConnectionKind;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SplitState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Backtick,
    LineComment,
    BlockComment,
    /// MySQL `/*! ... */` / MariaDB `/*M! ... */` 可执行注释（整体保留，内部不按分号切分）。
    ExecutableComment,
    DollarQuote(String),
}
/// 常数内存流式 SQL 语句切分器（兼容 MySQL `DELIMITER` 与 PostgreSQL `$$`）。
pub struct SqlStreamSplitter {
    delimiter: String,
    state: SplitState,
    buf: String,
    at_line_start: bool,
    stripped_bom: bool,
    mysql_backslash_escape: bool,
    /// 是否启用 MariaDB 专属 `/*M! ... */` 可执行注释语义（MySQL 视为普通注释忽略）。
    mariadb_executable_comments: bool,
    stmt_start_line: usize,
}

impl SqlStreamSplitter {
    /// 创建切分器；`mysql_backslash_escape` 在 MySQL/MariaDB 模式下启用 `\'` 识别。
    pub fn new(mysql_backslash_escape: bool) -> Self {
        Self {
            delimiter: ";".to_string(),
            state: SplitState::Normal,
            buf: String::new(),
            at_line_start: true,
            stripped_bom: false,
            mysql_backslash_escape,
            mariadb_executable_comments: false,
            stmt_start_line: 1,
        }
    }

    /// 按数据库引擎创建切分器：仅 MariaDB 启用 `/*M! ... */` 可执行注释语义。
    pub fn for_kind(kind: ConnectionKind) -> Self {
        let mut splitter = Self::new(matches!(
            kind,
            ConnectionKind::Mysql | ConnectionKind::Mariadb
        ));
        splitter.mariadb_executable_comments = kind == ConnectionKind::Mariadb;
        splitter
    }
    /// 推入一行文本，返回本行内完整闭合的 SQL 语句列表。
    pub fn push_line(&mut self, raw_line: &str) -> Vec<String> {
        self.push_line_numbered(raw_line, 0)
            .into_iter()
            .map(|(_, stmt)| stmt)
            .collect()
    }
    /// 推入一行文本并返回 `(起始行号, 语句)` 列表（起始行号用于导入失败精确定位）。
    pub fn push_line_numbered(&mut self, raw_line: &str, line_no: usize) -> Vec<(usize, String)> {
        let mut line = raw_line;
        if !self.stripped_bom {
            self.stripped_bom = true;
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
        }
        if line_no > 0 && self.buf.trim().is_empty() {
            self.stmt_start_line = line_no;
        }

        // 在 Normal 且缓冲为空（或仅空白）时识别 MySQL `DELIMITER <token>` 指令
        if self.state == SplitState::Normal && self.buf.trim().is_empty() {
            let trimmed = line.trim();
            if trimmed
                .as_bytes()
                .get(..10)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"delimiter "))
            {
                let next_delim = trimmed[10..].trim();
                if !next_delim.is_empty() && next_delim.len() <= 16 {
                    self.delimiter = next_delim.to_string();
                    self.buf.clear();
                    return Vec::new();
                }
            }
        }

        let mut out = Vec::new();
        let bytes = line.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;

        while i < len {
            let rest = &line[i..];
            match self.state.clone() {
                SplitState::Normal => {
                    // 命中当前自定义或默认语句分隔符
                    if rest.starts_with(&self.delimiter) {
                        let stmt = self.buf.trim().to_string();
                        self.buf.clear();
                        if !stmt.is_empty() {
                            let start_line = self.stmt_start_line;
                            out.push((start_line, stmt));
                        }
                        if line_no > 0 {
                            self.stmt_start_line = line_no;
                        }
                        i += self.delimiter.len();
                        self.at_line_start = false;
                        continue;
                    }

                    // 识别 `-- ` / `--\t` / 行尾 `--` 与 `#` 行注释
                    if rest.starts_with("--")
                        && (rest.len() == 2
                            || matches!(rest.as_bytes().get(2), Some(b' ' | b'\t' | b'\r' | b'\n')))
                    {
                        self.state = SplitState::LineComment;
                        break;
                    }
                    if bytes[i] == b'#' && self.mysql_backslash_escape {
                        self.state = SplitState::LineComment;
                        break;
                    }
                    // 识别块注释：MySQL/MariaDB 可执行注释 `/*!...*/` 与 `/*M!...*/`
                    // 会被服务端真实执行，必须原样保留到分类与执行链路中。
                    if self.mysql_backslash_escape {
                        if let Some(marker) =
                            executable_comment_marker(rest, self.mariadb_executable_comments)
                        {
                            self.buf.push_str(marker);
                            i += marker.len();
                            self.state = SplitState::ExecutableComment;
                            self.at_line_start = false;
                            continue;
                        }
                    }
                    if rest.starts_with("/*") {
                        self.state = SplitState::BlockComment;
                        i += 2;
                        continue;
                    }

                    // 识别 PostgreSQL `$tag$` 美元引号
                    if !self.mysql_backslash_escape && bytes[i] == b'$' {
                        if let Some(tag) = parse_dollar_tag(rest) {
                            self.buf.push_str(&tag);
                            i += tag.len();
                            self.state = SplitState::DollarQuote(tag);
                            self.at_line_start = false;
                            continue;
                        }
                    }

                    let ch = rest.chars().next().unwrap();
                    match ch {
                        '\'' => self.state = SplitState::SingleQuote,
                        '"' => self.state = SplitState::DoubleQuote,
                        '`' => self.state = SplitState::Backtick,
                        _ => {}
                    }
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if !ch.is_whitespace() {
                        self.at_line_start = false;
                    }
                }
                SplitState::SingleQuote => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '\\' && self.mysql_backslash_escape && i < len {
                        let next_ch = line[i..].chars().next().unwrap();
                        self.buf.push(next_ch);
                        i += next_ch.len_utf8();
                    } else if ch == '\'' {
                        if i < len && line[i..].starts_with('\'') {
                            self.buf.push('\'');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::DoubleQuote => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '\\' && self.mysql_backslash_escape && i < len {
                        let next_ch = line[i..].chars().next().unwrap();
                        self.buf.push(next_ch);
                        i += next_ch.len_utf8();
                    } else if ch == '"' {
                        if i < len && line[i..].starts_with('"') {
                            self.buf.push('"');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::Backtick => {
                    let ch = rest.chars().next().unwrap();
                    self.buf.push(ch);
                    i += ch.len_utf8();
                    if ch == '`' {
                        if i < len && line[i..].starts_with('`') {
                            self.buf.push('`');
                            i += 1;
                        } else {
                            self.state = SplitState::Normal;
                        }
                    }
                }
                SplitState::LineComment => {
                    break;
                }
                SplitState::BlockComment => {
                    if let Some(pos) = rest.find("*/") {
                        i += pos + 2;
                        self.state = SplitState::Normal;
                    } else {
                        break;
                    }
                }
                SplitState::ExecutableComment => {
                    if rest.starts_with("*/") {
                        self.buf.push_str("*/");
                        i += 2;
                        self.state = SplitState::Normal;
                    } else {
                        let ch = rest.chars().next().unwrap();
                        self.buf.push(ch);
                        i += ch.len_utf8();
                    }
                }
                SplitState::DollarQuote(ref tag) => {
                    if rest.starts_with(tag.as_str()) {
                        self.buf.push_str(tag);
                        i += tag.len();
                        self.state = SplitState::Normal;
                    } else {
                        let ch = rest.chars().next().unwrap();
                        self.buf.push(ch);
                        i += ch.len_utf8();
                    }
                }
            }
        }

        if self.state == SplitState::LineComment {
            self.state = SplitState::Normal;
        }
        if !self.buf.is_empty() && !self.buf.ends_with('\n') {
            self.buf.push('\n');
        }
        self.at_line_start = true;
        out
    }
    /// 结束输入流并冲刷剩余未带结尾分隔符的尾语句。
    pub fn finish(self) -> Option<String> {
        self.finish_numbered().map(|(_, stmt)| stmt)
    }
    /// 结束输入流并返回 `(起始行号, 尾语句)`。
    pub fn finish_numbered(mut self) -> Option<(usize, String)> {
        let rem = self.buf.trim().to_string();
        self.buf.clear();
        if rem.is_empty() {
            None
        } else {
            Some((self.stmt_start_line, rem))
        }
    }
}
/// 识别 MySQL `/*!` 与 MariaDB `/*M!` 可执行注释起始标记；
/// MySQL 引擎下 `/*M! ... */` 只是普通注释，不得按可执行注释保留。
fn executable_comment_marker(rest: &str, mariadb: bool) -> Option<&'static str> {
    if rest.starts_with("/*!") {
        Some("/*!")
    } else if mariadb && rest.starts_with("/*M!") {
        Some("/*M!")
    } else if mariadb && rest.starts_with("/*m!") {
        Some("/*m!")
    } else {
        None
    }
}

fn parse_dollar_tag(s: &str) -> Option<String> {
    if !s.starts_with('$') {
        return None;
    }
    let bytes = s.as_bytes();
    for (idx, &b) in bytes.iter().enumerate().skip(1) {
        if b == b'$' {
            return Some(s[..=idx].to_string());
        }
        if !(b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        if idx > 32 {
            return None;
        }
    }
    None
}
