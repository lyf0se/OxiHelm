//! SQL 风控专用轻量词法扫描器。
//!
//! 与数据库真实语义保持一致的关键点：
//! - 反斜杠转义仅 MySQL 模式启用（标准 SQL / PostgreSQL / SQLite / MSSQL 中 `\` 为普通字符）；
//! - `--` 仅在后跟空白/控制符或行尾时视为注释（MySQL 中 `1--1` 是算术表达式）；
//! - 识别 `/*! ... */` 与 MariaDB `/*M! ... */` 可执行注释，提取内部语句交由 AST 复评；
//! - 支持单/双/反引号、方括号标识符与 PostgreSQL `$tag$` 美元引号。

/// 归一化后的词法单元（注释与空白已剥离，标识符内容为小写）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LexToken {
    /// 未加引号的关键词 / 标识符。
    Word(String),
    /// 引号或方括号包围的标识符（不参与破坏性关键词匹配，避免误杀合法列名）。
    Ident(String),
    Punct(char),
    Literal,
}

/// 词法扫描选项（用于同时覆盖 MySQL 与标准 SQL 两套解释语义）。
#[derive(Debug, Clone, Copy)]
pub(crate) struct LexOptions {
    /// 是否启用 MySQL 风格 `\'` 反斜杠转义。
    pub backslash_escapes: bool,
    /// 是否把 `#` 视为行注释（MySQL 语义）。
    pub hash_line_comment: bool,
}

/// 轻量 SQL 词法扫描结果。
pub(crate) struct LexScan {
    pub tokens: Vec<LexToken>,
    /// 可执行注释 `/*! ... */` / `/*M! ... */` 内部语句片段。
    pub executable_fragments: Vec<String>,
}

impl LexScan {
    pub(crate) fn new(sql: &str, opts: LexOptions) -> Self {
        let chars: Vec<char> = sql.chars().collect();
        let len = chars.len();
        let mut tokens = Vec::new();
        let mut executable_fragments: Vec<String> = Vec::new();
        let mut exec_comment_depth = 0usize;
        let mut i = 0usize;
        while i < len {
            let c = chars[i];
            if c.is_whitespace() {
                i += 1;
                continue;
            }
            // 可执行注释结束标记
            if exec_comment_depth > 0 && c == '*' && i + 1 < len && chars[i + 1] == '/' {
                exec_comment_depth -= 1;
                i += 2;
                continue;
            }
            // 行注释：-- 仅在标准位置（后跟空白/控制符或行尾）生效
            if c == '-' && i + 1 < len && chars[i + 1] == '-' {
                let next = chars.get(i + 2).copied();
                let is_comment = match next {
                    None => true,
                    Some(ch) => ch.is_whitespace() || ch.is_control(),
                };
                if is_comment {
                    while i < len && chars[i] != '\n' {
                        i += 1;
                    }
                    continue;
                }
                tokens.push(LexToken::Punct('-'));
                i += 1;
                continue;
            }
            if c == '#' && opts.hash_line_comment {
                while i < len && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            // 块注释 / 可执行注释
            if c == '/' && i + 1 < len && chars[i + 1] == '*' {
                if let Some(marker_len) = executable_comment_marker_len(&chars, i) {
                    i += marker_len;
                    while i < len && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    let frag_start = i;
                    let mut end = i;
                    while end + 1 < len && !(chars[end] == '*' && chars[end + 1] == '/') {
                        end += 1;
                    }
                    let fragment: String = chars[frag_start..end].iter().collect();
                    if !fragment.trim().is_empty() {
                        executable_fragments.push(fragment);
                    }
                    exec_comment_depth += 1;
                    continue;
                }
                i += 2;
                while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(len);
                continue;
            }
            // 单引号字符串字面量
            if c == '\'' {
                i += 1;
                while i < len {
                    if opts.backslash_escapes && chars[i] == '\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    if chars[i] == '\'' {
                        if i + 1 < len && chars[i + 1] == '\'' {
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                tokens.push(LexToken::Literal);
                continue;
            }
            if c == '"' || c == '`' {
                let quote = c;
                i += 1;
                let mut word = String::new();
                while i < len {
                    if chars[i] == quote {
                        if i + 1 < len && chars[i + 1] == quote {
                            word.push(quote);
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    word.push(chars[i]);
                    i += 1;
                }
                tokens.push(LexToken::Ident(word.to_lowercase()));
                continue;
            }
            if c == '[' {
                i += 1;
                let mut word = String::new();
                while i < len && chars[i] != ']' {
                    word.push(chars[i]);
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
                tokens.push(LexToken::Ident(word.to_lowercase()));
                continue;
            }
            // PostgreSQL 美元引号 $tag$ ... $tag$
            if c == '$' {
                if let Some(tag_len) = dollar_quote_tag_len(&chars[i..]) {
                    let tag: Vec<char> = chars[i..i + tag_len].to_vec();
                    i += tag_len;
                    while i < len {
                        if chars[i..].starts_with(&tag) {
                            i += tag_len;
                            break;
                        }
                        i += 1;
                    }
                    tokens.push(LexToken::Literal);
                    continue;
                }
            }
            if c.is_alphanumeric() || c == '_' || c == '$' {
                let mut word = String::new();
                while i < len && (chars[i].is_alphanumeric() || matches!(chars[i], '_' | '$' | '#'))
                {
                    word.push(chars[i]);
                    i += 1;
                }
                tokens.push(LexToken::Word(word.to_lowercase()));
                continue;
            }
            tokens.push(LexToken::Punct(c));
            i += 1;
        }
        Self {
            tokens,
            executable_fragments,
        }
    }

    /// 是否出现指定函数调用（忽略空白/注释，允许 `schema.fn(` 与 `"fn"(` 前缀）。
    pub(crate) fn has_function_call(&self, name: &str) -> bool {
        self.tokens.windows(2).any(|w| {
            matches!(&w[0], LexToken::Word(word) | LexToken::Ident(word) if word == name)
                && matches!(w[1], LexToken::Punct('('))
        })
    }

    /// 是否存在完整词元匹配的关键词。
    pub(crate) fn has_word(&self, keyword: &str) -> bool {
        self.tokens
            .iter()
            .any(|t| matches!(t, LexToken::Word(word) if word == keyword))
    }

    pub(crate) fn first_word(&self) -> Option<&str> {
        match self.tokens.first() {
            Some(LexToken::Word(word)) => Some(word.as_str()),
            _ => None,
        }
    }

    pub(crate) fn second_word(&self) -> Option<&str> {
        match self.tokens.get(1) {
            Some(LexToken::Word(word)) => Some(word.as_str()),
            _ => None,
        }
    }

    /// 首个高危破坏性关键词（不含 KILL，KILL 由伪命令逻辑单独处理）。
    pub(crate) fn any_hazard_word(&self) -> Option<&'static str> {
        for kw in HAZARD_WORDS {
            if self.has_word(kw) {
                return Some(*kw);
            }
        }
        None
    }

    /// 是否存在 `KILL` 词元（用于无法解析时的会话终止兜底识别）。
    pub(crate) fn any_kill_word(&self) -> bool {
        self.has_word("kill")
    }

    /// 将词法单元重建为无注释、无字符串内容的规范 SQL，供二次 AST 解析。
    pub(crate) fn to_normalized_sql(&self) -> String {
        let mut out = String::new();
        for token in &self.tokens {
            if !out.is_empty() {
                out.push(' ');
            }
            match token {
                LexToken::Word(w) => out.push_str(w),
                LexToken::Ident(name) => {
                    out.push('"');
                    out.push_str(&name.replace('"', "\"\""));
                    out.push('"');
                }
                LexToken::Punct(c) => out.push(*c),
                LexToken::Literal => out.push_str("'x'"),
            }
        }
        out
    }
}

/// 词法兜底识别的破坏性关键词。
pub(crate) const HAZARD_WORDS: &[&str] =
    &["drop", "truncate", "alter", "grant", "revoke", "shutdown"];

/// 识别 `/*!` 或 MariaDB `/*M!` / `/*m!` 可执行注释起始标记长度。
fn executable_comment_marker_len(chars: &[char], i: usize) -> Option<usize> {
    if chars.get(i) != Some(&'/') || chars.get(i + 1) != Some(&'*') {
        return None;
    }
    match (chars.get(i + 2), chars.get(i + 3)) {
        (Some('!'), _) => Some(3),
        (Some('M' | 'm'), Some('!')) => Some(4),
        _ => None,
    }
}

/// 识别 `$tag$` 美元引号起始标记长度（`$$` 返回 2）。
fn dollar_quote_tag_len(chars: &[char]) -> Option<usize> {
    if chars.first() != Some(&'$') {
        return None;
    }
    for (idx, &c) in chars.iter().enumerate().skip(1) {
        if c == '$' {
            return Some(idx + 1);
        }
        if !(c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
        if idx > 32 {
            return None;
        }
    }
    None
}
