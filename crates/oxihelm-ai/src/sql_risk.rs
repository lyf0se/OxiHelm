//! SQL 三级风险静态评估（按驱动切换 `sqlparser` 方言 + 词法归一化防绕过）。
//!
//! 防御要点：
//! - 按连接驱动选择方言（MySQL / PostgreSQL / SQLite / SQL Server / ClickHouse，其余回落 Generic）；
//! - 轻量词法扫描跳过空白、注释与字符串字面量，并展开 `/*! ... */` 可执行注释，
//!   使 `pg_terminate_backend (`、`DROP/**/TABLE`、`DROP\nTABLE`、`DROP\tTABLE` 等绕过全部命中；
//! - 补齐高危函数（`lo_unlink` / `setval` / `dblink_exec` / `load_extension` 等）；
//! - 无法解析的方言 SQL 走词法高危关键词兜底，绝不盲目放行。

use oxihelm_types::{EnvironmentTag, RiskAssessment, RiskLevel};
use sqlparser::ast::Statement;
use sqlparser::dialect::{
    ClickHouseDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

use crate::{bump, finalize_assessment};

/// 高危函数（L2）：命中即升级为红灯红线拦截。
const L2_FUNCTIONS: &[(&str, &str, &str)] = &[
    (
        "pg_terminate_backend",
        "KILL_SESSION",
        "高危会话终止操作：pg_terminate_backend 将强制断开目标数据库连接并回滚未提交事务",
    ),
    (
        "lo_unlink",
        "LO_UNLINK",
        "高危大对象删除操作：lo_unlink 将永久删除数据库大对象（LOB）数据",
    ),
    (
        "dblink_exec",
        "DBLINK_EXEC",
        "高危远程执行操作：dblink_exec 将在外部数据库连接上执行任意 SQL",
    ),
    (
        "load_extension",
        "LOAD_EXTENSION",
        "高危扩展加载操作：load_extension 可加载本地动态库并导致任意代码执行",
    ),
    (
        "pg_execute_server_program",
        "SERVER_PROGRAM",
        "高危命令执行：pg_execute_server_program 可在数据库主机上执行系统程序",
    ),
    (
        "pg_file_write",
        "FILE_WRITE",
        "高危文件写入：pg_file_write 可向数据库主机文件系统写入任意文件",
    ),
    (
        "pg_ls_dir",
        "FILE_LIST",
        "敏感目录枚举：pg_ls_dir 可枚举数据库主机文件系统目录",
    ),
];

/// 高风险变更函数（L1）：命中至少升级为二次确认。
const L1_FUNCTIONS: &[(&str, &str, &str)] = &[
    (
        "pg_cancel_backend",
        "CANCEL_QUERY",
        "会话控制操作：pg_cancel_backend 将中断目标会话当前正在执行的查询",
    ),
    (
        "setval",
        "SETVAL",
        "序列状态变更：setval 将直接改写序列当前值，影响后续主键分配与业务语义",
    ),
    (
        "pg_read_file",
        "FILE_READ",
        "敏感文件读取：pg_read_file 可读取数据库主机文件系统内容",
    ),
    (
        "pg_read_binary_file",
        "FILE_READ",
        "敏感文件读取：pg_read_binary_file 可读取数据库主机文件系统内容",
    ),
    (
        "pg_reload_conf",
        "RELOAD_CONF",
        "配置重载：pg_reload_conf 将迫使数据库重新加载配置文件",
    ),
];

/// 无法解析时进行词法兜底的高危破坏关键词（L2）。
const UNPARSED_HAZARD_WORDS: &[&str] = &[
    "drop", "truncate", "alter", "grant", "revoke", "shutdown", "kill",
];

/// 归一化后的词法单元（注释与空白已剥离，标识符内容为小写）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum LexToken {
    Word(String),
    Punct(char),
    Literal,
}

/// 轻量 SQL 词法扫描器：仅用于风控关键词 / 函数调用识别，不承担语法解析职责。
struct LexScan {
    tokens: Vec<LexToken>,
    has_executable_comment: bool,
}

impl LexScan {
    fn new(sql: &str) -> Self {
        let chars: Vec<char> = sql.chars().collect();
        let len = chars.len();
        let mut tokens = Vec::new();
        let mut has_executable_comment = false;
        let mut i = 0usize;
        while i < len {
            let c = chars[i];
            if c.is_whitespace() {
                i += 1;
                continue;
            }
            // 行注释：-- 与 #
            if c == '-' && i + 1 < len && chars[i + 1] == '-' {
                while i < len && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            if c == '#' {
                while i < len && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            // 块注释；MySQL 可执行注释 `/*! ... */` 会被服务端执行，必须继续扫描其内容
            if c == '/' && i + 1 < len && chars[i + 1] == '*' {
                if i + 2 < len && chars[i + 2] == '!' {
                    has_executable_comment = true;
                    i += 3;
                    while i < len && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    continue;
                }
                i += 2;
                while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(len);
                continue;
            }
            // 单引号字符串 / 双引号与反引号标识符 / SQL Server 方括号标识符
            if c == '\'' {
                i += 1;
                while i < len {
                    if chars[i] == '\\' && i + 1 < len {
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
                tokens.push(LexToken::Word(word.to_lowercase()));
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
                tokens.push(LexToken::Word(word.to_lowercase()));
                continue;
            }
            // PostgreSQL 美元引号 $tag$ ... $tag$
            if c == '$' {
                if let Some(tag_len) = dollar_quote_tag_len(&chars[i..]) {
                    let tag: String = chars[i..i + tag_len].iter().collect();
                    i += tag_len;
                    let mut literal = String::new();
                    while i < len {
                        if chars[i..].starts_with(&tag.chars().collect::<Vec<_>>()) {
                            i += tag_len;
                            break;
                        }
                        literal.push(chars[i]);
                        i += 1;
                    }
                    let _ = literal;
                    tokens.push(LexToken::Literal);
                    continue;
                }
            }
            // 其他块注释结束残留 `*/`
            if c == '*' && i + 1 < len && chars[i + 1] == '/' {
                i += 2;
                continue;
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
            has_executable_comment,
        }
    }

    /// 是否出现指定函数调用（忽略空白/注释，允许 `schema.fn(` 前缀）。
    fn has_function_call(&self, name: &str) -> bool {
        self.tokens.windows(2).any(|w| {
            matches!(&w[0], LexToken::Word(word) if word == name)
                && matches!(w[1], LexToken::Punct('('))
        })
    }

    /// 是否存在完整词元匹配的关键词。
    fn has_word(&self, keyword: &str) -> bool {
        self.tokens
            .iter()
            .any(|t| matches!(t, LexToken::Word(word) if word == keyword))
    }

    /// 首个词元是否为指定关键词（用于 KILL / KILL QUERY 伪命令识别）。
    fn first_word(&self) -> Option<&str> {
        match self.tokens.first() {
            Some(LexToken::Word(word)) => Some(word.as_str()),
            _ => None,
        }
    }

    fn second_word(&self) -> Option<&str> {
        match self.tokens.get(1) {
            Some(LexToken::Word(word)) => Some(word.as_str()),
            _ => None,
        }
    }

    fn any_hazard_word(&self) -> Option<&'static str> {
        for kw in UNPARSED_HAZARD_WORDS {
            if self.has_word(kw) {
                return Some(*kw);
            }
        }
        None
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

/// 依据连接驱动名选择 `sqlparser` 方言。
fn sql_dialect(hint: Option<&str>) -> Box<dyn Dialect> {
    let normalized = hint
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .replace(['-', ' '], "_");
    match normalized.as_str() {
        "mysql" | "mariadb" => Box::new(MySqlDialect {}),
        "postgres" | "postgresql" | "pg" | "pgsql" => Box::new(PostgreSqlDialect {}),
        "sqlite" | "sqlite3" => Box::new(SQLiteDialect {}),
        "sqlserver" | "mssql" | "sql_server" => Box::new(MsSqlDialect {}),
        "clickhouse" => Box::new(ClickHouseDialect {}),
        _ => Box::new(GenericDialect {}),
    }
}

/// 评估单条或多条 SQL 语句风险。
pub(crate) fn assess_sql(
    sql: &str,
    env: EnvironmentTag,
    target_name: &str,
    dialect_hint: Option<&str>,
) -> RiskAssessment {
    let scan = LexScan::new(sql);
    let dialect = sql_dialect(dialect_hint);
    let parsed = Parser::parse_sql(dialect.as_ref(), sql);

    let mut level = RiskLevel::L0ReadOnly;
    let mut reasons = Vec::new();
    let mut actions = Vec::new();

    // 1. 词法级高危函数识别：不依赖 AST 是否解析成功，空格/注释/换行均无法绕过
    let mut matched_function = false;
    for (name, action, reason) in L2_FUNCTIONS {
        if scan.has_function_call(name) {
            matched_function = true;
            actions.push((*action).to_string());
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push((*reason).to_string());
        }
    }
    for (name, action, reason) in L1_FUNCTIONS {
        if scan.has_function_call(name) {
            matched_function = true;
            if !actions.iter().any(|a| a == action) {
                actions.push((*action).to_string());
            }
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push((*reason).to_string());
        }
    }

    // 2. MySQL 可执行注释 `/*! ... */` 内夹带高危关键词：无论 AST 是否识别都按 L2 拦截
    if scan.has_executable_comment {
        if let Some(kw) = scan.any_hazard_word() {
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push(format!(
                "MySQL 可执行注释 `/*! ... */` 内检测到高危破坏性关键词（{}）",
                kw.to_uppercase()
            ));
        }
    }

    match parsed {
        Ok(statements) if !statements.is_empty() => {
            if statements.len() > 1 {
                reasons.push(format!(
                    "检测到批量多语句执行（共 {} 条），系统将按最高风险语句定级",
                    statements.len()
                ));
            }
            for stmt in statements {
                match stmt {
                    Statement::Query(_) => {
                        if !matched_function {
                            actions.push("SELECT".to_string());
                        }
                    }
                    Statement::Explain { .. } | Statement::ExplainTable { .. } => {
                        actions.push("EXPLAIN".to_string());
                    }
                    Statement::ShowTables { .. }
                    | Statement::ShowColumns { .. }
                    | Statement::ShowDatabases { .. }
                    | Statement::ShowCreate { .. }
                    | Statement::ShowVariable { .. }
                    | Statement::ShowVariables { .. }
                    | Statement::ShowStatus { .. }
                    | Statement::ShowCollation { .. }
                    | Statement::ShowFunctions { .. } => {
                        actions.push("SHOW".to_string());
                    }
                    Statement::Insert(_) => {
                        actions.push("INSERT".to_string());
                        bump(&mut level, RiskLevel::L1WriteChange);
                        reasons.push("包含数据新增操作（INSERT），将写入目标表".to_string());
                    }
                    Statement::Update { selection, .. } => {
                        actions.push("UPDATE".to_string());
                        if selection.is_none() {
                            bump(&mut level, RiskLevel::L2Destructive);
                            reasons.push(
                                "高危警告：UPDATE 语句缺少 WHERE 条件，可能篡改整张表数据！"
                                    .to_string(),
                            );
                        } else {
                            bump(&mut level, RiskLevel::L1WriteChange);
                            reasons.push("包含带条件的数据更新操作（UPDATE）".to_string());
                        }
                    }
                    Statement::Delete(del) => {
                        actions.push("DELETE".to_string());
                        if del.selection.is_none() {
                            bump(&mut level, RiskLevel::L2Destructive);
                            reasons.push(
                                "高危警告：DELETE 语句缺少 WHERE 条件，可能清空整张表数据！"
                                    .to_string(),
                            );
                        } else {
                            bump(&mut level, RiskLevel::L1WriteChange);
                            reasons.push("包含带条件的数据删除操作（DELETE）".to_string());
                        }
                    }
                    Statement::Drop { .. } => {
                        actions.push("DROP".to_string());
                        bump(&mut level, RiskLevel::L2Destructive);
                        reasons.push("高危破坏操作：DROP 将永久销毁库/表/对象结构".to_string());
                    }
                    Statement::Truncate { .. } => {
                        actions.push("TRUNCATE".to_string());
                        bump(&mut level, RiskLevel::L2Destructive);
                        reasons.push("高危破坏操作：TRUNCATE 将不可逆清空整表数据".to_string());
                    }
                    Statement::AlterTable { .. }
                    | Statement::AlterIndex { .. }
                    | Statement::AlterView { .. } => {
                        actions.push("ALTER".to_string());
                        bump(&mut level, RiskLevel::L2Destructive);
                        reasons.push("高危结构变更：ALTER 可能触发表锁或破坏现有兼容".to_string());
                    }
                    Statement::CreateTable(_)
                    | Statement::CreateIndex(_)
                    | Statement::CreateView { .. }
                    | Statement::CreateDatabase { .. } => {
                        actions.push("CREATE".to_string());
                        bump(&mut level, RiskLevel::L1WriteChange);
                        reasons.push("包含 DDL 对象创建操作（CREATE）".to_string());
                    }
                    Statement::Grant { .. } | Statement::Revoke { .. } => {
                        actions.push("PRIVILEGE".to_string());
                        bump(&mut level, RiskLevel::L2Destructive);
                        reasons.push("高危安全变更：涉及数据库权限授予或回收".to_string());
                    }
                    other_stmt => {
                        let stmt_upper = other_stmt.to_string().trim().to_uppercase();
                        if stmt_upper.starts_with("KILL QUERY ") {
                            actions.push("CANCEL_QUERY".to_string());
                            bump(&mut level, RiskLevel::L1WriteChange);
                            reasons.push(
                                "会话控制操作：KILL QUERY 将中断目标会话当前正在执行的查询"
                                    .to_string(),
                            );
                        } else if stmt_upper.starts_with("KILL ") {
                            actions.push("KILL_SESSION".to_string());
                            bump(&mut level, RiskLevel::L2Destructive);
                            reasons.push(
                                "高危会话终止操作：KILL 将强制断开目标数据库连接并回滚未提交事务"
                                    .to_string(),
                            );
                        } else {
                            actions.push("OTHER_SQL".to_string());
                            bump(&mut level, RiskLevel::L1WriteChange);
                            reasons.push("非只读 SQL 语句，按安全保守原则要求二次确认".to_string());
                        }
                    }
                }
            }
        }
        _ => {
            // 无法解析的方言 SQL 绝不盲目当成只读放行：使用词法结果识别 KILL 与高危关键词
            match scan.first_word() {
                Some("kill") if scan.second_word() == Some("query") => {
                    actions.push("CANCEL_QUERY".to_string());
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(
                        "会话控制操作：KILL QUERY 将中断目标会话当前正在执行的查询".to_string(),
                    );
                }
                Some("kill") => {
                    actions.push("KILL_SESSION".to_string());
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(
                        "高危会话终止操作：KILL 将强制断开目标数据库连接并回滚未提交事务"
                            .to_string(),
                    );
                }
                _ => {
                    if !matched_function {
                        actions.push("UNPARSED_SQL".to_string());
                    }
                    if let Some(kw) = scan.any_hazard_word() {
                        bump(&mut level, RiskLevel::L2Destructive);
                        reasons.push(format!(
                            "SQL 方言未能完全解析，但词法扫描检测到高危破坏性关键词（{}）",
                            kw.to_uppercase()
                        ));
                    } else {
                        bump(&mut level, RiskLevel::L1WriteChange);
                        reasons
                            .push("SQL 未能完全解析为标准只读 AST，保守要求二次确认".to_string());
                    }
                }
            }
        }
    }

    finalize_assessment(level, env, target_name, reasons, actions)
}
