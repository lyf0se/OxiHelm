//! SQL Server T-SQL 轻量词法切分（供 `sqlserver_result` 语句类型解析使用，独立模块避免撑大源码文件）。

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TokKind {
    /// 关键字/标识符（统一大写存储；`@x` / `#t` / `$action` 保留前缀）。
    Word(String),
    Semicolon,
    /// 字符串、引号标识符、方括号标识符、括号、运算符等非单词 token（保留原文）。
    Other(String),
}

#[derive(Debug, Clone)]
pub(crate) struct Tok {
    pub(crate) kind: TokKind,
    /// 该 token 所在括号深度（`(` 与 `)` 记为外层深度）。
    pub(crate) depth: usize,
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

/// 词法切分 T-SQL：跳过空白 / 行注释 / 嵌套块注释，字符串与引号标识符整体成 token。
pub(crate) fn tokenize(sql: &str) -> Vec<Tok> {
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
            let end = skip_quoted(&chars, i, ch).min(len);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end].iter().collect()),
                depth,
            });
            i = end;
        } else if ch == '[' {
            let end = skip_bracket_ident(&chars, i).min(len);
            toks.push(Tok {
                kind: TokKind::Other(chars[i..end].iter().collect()),
                depth,
            });
            i = end;
        } else if ch == ';' {
            toks.push(Tok {
                kind: TokKind::Semicolon,
                depth,
            });
            i += 1;
        } else if ch == '(' {
            toks.push(Tok {
                kind: TokKind::Other("(".into()),
                depth,
            });
            depth += 1;
            i += 1;
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            toks.push(Tok {
                kind: TokKind::Other(")".into()),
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
                depth,
            });
        } else {
            toks.push(Tok {
                kind: TokKind::Other(chars[i..i + 1].iter().collect()),
                depth,
            });
            i += 1;
        }
    }
    toks
}
