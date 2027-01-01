//! SQL 三级风险静态评估（按驱动切换 `sqlparser` 方言 + 双语义词法归一化防绕过）。
//!
//! 防御要点：
//! - 递归检查 `Statement::Query` 内 CTE 与 `SetExpr::Update/Insert`，以及 `EXPLAIN ANALYZE` 内部语句；
//! - 同时按“标准 SQL”与“MySQL 反斜杠转义”两套词法语义扫描，规避 `'\\'`、`1--1` 解释差异绕过；
//! - 识别并复评 MySQL `/*! ... */` / MariaDB `/*M! ... */` 可执行注释内的真实语句；
//! - 词法归一化 SQL 二次 AST 解析，兜底注释/转义歧义下被解析器忽略的写操作；
//! - 无法解析的方言 SQL 走词法高危关键词与 KILL 伪命令兜底，绝不盲目放行。

use std::collections::HashSet;

use oxihelm_types::{EnvironmentTag, RiskAssessment, RiskLevel};
use sqlparser::ast::{SetExpr, Statement};
use sqlparser::dialect::{
    ClickHouseDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

use crate::finalize_assessment;
use crate::sql_lex::{LexOptions, LexScan};

/// 可执行注释递归复评的最大深度（防止恶意嵌套导致栈溢出）。
const MAX_RECURSION_DEPTH: usize = 4;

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

/// 风险评估累计结果。
struct Verdict {
    level: RiskLevel,
    reasons: Vec<String>,
    actions: Vec<String>,
}

impl Verdict {
    fn new() -> Self {
        Self {
            level: RiskLevel::L0ReadOnly,
            reasons: Vec::new(),
            actions: Vec::new(),
        }
    }

    fn bump(&mut self, level: RiskLevel) {
        if level > self.level {
            self.level = level;
        }
    }

    fn add_action(&mut self, action: &str) {
        if !self.actions.iter().any(|a| a == action) {
            self.actions.push(action.to_string());
        }
    }

    fn add_reason(&mut self, reason: impl Into<String>) {
        let reason = reason.into();
        if !self.reasons.contains(&reason) {
            self.reasons.push(reason);
        }
    }

    fn merge(&mut self, other: &Verdict) {
        self.bump(other.level);
        for reason in &other.reasons {
            self.add_reason(reason.clone());
        }
        for action in &other.actions {
            self.add_action(action);
        }
    }
}

/// 依据连接驱动名选择 `sqlparser` 方言。
pub(crate) fn sql_dialect(hint: Option<&str>) -> Box<dyn Dialect> {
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

/// 构造两套语义扫描：标准 SQL（反斜杠非转义、`#` 非注释）与 MySQL 兼容语义。
fn scan_variants(sql: &str) -> [LexScan; 2] {
    [
        LexScan::new(
            sql,
            LexOptions {
                backslash_escapes: false,
                hash_line_comment: false,
            },
        ),
        LexScan::new(
            sql,
            LexOptions {
                backslash_escapes: true,
                hash_line_comment: true,
            },
        ),
    ]
}

/// 跨双语义扫描检测高危函数调用。
fn detect_functions(scans: &[LexScan; 2], verdict: &mut Verdict) -> bool {
    let mut matched = false;
    for (name, action, reason) in L2_FUNCTIONS {
        if scans.iter().any(|scan| scan.has_function_call(name)) {
            matched = true;
            verdict.add_action(action);
            verdict.bump(RiskLevel::L2Destructive);
            verdict.add_reason(*reason);
        }
    }
    for (name, action, reason) in L1_FUNCTIONS {
        if scans.iter().any(|scan| scan.has_function_call(name)) {
            matched = true;
            verdict.add_action(action);
            verdict.bump(RiskLevel::L1WriteChange);
            verdict.add_reason(*reason);
        }
    }
    matched
}

/// 评估 SQL 风险（含递归复评可执行注释）。
fn assess_inner(sql: &str, dialect_hint: Option<&str>, depth: usize) -> Verdict {
    let scans = scan_variants(sql);
    let mut verdict = Verdict::new();
    let matched_function = detect_functions(&scans, &mut verdict);

    // 1. 可执行注释（MySQL /*! ... */ 与 MariaDB /*M! ... */）内部语句按真实执行语义复评
    if depth < MAX_RECURSION_DEPTH {
        let mut seen: HashSet<String> = HashSet::new();
        for scan in &scans {
            for fragment in &scan.executable_fragments {
                if !seen.insert(fragment.clone()) {
                    continue;
                }
                let sub = assess_inner(fragment, dialect_hint, depth + 1);
                if sub.level != RiskLevel::L0ReadOnly {
                    verdict.add_reason(
                        "MySQL/MariaDB 可执行注释 `/*! ... */` 内检测到高风险语句，已按实际执行语义定级",
                    );
                    verdict.merge(&sub);
                }
            }
        }
    }

    let dialect = sql_dialect(dialect_hint);
    let raw_parsed = Parser::parse_sql(dialect.as_ref(), sql);
    let raw_ok = matches!(&raw_parsed, Ok(stmts) if !stmts.is_empty());
    if let Ok(statements) = &raw_parsed {
        if !statements.is_empty() {
            classify_statements(
                statements,
                &mut verdict,
                matched_function,
                dialect_hint,
                depth,
                true,
            );
        }
    }

    // 2. 词法归一化后的二次 AST 解析：兜底注释/转义歧义下被解析器忽略的写操作
    //    （不再对完整词法流无条件匹配关键词，避免误杀 `SELECT drop FROM users` 等合法标识符）
    let normalized = scans[0].to_normalized_sql();
    if !normalized.is_empty() {
        if let Ok(statements) = Parser::parse_sql(dialect.as_ref(), &normalized) {
            if !statements.is_empty() {
                classify_statements(
                    &statements,
                    &mut verdict,
                    matched_function,
                    dialect_hint,
                    depth,
                    !raw_ok,
                );
            }
        }
    }

    // 3. 原始 SQL 无法解析时走 KILL / 高危关键词保守兜底
    if !raw_ok {
        classify_unparsed(&scans[0], &mut verdict, matched_function);
    }
    verdict
}

fn classify_statements(
    statements: &[Statement],
    verdict: &mut Verdict,
    matched_function: bool,
    dialect_hint: Option<&str>,
    depth: usize,
    note_multi: bool,
) {
    if note_multi && statements.len() > 1 {
        verdict.add_reason(format!(
            "检测到批量多语句执行（共 {} 条），系统将按最高风险语句定级",
            statements.len()
        ));
    }
    for stmt in statements {
        classify_statement(stmt, verdict, matched_function, dialect_hint, depth);
    }
}

fn classify_statement(
    stmt: &Statement,
    verdict: &mut Verdict,
    matched_function: bool,
    dialect_hint: Option<&str>,
    depth: usize,
) {
    match stmt {
        Statement::Query(query) => {
            classify_query(query, verdict, matched_function, dialect_hint, depth);
        }
        Statement::Explain {
            analyze,
            statement,
            options,
            ..
        } => {
            verdict.add_action("EXPLAIN");
            if explain_analyze_enabled(*analyze, options) {
                verdict.add_reason("EXPLAIN ANALYZE 会真实执行内部语句，按内部语句风险定级");
                classify_statement(statement, verdict, matched_function, dialect_hint, depth);
            }
        }
        Statement::ExplainTable { .. } => verdict.add_action("EXPLAIN"),
        Statement::ShowTables { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowVariable { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowCollation { .. }
        | Statement::ShowFunctions { .. } => verdict.add_action("SHOW"),
        Statement::Insert(_) => {
            verdict.add_action("INSERT");
            verdict.bump(RiskLevel::L1WriteChange);
            verdict.add_reason("包含数据新增操作（INSERT），将写入目标表");
        }
        Statement::Update { selection, .. } => {
            verdict.add_action("UPDATE");
            if selection.is_none() {
                verdict.bump(RiskLevel::L2Destructive);
                verdict.add_reason("高危警告：UPDATE 语句缺少 WHERE 条件，可能篡改整张表数据！");
            } else {
                verdict.bump(RiskLevel::L1WriteChange);
                verdict.add_reason("包含带条件的数据更新操作（UPDATE）");
            }
        }
        Statement::Delete(del) => {
            verdict.add_action("DELETE");
            if del.selection.is_none() {
                verdict.bump(RiskLevel::L2Destructive);
                verdict.add_reason("高危警告：DELETE 语句缺少 WHERE 条件，可能清空整张表数据！");
            } else {
                verdict.bump(RiskLevel::L1WriteChange);
                verdict.add_reason("包含带条件的数据删除操作（DELETE）");
            }
        }
        Statement::Drop { .. } => {
            verdict.add_action("DROP");
            verdict.bump(RiskLevel::L2Destructive);
            verdict.add_reason("高危破坏操作：DROP 将永久销毁库/表/对象结构");
        }
        Statement::Truncate { .. } => {
            verdict.add_action("TRUNCATE");
            verdict.bump(RiskLevel::L2Destructive);
            verdict.add_reason("高危破坏操作：TRUNCATE 将不可逆清空整表数据");
        }
        Statement::AlterTable { .. }
        | Statement::AlterIndex { .. }
        | Statement::AlterView { .. } => {
            verdict.add_action("ALTER");
            verdict.bump(RiskLevel::L2Destructive);
            verdict.add_reason("高危结构变更：ALTER 可能触发表锁或破坏现有兼容");
        }
        Statement::CreateTable(_)
        | Statement::CreateIndex(_)
        | Statement::CreateView { .. }
        | Statement::CreateDatabase { .. } => {
            verdict.add_action("CREATE");
            verdict.bump(RiskLevel::L1WriteChange);
            verdict.add_reason("包含 DDL 对象创建操作（CREATE）");
        }
        Statement::Grant { .. } | Statement::Revoke { .. } => {
            verdict.add_action("PRIVILEGE");
            verdict.bump(RiskLevel::L2Destructive);
            verdict.add_reason("高危安全变更：涉及数据库权限授予或回收");
        }
        other_stmt => {
            let stmt_upper = other_stmt.to_string().trim().to_uppercase();
            if stmt_upper.starts_with("KILL QUERY ") {
                verdict.add_action("CANCEL_QUERY");
                verdict.bump(RiskLevel::L1WriteChange);
                verdict.add_reason("会话控制操作：KILL QUERY 将中断目标会话当前正在执行的查询");
            } else if stmt_upper.starts_with("KILL ") {
                verdict.add_action("KILL_SESSION");
                verdict.bump(RiskLevel::L2Destructive);
                verdict
                    .add_reason("高危会话终止操作：KILL 将强制断开目标数据库连接并回滚未提交事务");
            } else {
                verdict.add_action("OTHER_SQL");
                verdict.bump(RiskLevel::L1WriteChange);
                verdict.add_reason("非只读 SQL 语句，按安全保守原则要求二次确认");
            }
        }
    }
}

/// 判定 `EXPLAIN` 是否实际执行内部语句：支持 `EXPLAIN ANALYZE ...` 与
/// PostgreSQL 括号形式 `EXPLAIN (ANALYZE true/1/on) ...` / `EXPLAIN (ANALYZE) ...`。
fn explain_analyze_enabled(
    analyze: bool,
    options: &Option<Vec<sqlparser::ast::UtilityOption>>,
) -> bool {
    if analyze {
        return true;
    }
    options.as_ref().is_some_and(|opts| {
        opts.iter().any(|opt| {
            opt.name.value.eq_ignore_ascii_case("analyze") && utility_arg_truthy(opt.arg.as_ref())
        })
    })
}

/// 按 PostgreSQL 布尔解析规则（`parse_bool_with_len`）解析文本：
/// 接受 `true/false`、`yes/no`、`on/off` 及其**唯一前缀**（如 `t`/`tr`/`tru`/`y`/`ye`/`f`/`fa`/`fals`/`of`），
/// 并接受 `1`/`0`；歧义前缀（如 `o`）与未识别文本返回 `None`。
fn parse_pg_bool(raw: &str) -> Option<bool> {
    let token = raw.trim().to_ascii_lowercase();
    if token.is_empty() {
        return None;
    }
    if token == "1" {
        return Some(true);
    }
    if token == "0" {
        return Some(false);
    }
    if "true".starts_with(&token) {
        return Some(true);
    }
    if "false".starts_with(&token) {
        return Some(false);
    }
    if "yes".starts_with(&token) {
        return Some(true);
    }
    if "no".starts_with(&token) {
        return Some(false);
    }
    if token == "on" {
        return Some(true);
    }
    // `o` 同时是 on/off 的前缀，PostgreSQL 视为歧义；`of`/`off` 为唯一 false 前缀
    if token.len() >= 2 && "off".starts_with(&token) {
        return Some(false);
    }
    None
}

/// 解析 PostgreSQL EXPLAIN 布尔选项：仅按真实规则判定为真值时才视为实际执行 ANALYZE，
/// 假值与未识别参数不误报（归一化 AST 中字符串字面量统一为 `'x'`，解析失败即 false）。
pub(crate) fn utility_arg_truthy(arg: Option<&sqlparser::ast::Expr>) -> bool {
    use sqlparser::ast::{Expr, Value};
    match arg {
        None => true,
        Some(Expr::Value(value)) => match value {
            Value::Boolean(flag) => *flag,
            Value::Number(n, _) => parse_pg_bool(n).unwrap_or(false),
            Value::SingleQuotedString(s) | Value::DoubleQuotedString(s) => {
                parse_pg_bool(s).unwrap_or(false)
            }
            _ => false,
        },
        Some(Expr::Identifier(ident)) => parse_pg_bool(&ident.value).unwrap_or(false),
        // 无法识别的选项参数（如函数调用/复合标识符）不会被解析为合法 ANALYZE 开关
        Some(_) => false,
    }
}

/// 递归检查查询体内的 CTE 与写操作（`WITH ... UPDATE/INSERT` 等）。
fn classify_query(
    query: &sqlparser::ast::Query,
    verdict: &mut Verdict,
    matched_function: bool,
    dialect_hint: Option<&str>,
    depth: usize,
) {
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            classify_query(&cte.query, verdict, matched_function, dialect_hint, depth);
        }
    }
    classify_set_expr(&query.body, verdict, matched_function, dialect_hint, depth);
}

fn classify_set_expr(
    body: &SetExpr,
    verdict: &mut Verdict,
    matched_function: bool,
    dialect_hint: Option<&str>,
    depth: usize,
) {
    match body {
        SetExpr::Select(_) | SetExpr::Values(_) | SetExpr::Table(_) => {
            if !matched_function {
                verdict.add_action("SELECT");
            }
        }
        SetExpr::Query(inner) => {
            classify_query(inner, verdict, matched_function, dialect_hint, depth);
        }
        SetExpr::SetOperation { left, right, .. } => {
            classify_set_expr(left, verdict, matched_function, dialect_hint, depth);
            classify_set_expr(right, verdict, matched_function, dialect_hint, depth);
        }
        SetExpr::Insert(stmt) | SetExpr::Update(stmt) => {
            classify_statement(stmt, verdict, matched_function, dialect_hint, depth);
        }
    }
}

/// 原始 SQL 解析失败时的保守兜底。
fn classify_unparsed(scan: &LexScan, verdict: &mut Verdict, matched_function: bool) {
    let first = scan.first_word();
    if first == Some("kill") && scan.second_word() == Some("query") {
        verdict.add_action("CANCEL_QUERY");
        verdict.bump(RiskLevel::L1WriteChange);
        verdict.add_reason("会话控制操作：KILL QUERY 将中断目标会话当前正在执行的查询");
        return;
    }
    if first == Some("kill") || scan.any_kill_word() {
        verdict.add_action("KILL_SESSION");
        verdict.bump(RiskLevel::L2Destructive);
        verdict.add_reason("高危会话终止操作：KILL 将强制断开目标数据库连接并回滚未提交事务");
        return;
    }
    if let Some(kw) = scan.any_hazard_word() {
        verdict.bump(RiskLevel::L2Destructive);
        verdict.add_reason(format!(
            "SQL 方言未能完全解析，但词法扫描检测到高危破坏性关键词（{}）",
            kw.to_uppercase()
        ));
        return;
    }
    if !matched_function {
        verdict.add_action("UNPARSED_SQL");
    }
    verdict.bump(RiskLevel::L1WriteChange);
    verdict.add_reason("SQL 未能完全解析为标准只读 AST，保守要求二次确认");
}

/// 评估单条或多条 SQL 语句风险。
pub(crate) fn assess_sql(
    sql: &str,
    env: EnvironmentTag,
    target_name: &str,
    dialect_hint: Option<&str>,
) -> RiskAssessment {
    let verdict = assess_inner(sql, dialect_hint, 0);
    finalize_assessment(
        verdict.level,
        env,
        target_name,
        verdict.reasons,
        verdict.actions,
    )
}
