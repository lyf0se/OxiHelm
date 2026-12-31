//! 词法感知 SQL 语句切分器（与前端 `apps/desktop/src/lib/sqlSplit.ts` 语义保持一致）。
//!
//! 正确跳过单引号、双引号、反引号、PostgreSQL 美元引号（`$$...$$` / `$tag$...$tag$`）、
//! 行注释（`-- ...`、`# ...`）与块注释（`/* ... */`），避免按分号硬切导致的语句错分。

/// 将一段可能包含多条语句的 SQL 文本拆分为非空语句列表（去除首尾空白，不含末尾分号）。
pub fn split_sql_statements(input: &str) -> Vec<String> {
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut out: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut quote: Option<char> = None;
    let mut dollar_tag: Option<String> = None;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut i = 0usize;

    let push_segment = |buf: &mut String, out: &mut Vec<String>| {
        let trimmed = buf.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
        buf.clear();
    };

    while i < len {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            buf.push(ch);
            i += 1;
            continue;
        }
        if in_block_comment {
            if ch == '*' && next == Some('/') {
                in_block_comment = false;
                buf.push('*');
                buf.push('/');
                i += 2;
            } else {
                buf.push(ch);
                i += 1;
            }
            continue;
        }
        if let Some(tag) = dollar_tag.clone() {
            let tag_chars: Vec<char> = tag.chars().collect();
            if chars[i..].starts_with(&tag_chars) {
                buf.push_str(&tag);
                i += tag_chars.len();
                dollar_tag = None;
            } else {
                buf.push(ch);
                i += 1;
            }
            continue;
        }
        if let Some(q) = quote {
            if ch == '\\' && q == '\'' && i + 1 < len {
                buf.push(ch);
                buf.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == q {
                if next == Some(q) {
                    buf.push(ch);
                    buf.push(ch);
                    i += 2;
                    continue;
                }
                quote = None;
            }
            buf.push(ch);
            i += 1;
            continue;
        }

        // 注释开始：保留进缓冲（作为语句文本一部分），但不参与分隔符识别
        if ch == '-' && next == Some('-') {
            in_line_comment = true;
            buf.push(ch);
            buf.push('-');
            i += 2;
            continue;
        }
        if ch == '#' {
            in_line_comment = true;
            buf.push(ch);
            i += 1;
            continue;
        }
        if ch == '/' && next == Some('*') {
            in_block_comment = true;
            buf.push(ch);
            buf.push('*');
            i += 2;
            continue;
        }

        if ch == '\'' || ch == '"' || ch == '`' {
            quote = Some(ch);
            buf.push(ch);
            i += 1;
            continue;
        }

        if ch == '$' {
            if let Some(tag_len) = match_dollar_tag(&chars[i..]) {
                let tag: String = chars[i..i + tag_len].iter().collect();
                buf.push_str(&tag);
                i += tag_len;
                dollar_tag = Some(tag);
                continue;
            }
        }

        if ch == ';' {
            push_segment(&mut buf, &mut out);
            i += 1;
            continue;
        }

        buf.push(ch);
        i += 1;
    }

    push_segment(&mut buf, &mut out);
    out
}

/// 匹配 `$tag$` 起始标记（`$$` 返回 2，`$tag$` 返回 `tag.len() + 2`）。
fn match_dollar_tag(chars: &[char]) -> Option<usize> {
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
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_split_respects_quotes_comments_and_dollar_quotes() {
        let sql = "SELECT 'a;b', \"c;d\", `e;f` FROM t; -- comment; still comment\n\
                   INSERT INTO t VALUES ('it''s;ok');\n\
                   /* block; comment */ UPDATE t SET x = 1 WHERE id = 2;\n\
                   CREATE FUNCTION f() RETURNS void AS $$\nBEGIN PERFORM 1; END;\n$$ LANGUAGE plpgsql;";
        let parts = split_sql_statements(sql);
        assert_eq!(parts.len(), 4);
        assert!(parts[0].contains("'a;b'"));
        assert!(parts[1].contains("INSERT INTO t"));
        assert!(parts[2].contains("UPDATE t"));
        assert!(parts[3].contains("PERFORM 1; END;"));
        assert_eq!(split_sql_statements(" ; ; \n ").len(), 0);
    }

    #[test]
    fn test_split_handles_backslash_escape_in_single_quote() {
        let parts = split_sql_statements("SELECT 'it\\'s;ok' AS v; SELECT 2");
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("it\\'s;ok"));
        assert_eq!(parts[1], "SELECT 2");
    }
}
