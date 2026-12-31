//! MySQL/MariaDB 导入语句词法与隐式提交分类（独立模块，避免 mysql_import 膨胀）。

use oxihelm_types::ConnectionKind;

/// MySQL 语句的会话与事务语义分类（与 MySQL 文档中「隐式提交语句」保持一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatementKind {
    /// 会隐式提交当前事务的语句（DDL / LOCK/UNLOCK / GRANT / REVOKE / SET autocommit=1 等）。
    ImplicitCommit,
    /// 显式开启事务（BEGIN / START TRANSACTION），执行前会提交既有事务。
    TxBegin,
    /// 显式结束事务（COMMIT / ROLLBACK / ROLLBACK WORK），不预提交。
    TxEnd,
    /// 保存点控制（SAVEPOINT / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT），不结束事务。
    SavepointControl,
    /// 会话型语句（USE、不触发隐式提交的 SET @var / SET NAMES 等），不改变事务状态。
    SessionNeutral,
    /// 事务型 DML / 只读查询。
    Transactional,
}

/// MySQL 语句前缀词法 token（字符串与引号标识符不参与关键词判定）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum MysqlToken {
    Word(String),
    QuotedIdent,
    Literal(String),
    Number(String),
    Punct(char),
}

fn word_at(tokens: &[MysqlToken], idx: usize) -> Option<&str> {
    match tokens.get(idx) {
        Some(MysqlToken::Word(word)) => Some(word.as_str()),
        _ => None,
    }
}

/// 词法化语句前缀：跳过普通注释与空白，但**穿透**可执行注释 `/*! ` / `/*M! ` 标记；
/// 单引号字符串与引号标识符只产出占位 token，绝不会被误当作关键词或 DDL 名称。
fn tokenize_statement_prefix(stmt: &str, max_tokens: usize, mariadb: bool) -> Vec<MysqlToken> {
    let bytes = stmt.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();
    while i < len && tokens.len() < max_tokens {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'#' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let executable = match (bytes.get(i + 2), bytes.get(i + 3)) {
                (Some(b'!'), _) => Some(3usize),
                (Some(b'M' | b'm'), Some(b'!')) if mariadb => Some(4usize),
                _ => None,
            };
            if let Some(marker_len) = executable {
                i += marker_len;
                while i < len && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                continue;
            }
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if b == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            continue;
        }
        if b == b'\'' {
            i += 1;
            let start = i;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            let raw = String::from_utf8_lossy(&bytes[start..i.min(len)]).into_owned();
            i = (i + 1).min(len);
            tokens.push(MysqlToken::Literal(raw));
            continue;
        }
        if b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < len {
                if bytes[i] == quote {
                    if i + 1 < len && bytes[i + 1] == quote {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            i = (i + 1).min(len);
            tokens.push(MysqlToken::QuotedIdent);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            tokens.push(MysqlToken::Word(stmt[start..i].to_ascii_lowercase()));
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            tokens.push(MysqlToken::Number(stmt[start..i].to_string()));
            continue;
        }
        tokens.push(MysqlToken::Punct(b as char));
        i += 1;
    }
    tokens
}

/// 判定 SET 语句是否触发 MySQL 隐式提交：仅 `SET PASSWORD` 与 `SET autocommit=1/ON/TRUE`。
/// 只检查语法 token（跳过字符串/引号标识符），`SET @x='password'`、`SET @sql='SET ...'` 不会误判。
fn classify_set_statement(tokens: &[MysqlToken]) -> StatementKind {
    if word_at(tokens, 1) == Some("password") {
        return StatementKind::ImplicitCommit;
    }
    for idx in 1..tokens.len() {
        if word_at(tokens, idx) != Some("autocommit") {
            continue;
        }
        // `SET @autocommit = ...` 是用户变量赋值（单个 @），不修改系统 autocommit
        let prev = idx.checked_sub(1).and_then(|i| tokens.get(i));
        let prev2 = idx.checked_sub(2).and_then(|i| tokens.get(i));
        if matches!(prev, Some(MysqlToken::Punct('@')))
            && !matches!(prev2, Some(MysqlToken::Punct('@')))
        {
            continue;
        }
        let mut value_idx = idx + 1;
        if matches!(tokens.get(value_idx), Some(MysqlToken::Punct('='))) {
            value_idx += 1;
        }
        let truthy = match tokens.get(value_idx) {
            Some(MysqlToken::Number(n)) => n == "1",
            Some(MysqlToken::Word(w)) => matches!(w.as_str(), "1" | "on" | "true"),
            Some(MysqlToken::Literal(s)) => {
                matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "on" | "true")
            }
            _ => false,
        };
        return if truthy {
            StatementKind::ImplicitCommit
        } else {
            StatementKind::SessionNeutral
        };
    }
    StatementKind::SessionNeutral
}

/// 判断语句语义分类（按语法 token 位置判定，保持原始顺序执行的依据）。
pub(crate) fn classify_statement_kind(kind: ConnectionKind, stmt: &str) -> StatementKind {
    let tokens = tokenize_statement_prefix(stmt, 64, kind == ConnectionKind::Mariadb);
    let Some(first) = word_at(&tokens, 0) else {
        return StatementKind::Transactional;
    };
    match first {
        "begin" => StatementKind::TxBegin,
        "start" => {
            if word_at(&tokens, 1) == Some("transaction") {
                StatementKind::TxBegin
            } else {
                StatementKind::ImplicitCommit
            }
        }
        "commit" => StatementKind::TxEnd,
        "rollback" => {
            // ROLLBACK TO [SAVEPOINT] 仅回退到保存点，不结束事务
            let mut idx = 1;
            if word_at(&tokens, idx) == Some("work") {
                idx += 1;
            }
            if word_at(&tokens, idx) == Some("to") {
                StatementKind::SavepointControl
            } else {
                StatementKind::TxEnd
            }
        }
        "savepoint" | "release" => StatementKind::SavepointControl,
        "create" => {
            // MariaDB 允许 CREATE [OR REPLACE] [TEMPORARY] TABLE；只有语法位置上出现
            // TEMPORARY/TEMP + TABLE 才是不隐式提交的临时表，对象/列名不会被误判。
            let mut idx = 1;
            if word_at(&tokens, idx) == Some("or") && word_at(&tokens, idx + 1) == Some("replace") {
                idx += 2;
            }
            let is_temp_table = matches!(word_at(&tokens, idx), Some("temporary" | "temp"))
                && word_at(&tokens, idx + 1) == Some("table");
            if is_temp_table {
                StatementKind::SessionNeutral
            } else {
                StatementKind::ImplicitCommit
            }
        }
        "drop" => {
            let is_temp_table = matches!(word_at(&tokens, 1), Some("temporary" | "temp"))
                && word_at(&tokens, 2) == Some("table");
            if is_temp_table {
                StatementKind::SessionNeutral
            } else {
                StatementKind::ImplicitCommit
            }
        }
        "alter" | "truncate" | "rename" | "grant" | "revoke" | "lock" | "unlock" | "install"
        | "uninstall" | "analyze" | "optimize" | "repair" | "flush" | "check" | "cache"
        | "reset" => StatementKind::ImplicitCommit,
        "set" => classify_set_statement(&tokens),
        "use" => StatementKind::SessionNeutral,
        _ => StatementKind::Transactional,
    }
}
