//! 按表恢复的语句分类与表名改写（table_restore 子模块）。

use oxihelm_types::ConnectionKind;

use super::parse::{
    offset_in, ref_span, requote_like, skip_ws, strip_optional_word, strip_phrase, take_table_ref,
    take_word, StagingTable, TableRef,
};
use super::SelectedTable;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Keep,
    Rewrite,
    Skip,
}

pub(super) struct Classified {
    pub(super) action: Action,
    pub(super) text: String,
    pub(super) matched: Vec<usize>,
}

impl Classified {
    pub(super) fn skip() -> Self {
        Self {
            action: Action::Skip,
            text: String::new(),
            matched: Vec::new(),
        }
    }
    pub(super) fn keep(base: &str, matched: Vec<usize>) -> Self {
        Self {
            action: Action::Keep,
            text: base.to_string(),
            matched,
        }
    }
}

pub(super) struct MatchCtx<'a> {
    pub(super) selected: &'a [SelectedTable],
    pub(super) renames: Option<&'a [StagingTable]>,
    pub(super) kind: ConnectionKind,
}

impl MatchCtx<'_> {
    /// 按「(去引号、大小写不敏感) qualifier + 表名」匹配所选表：
    /// - 限定选择 `schema.表` 优先要求语句 qualifier 精确一致；
    /// - 未限定语句目标仅当所选 qualifier 是转储折叠省略的默认 schema（PG `public` / SQL Server `dbo`）
    ///   或 MySQL/MariaDB（`SHOW CREATE TABLE` 的 DDL 表名天然不带库限定、标准 mysqldump 也常为裸表名）时匹配；
    ///   这样选 `sales.orders` 不会把 PG 转储中代表 `public` 的裸 `orders` 带入，同时 `shop.orders` 仍能恢复
    ///   MySQL 的裸 `CREATE TABLE \`orders\``；
    /// - 未限定选择按表名匹配任意 schema。
    fn match_parts(&self, qualifier: Option<&str>, name: &str) -> Vec<usize> {
        let tq = qualifier.map(str::to_ascii_lowercase);
        let tname = name.to_ascii_lowercase();
        let mysql_like = matches!(self.kind, ConnectionKind::Mysql | ConnectionKind::Mariadb);
        let mut out = Vec::new();
        for (idx, sel) in self.selected.iter().enumerate() {
            let sel_q = sel.qualifier.as_deref().map(str::to_ascii_lowercase);
            let hit = match sel_q {
                Some(q) => match &tq {
                    Some(tq_value) => *tq_value == q && tname == sel.name,
                    None => {
                        (matches!(q.as_str(), "public" | "dbo") || mysql_like) && tname == sel.name
                    }
                },
                None => tname == sel.name,
            };
            if hit {
                out.push(idx);
            }
        }
        out
    }

    fn match_indices(&self, tref: &TableRef<'_>) -> Vec<usize> {
        self.match_parts(tref.qualifier.as_deref(), &tref.name)
    }

    fn rewrite_single(&self, base: &str, tref: &TableRef<'_>, matched: &[usize]) -> Option<String> {
        let renames = self.renames?;
        let first = *matched.first()?;
        let staging = renames.get(first)?;
        let (start, end) = ref_span(base, tref);
        let new_raw = format!(
            "{}{}",
            tref.raw_prefix,
            requote_like(tref.raw_name, &staging.staging_name)
        );
        Some(format!("{}{}{}", &base[..start], new_raw, &base[end..]))
    }

    /// 多目标（DROP/TRUNCATE 列表）裁剪 + 可选改名；返回 None 表示未命中任何所选表。
    fn rewrite_multi(
        &self,
        base: &str,
        targets: &[TableRef<'_>],
        tail: &str,
    ) -> Option<(String, Vec<usize>)> {
        let prefix_end = offset_in(base, targets.first()?.raw);
        let mut kept: Vec<String> = Vec::new();
        let mut matched_all: Vec<usize> = Vec::new();
        let mut changed = false;
        for tref in targets {
            let matched = self.match_indices(tref);
            if matched.is_empty() {
                changed = true;
                continue;
            }
            for idx in &matched {
                if !matched_all.contains(idx) {
                    matched_all.push(*idx);
                }
            }
            let renamed = self
                .renames
                .and_then(|r| matched.first().and_then(|idx| r.get(*idx)));
            match renamed {
                Some(staging) => {
                    changed = true;
                    kept.push(format!(
                        "{}{}",
                        tref.raw_prefix,
                        requote_like(tref.raw_name, &staging.staging_name)
                    ));
                }
                None => kept.push(tref.raw.to_string()),
            }
        }
        if matched_all.is_empty() {
            return None;
        }
        if !changed {
            return Some((base.to_string(), matched_all));
        }
        let rebuilt = format!(
            "{}{}{}",
            &base[..prefix_end],
            kept.join(", "),
            tail.trim_end()
        );
        Some((rebuilt, matched_all))
    }
}

fn single_classified(base: &str, tref: &TableRef<'_>, ctx: &MatchCtx<'_>) -> Classified {
    let matched = ctx.match_indices(tref);
    if matched.is_empty() {
        return Classified::skip();
    }
    match ctx.rewrite_single(base, tref, &matched) {
        Some(text) => Classified {
            action: Action::Rewrite,
            text,
            matched,
        },
        None => Classified {
            action: Action::Keep,
            text: base.to_string(),
            matched,
        },
    }
}

fn parse_multi_targets<'a>(rest: &'a str) -> Option<(Vec<TableRef<'a>>, &'a str)> {
    let mut targets = Vec::new();
    let mut cursor = rest;
    loop {
        let tref = take_table_ref(cursor)?;
        cursor = tref.rest;
        targets.push(tref);
        let trimmed = skip_ws(cursor);
        if let Some(after_comma) = trimmed.strip_prefix(',') {
            cursor = after_comma;
            continue;
        }
        return Some((targets, trimmed));
    }
}

fn multi_or_single(base: &str, r: &str, ctx: &MatchCtx<'_>) -> Classified {
    let Some((targets, tail)) = parse_multi_targets(r) else {
        return Classified::skip();
    };
    if targets.is_empty() {
        return Classified::skip();
    }
    if targets.len() == 1 {
        return single_classified(base, &targets[0], ctx);
    }
    match ctx.rewrite_multi(base, &targets, tail) {
        None => Classified::skip(),
        Some((text, matched)) => {
            let action = if text == base {
                Action::Keep
            } else {
                Action::Rewrite
            };
            Classified {
                action,
                text,
                matched,
            }
        }
    }
}

/// 跳过 `CREATE [UNIQUE] INDEX ... ON` 前的索引名（限定标识符）并返回 `ON` 之后的内容。
fn after_index_on(s: &str) -> Option<&str> {
    let first = super::parse::take_ident_segment(s)?;
    let mut rest = first.rest;
    loop {
        let trimmed = skip_ws(rest);
        if let Some(after_dot) = trimmed.strip_prefix('.') {
            let seg = super::parse::take_ident_segment(after_dot)?;
            rest = seg.rest;
        } else {
            rest = trimmed;
            break;
        }
    }
    match take_word(rest) {
        Some((w, after_on)) if w == "ON" => Some(after_on),
        _ => None,
    }
}

fn classify_plain(base: &str, ctx: &MatchCtx<'_>) -> Classified {
    let trimmed = skip_ws(base);
    if trimmed.is_empty() {
        return Classified::skip();
    }
    let Some((kw, rest)) = take_word(trimmed) else {
        return Classified::skip();
    };
    match kw.as_str() {
        "DROP" => match take_word(rest) {
            Some((w, r)) if w == "TABLE" => {
                let r = strip_phrase(r, &["IF", "EXISTS"]);
                multi_or_single(base, r, ctx)
            }
            _ => Classified::skip(),
        },
        "TRUNCATE" => {
            let r = strip_optional_word(rest, "TABLE");
            let r = strip_optional_word(r, "ONLY");
            multi_or_single(base, r, ctx)
        }
        "CREATE" => {
            let Some((next, r)) = take_word(rest) else {
                return Classified::skip();
            };
            if next == "TABLE" {
                let r = strip_phrase(r, &["IF", "NOT", "EXISTS"]);
                return take_table_ref(r)
                    .map(|t| single_classified(base, &t, ctx))
                    .unwrap_or_else(Classified::skip);
            }
            let index_rest = if next == "INDEX" {
                r
            } else if next == "UNIQUE" {
                match take_word(r) {
                    Some((w, r2)) if w == "INDEX" => r2,
                    _ => return Classified::skip(),
                }
            } else {
                return Classified::skip();
            };
            let index_rest = strip_optional_word(index_rest, "CONCURRENTLY");
            let index_rest = strip_phrase(index_rest, &["IF", "NOT", "EXISTS"]);
            let Some(after_on) = after_index_on(index_rest) else {
                return Classified::skip();
            };
            let after_on = strip_optional_word(after_on, "ONLY");
            take_table_ref(after_on)
                .map(|t| single_classified(base, &t, ctx))
                .unwrap_or_else(Classified::skip)
        }
        "ALTER" => match take_word(rest) {
            Some((w, r)) if w == "TABLE" => {
                let r = strip_optional_word(r, "ONLY");
                let r = strip_phrase(r, &["IF", "EXISTS"]);
                take_table_ref(r)
                    .map(|t| single_classified(base, &t, ctx))
                    .unwrap_or_else(Classified::skip)
            }
            _ => Classified::skip(),
        },
        "INSERT" | "REPLACE" => {
            let mut r = rest;
            if kw == "INSERT" {
                for _ in 0..2 {
                    match take_word(r) {
                        Some((w, r2))
                            if matches!(
                                w.as_str(),
                                "LOW_PRIORITY" | "DELAYED" | "HIGH_PRIORITY" | "IGNORE"
                            ) =>
                        {
                            r = r2;
                        }
                        Some((w, r2)) if w == "OR" => {
                            let Some((_, r3)) = take_word(r2) else {
                                return Classified::skip();
                            };
                            r = r3;
                        }
                        _ => break,
                    }
                }
            }
            let r = strip_optional_word(r, "INTO");
            take_table_ref(r)
                .map(|t| single_classified(base, &t, ctx))
                .unwrap_or_else(Classified::skip)
        }
        "DELETE" => match take_word(rest) {
            Some((w, r)) if w == "FROM" => {
                let r = strip_optional_word(r, "ONLY");
                take_table_ref(r)
                    .map(|t| single_classified(base, &t, ctx))
                    .unwrap_or_else(Classified::skip)
            }
            _ => Classified::skip(),
        },
        "SET" => match take_word(rest) {
            Some((w, r)) if w == "IDENTITY_INSERT" => take_table_ref(r)
                .map(|t| single_classified(base, &t, ctx))
                .unwrap_or_else(Classified::skip),
            _ => Classified::keep(base, Vec::new()),
        },
        "COMMENT" => match take_word(rest) {
            Some((on, r)) if on == "ON" => match take_word(r) {
                Some((obj, r2)) if obj == "TABLE" => take_table_ref(r2)
                    .map(|t| single_classified(base, &t, ctx))
                    .unwrap_or_else(Classified::skip),
                Some((obj, r2)) if obj == "COLUMN" => {
                    let Some(first) = super::parse::take_ident_segment(r2) else {
                        return Classified::skip();
                    };
                    // 形如 schema.table.column：取倒数第二段作为表名；table.column 取第一段
                    let mut parts = vec![first.value];
                    let mut rest2 = first.rest;
                    loop {
                        let trimmed = skip_ws(rest2);
                        if let Some(after_dot) = trimmed.strip_prefix('.') {
                            let Some(seg) = super::parse::take_ident_segment(after_dot) else {
                                break;
                            };
                            parts.push(seg.value);
                            rest2 = seg.rest;
                        } else {
                            break;
                        }
                    }
                    if parts.len() < 2 {
                        return Classified::skip();
                    }
                    let table_part = parts[parts.len() - 2].to_ascii_lowercase();
                    let qualifier = if parts.len() >= 3 {
                        Some(parts[parts.len() - 3].as_str())
                    } else {
                        None
                    };
                    // 与表级语句同一匹配口径：`COMMENT ON COLUMN sales.orders.id` 只命中 sales.orders，
                    // 不串到 public.orders；未限定 `orders.id` 仅在默认 schema/MySQL 类下匹配限定选择。
                    let matched: Vec<usize> = ctx.match_parts(qualifier, &table_part);
                    if matched.is_empty() {
                        Classified::skip()
                    } else {
                        Classified::keep(base, matched)
                    }
                }
                _ => Classified::skip(),
            },
            _ => Classified::skip(),
        },
        // 事务控制与 `USE` 不随备份带入：导入通道自行管理事务/目标库，
        // 保留它们会提交/切换导入会话，破坏按表恢复的原子性与目标库隔离。
        "BEGIN" | "START" | "COMMIT" | "ROLLBACK" | "SAVEPOINT" | "RELEASE" | "USE" => {
            Classified::skip()
        }
        // mysqldump 的 LOCK TABLES 显式锁定原表，而后续 ALTER/INSERT 可能被改写到暂存表，
        // 保留会触发「表未加锁」错误；本工具导入自带事务/单连接顺序执行，直接跳过锁语句。
        "LOCK" | "UNLOCK" => Classified::skip(),
        "PRAGMA" => Classified::keep(base, Vec::new()),
        _ => Classified::skip(),
    }
}

/// 拆分可执行注释 `/*!...*/` / `/*M!...*/`，返回 `(open_prefix, inner_sql)`。
fn split_executable_comment(stmt: &str) -> Option<(String, &str)> {
    let trimmed = stmt.trim();
    let (marker, body) = if let Some(rest) = trimmed.strip_prefix("/*M!") {
        ("/*M!", rest)
    } else {
        ("/*!", trimmed.strip_prefix("/*!")?)
    };
    let close = body.find("*/")?;
    let inner_raw = &body[..close];
    let inner = inner_raw.trim_start_matches(|c: char| c.is_ascii_digit() || c.is_whitespace());
    let lead = inner_raw.len() - inner.len();
    let open = format!("{marker}{}", &inner_raw[..lead]);
    Some((open, inner))
}

pub(super) fn classify_statement(base: &str, ctx: &MatchCtx<'_>) -> Classified {
    if let Some((open, inner)) = split_executable_comment(base) {
        if inner.trim().is_empty() {
            return Classified::keep(base, Vec::new());
        }
        let inner_classified = classify_statement(inner, ctx);
        return match inner_classified.action {
            Action::Skip => Classified::skip(),
            Action::Keep => Classified::keep(base, inner_classified.matched),
            Action::Rewrite => Classified {
                action: Action::Rewrite,
                text: format!("{} {} */", open.trim_end(), inner_classified.text),
                matched: inner_classified.matched,
            },
        };
    }
    classify_plain(base, ctx)
}
