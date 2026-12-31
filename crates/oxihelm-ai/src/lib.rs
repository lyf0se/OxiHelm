//! OxiHelm AI 安全风控解析与代理引擎。
//!
//! 任何由 AI 生成或待执行的 SQL、Shell、Redis、HTTP 操作在触达目标服务器前，
//! 均须经过本模块的三级静态风险评估（L0 只读 / L1 变更二次确认 / L2 高危红线拦截）。

pub mod client;

pub use client::{
    chat_completion, chat_completion_stream, extract_suggested_actions, generate_ai_test_cases,
    test_provider_connection,
};

use oxihelm_types::{ActionDomain, EnvironmentTag, RiskAssessInput, RiskAssessment, RiskLevel};
use sqlparser::ast::Statement;
use sqlparser::dialect::GenericDialect;
use sqlparser::parser::Parser;

/// 对任意待执行命令进行本地离线安全风险评估。
pub fn assess_command_risk(input: &RiskAssessInput) -> RiskAssessment {
    let command = input.command.trim();
    if command.is_empty() {
        return RiskAssessment {
            level: RiskLevel::L0ReadOnly,
            summary: "空命令（无需执行）".to_string(),
            reasons: vec!["输入内容为空".to_string()],
            requires_confirmation: false,
            required_confirm_phrase: None,
            detected_actions: vec![],
        };
    }

    match input.domain {
        ActionDomain::Sql => assess_sql(command, input.env, &input.target_name),
        ActionDomain::Shell => assess_shell(command, input.env, &input.target_name),
        ActionDomain::Redis => assess_redis(command, input.env, &input.target_name),
        ActionDomain::Http => assess_http(command, input.env, &input.target_name),
    }
}

/// 基于 `sqlparser` 语法树精准评估单条或多条 SQL 语句风险。
fn assess_sql(sql: &str, env: EnvironmentTag, target_name: &str) -> RiskAssessment {
    let dialect = GenericDialect {};
    let parsed = Parser::parse_sql(&dialect, sql);

    let mut level = RiskLevel::L0ReadOnly;
    let mut reasons = Vec::new();
    let mut actions = Vec::new();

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
                    Statement::Query(ref q) => {
                        let q_lower = q.to_string().to_lowercase();
                        if q_lower.contains("pg_terminate_backend(") {
                            actions.push("KILL_SESSION".to_string());
                            bump(&mut level, RiskLevel::L2Destructive);
                            reasons.push(
                                "高危会话终止操作：pg_terminate_backend 将强制断开目标数据库连接并回滚未提交事务"
                                    .to_string(),
                            );
                        } else if q_lower.contains("pg_cancel_backend(") {
                            actions.push("CANCEL_QUERY".to_string());
                            bump(&mut level, RiskLevel::L1WriteChange);
                            reasons.push(
                                "会话控制操作：pg_cancel_backend 将中断目标会话当前正在执行的查询"
                                    .to_string(),
                            );
                        } else {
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
            // 无法解析的方言 SQL 绝不盲目当成只读放行
            let upper = sql.trim().to_uppercase();
            if upper.starts_with("KILL QUERY ") {
                actions.push("CANCEL_QUERY".to_string());
                bump(&mut level, RiskLevel::L1WriteChange);
                reasons.push(
                    "会话控制操作：KILL QUERY 将中断目标会话当前正在执行的查询".to_string(),
                );
            } else if upper.starts_with("KILL ") {
                actions.push("KILL_SESSION".to_string());
                bump(&mut level, RiskLevel::L2Destructive);
                reasons.push(
                    "高危会话终止操作：KILL 将强制断开目标数据库连接并回滚未提交事务".to_string(),
                );
            } else {
                actions.push("UNPARSED_SQL".to_string());
                if ["DROP ", "TRUNCATE ", "ALTER ", "GRANT ", "REVOKE "]
                    .iter()
                    .any(|kw| upper.contains(kw))
                {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push("SQL 方言未能完全解析，但检测到高危破坏性关键词".to_string());
                } else {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push("SQL 未能完全解析为标准只读 AST，保守要求二次确认".to_string());
                }
            }
        }
    }

    finalize_assessment(level, env, target_name, reasons, actions)
}

/// 评估 Shell 终端命令风险。
fn assess_shell(cmd: &str, env: EnvironmentTag, target_name: &str) -> RiskAssessment {
    let lower = cmd.to_lowercase();
    let mut level = RiskLevel::L0ReadOnly;
    let mut reasons = Vec::new();
    let mut actions = Vec::new();

    // 1. 优先拦截常见致命与提权/下载执行模式
    let l2_patterns = [
        ("rm ", "删除文件/目录操作（rm）"),
        ("mkfs", "格式化磁盘操作（mkfs）"),
        ("dd ", "底层块设备写入（dd）"),
        ("shutdown", "关机指令"),
        ("reboot", "重启服务器指令"),
        ("poweroff", "强制断电指令"),
        ("init 0", "关机指令"),
        ("kill -9", "强制杀死进程"),
        ("pkill", "批量终止进程"),
        ("killall", "批量终止进程"),
        ("iptables", "修改防火墙规则"),
        ("userdel", "删除系统用户"),
        ("passwd", "修改系统密码"),
        ("chmod 777", "过度放开文件权限"),
        ("docker rm", "删除 Docker 容器"),
        ("docker rmi", "删除 Docker 镜像"),
        ("runtime delete", "删除本地托管服务配置并终止进程"),
        (
            "vault import replace",
            "覆盖恢复加密保险库（将清空现有本地连接、请求、AI 与 2FA 记录）",
        ),
        ("| sh", "远程脚本管道直接执行"),
        ("| bash", "远程脚本管道直接执行"),
    ];
    for (pat, desc) in l2_patterns {
        if lower.contains(pat) {
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push(format!("高危命令拦截：{desc}"));
            actions.push(pat.trim().to_string());
        }
    }

    // 2. 检测输出重定向覆写文件
    if cmd.contains('>') {
        bump(&mut level, RiskLevel::L1WriteChange);
        reasons.push("检测到输出重定向符号（>），可能覆写或追加本地/远端文件".to_string());
        actions.push("REDIRECT".to_string());
    }

    // 3. 拆分常见连接符并逐段比对只读白名单
    let read_only_bins = [
        "ls",
        "ll",
        "pwd",
        "whoami",
        "id",
        "uname",
        "uptime",
        "df",
        "du",
        "free",
        "ps",
        "cat",
        "head",
        "tail",
        "grep",
        "egrep",
        "rg",
        "find",
        "wc",
        "ss",
        "netstat",
        "ip",
        "ifconfig",
        "ping",
        "dig",
        "nslookup",
        "stat",
        "file",
        "env",
        "printenv",
        "which",
        "echo",
        "date",
        "hostname",
        "journalctl",
        "awk",
        "sed",
        "sort",
        "uniq",
        "cut",
        "tr",
    ];

    for segment in cmd.split([';', '|', '&']) {
        let seg = segment.trim();
        if seg.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = seg.split_whitespace().collect();
        let Some(first) = tokens.first() else {
            continue;
        };
        let bin = first.to_lowercase();
        actions.push(bin.clone());

        if bin == "sudo" {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push("命令包含提权前缀（sudo），需人工核对实际执行动作".to_string());
            continue;
        }

        // 特别放行常见的安全只读复合子命令
        let is_safe_sub = (bin == "docker"
            && matches!(
                tokens.get(1).copied(),
                Some("ps" | "images" | "logs" | "inspect" | "stats" | "version" | "info")
            ))
            || (bin == "systemctl"
                && matches!(tokens.get(1).copied(), Some("status" | "list-units")))
            || (bin == "git"
                && matches!(
                    tokens.get(1).copied(),
                    Some("status" | "log" | "diff" | "branch")
                ));

        if is_safe_sub {
            continue;
        }

        // sed -i 会原地改文件，降级为变更操作
        if bin == "sed" && tokens.iter().any(|t| t.starts_with("-i")) {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push("检测到 sed -i 原地文件修改操作".to_string());
            continue;
        }

        if !read_only_bins.contains(&bin.as_str()) {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push(format!("命令 `{bin}` 不在纯只读白名单内，需二次确认后执行"));
        }
    }

    finalize_assessment(level, env, target_name, reasons, actions)
}

/// 评估单条或多条 Redis 命令风险（逐行解析并按最高风险定级，杜绝多行夹带高危指令绕过）。
fn assess_redis(cmd: &str, env: EnvironmentTag, target_name: &str) -> RiskAssessment {
    let lines: Vec<&str> = cmd
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("//"))
        .collect();

    if lines.is_empty() {
        return finalize_assessment(RiskLevel::L0ReadOnly, env, target_name, vec![], vec![]);
    }

    let read_only = [
        "GET",
        "MGET",
        "GETRANGE",
        "HGET",
        "HMGET",
        "HGETALL",
        "HLEN",
        "HKEYS",
        "HVALS",
        "HEXISTS",
        "LRANGE",
        "LLEN",
        "LINDEX",
        "SMEMBERS",
        "SCARD",
        "SISMEMBER",
        "ZRANGE",
        "ZREVRANGE",
        "ZCARD",
        "ZCOUNT",
        "ZSCORE",
        "TTL",
        "PTTL",
        "TYPE",
        "EXISTS",
        "SCAN",
        "HSCAN",
        "SSCAN",
        "ZSCAN",
        "DBSIZE",
        "INFO",
        "PING",
        "TIME",
        "ECHO",
        "ROLE",
        "LASTSAVE",
        "STRLEN",
    ];
    let destructive = [
        "FLUSHDB",
        "FLUSHALL",
        "SHUTDOWN",
        "DEBUG",
        "SLAVEOF",
        "REPLICAOF",
    ];

    let mut level = RiskLevel::L0ReadOnly;
    let mut reasons = Vec::new();
    let mut actions = Vec::new();

    if lines.len() > 1 {
        reasons.push(format!(
            "检测到批量多条 Redis 命令（共 {} 条），系统将按最高风险命令定级",
            lines.len()
        ));
    }

    for line in lines {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let op = tokens.first().map(|s| s.to_uppercase()).unwrap_or_default();
        let subop = tokens.get(1).map(|s| s.to_uppercase()).unwrap_or_default();
        let subop2 = tokens.get(2).map(|s| s.to_uppercase()).unwrap_or_default();
        if op.is_empty() {
            continue;
        }
        actions.push(op.clone());

        if destructive.contains(&op.as_str()) {
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push(format!("高危 Redis 管理/清库指令：{op}"));
            continue;
        }

        match op.as_str() {
            "CONFIG" => {
                if subop != "GET" {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(format!(
                        "高危 Redis 配置修改指令：CONFIG {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "ACL" => {
                if matches!(
                    subop.as_str(),
                    "WHOAMI" | "LIST" | "USERS" | "CAT" | "GETUSER"
                ) || (subop == "LOG" && subop2 != "RESET")
                {
                    // 只读权限查询放行
                } else if matches!(subop.as_str(), "SETUSER" | "DELUSER" | "LOAD" | "SAVE") {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(format!("高危 Redis 权限变更指令：ACL {subop}"));
                } else {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis ACL 子命令可能改变审计状态：ACL {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "COMMAND" => {
                if !subop.is_empty()
                    && !matches!(
                        subop.as_str(),
                        "COUNT" | "INFO" | "LIST" | "DOCS" | "GETKEYS" | "GETKEYSANDFLAGS"
                    )
                {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis COMMAND 子命令未在只读白名单：COMMAND {subop}"
                    ));
                }
            }
            "CLUSTER" => {
                if !matches!(
                    subop.as_str(),
                    "INFO" | "NODES" | "SLOTS" | "SHARDS" | "MYID" | "COUNTKEYSINSLOT" | "LINKS"
                ) {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(format!(
                        "高危 Redis 集群变更指令：CLUSTER {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "PUBSUB" => {
                if !matches!(
                    subop.as_str(),
                    "CHANNELS" | "NUMSUB" | "NUMPAT" | "SHARDCHANNELS" | "SHARDNUMSUB"
                ) {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis PUBSUB 子命令未在只读白名单：PUBSUB {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "KEYS" => {
                bump(
                    &mut level,
                    if env.is_production() {
                        RiskLevel::L2Destructive
                    } else {
                        RiskLevel::L1WriteChange
                    },
                );
                reasons.push("KEYS 命令可能阻塞 Redis 主线程，建议改用 SCAN 游标扫描".to_string());
            }
            "MEMORY" => {
                if !matches!(
                    subop.as_str(),
                    "DOCTOR" | "STATS" | "USAGE" | "MALLOC-STATS"
                ) {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis MEMORY 子命令可能改变运行时状态：MEMORY {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "SLOWLOG" => {
                if !matches!(subop.as_str(), "GET" | "LEN") {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis SLOWLOG 子命令可能重置日志状态：SLOWLOG {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "LATENCY" => {
                if !matches!(subop.as_str(), "LATEST" | "HISTORY" | "DOCTOR" | "GRAPH") {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis LATENCY 子命令可能重置延迟统计：LATENCY {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            "CLIENT" => {
                if matches!(subop.as_str(), "KILL" | "PAUSE") {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(format!("高危 Redis 客户端控制指令：CLIENT {subop}"));
                } else if !matches!(subop.as_str(), "LIST" | "INFO" | "ID" | "GETNAME") {
                    bump(&mut level, RiskLevel::L1WriteChange);
                    reasons.push(format!(
                        "Redis CLIENT 子命令可能改变连接状态：CLIENT {}",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
            _ if !read_only.contains(&op.as_str()) => {
                bump(&mut level, RiskLevel::L1WriteChange);
                reasons.push(format!("Redis 写入或状态变更命令：{op}"));
            }
            _ => {}
        }
    }

    finalize_assessment(level, env, target_name, reasons, actions)
}

/// 评估 HTTP 请求方法或高并发压测风险。
fn assess_http(cmd: &str, env: EnvironmentTag, target_name: &str) -> RiskAssessment {
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    let first = tokens
        .first()
        .map(|s| s.to_uppercase())
        .unwrap_or_else(|| "GET".to_string());

    // 并发压测伪命令协议：LOADTEST <METHOD> VU=<N> <URL>
    if first == "LOADTEST" {
        let http_method = tokens
            .get(1)
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "GET".to_string());
        let concurrency = tokens
            .iter()
            .find_map(|tok| {
                let upper = tok.to_uppercase();
                upper
                    .strip_prefix("VU=")
                    .and_then(|num| num.parse::<u32>().ok())
            })
            .unwrap_or(1);

        let mut level = RiskLevel::L1WriteChange;
        let mut reasons = vec![format!(
            "高并发接口压测（{concurrency} 并发 {http_method}）会产生突发流量冲击，至少需要二次确认"
        )];
        let actions = vec!["LOADTEST".to_string(), http_method.clone()];

        if concurrency >= 50 {
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push(format!(
                "并发数 {concurrency} >= 50 触发高并发压测红线，必须输入目标名称口令解锁"
            ));
        }

        let is_readonly = matches!(http_method.as_str(), "GET" | "HEAD" | "OPTIONS");
        if !is_readonly && concurrency >= 20 {
            bump(&mut level, RiskLevel::L2Destructive);
            reasons.push(format!(
                "非只读方法 {http_method} 在中高并发（{concurrency} >= 20）下可能产生大量数据写入或破坏"
            ));
        }

        return finalize_assessment(level, env, target_name, reasons, actions);
    }

    // 自动化测试套件伪命令协议：TESTSUITE <READONLY|WRITE> CASES=<N> <FIRST_URL>
    if first == "TESTSUITE" {
        let mode_tok = tokens
            .get(1)
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "READONLY".to_string());
        let mut level = RiskLevel::L0ReadOnly;
        let mut reasons = Vec::new();
        let actions = vec!["TESTSUITE".to_string(), mode_tok.clone()];

        if mode_tok == "WRITE" {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push("批量自动化用例包含非只读写入接口，需二次确认".to_string());
        }
        if env.is_production() {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push("禁止在生产环境（PROD）未授权直接运行批量自动化测试套件".to_string());
        }

        return finalize_assessment(level, env, target_name, reasons, actions);
    }

    let method = first;
    let mut level = RiskLevel::L0ReadOnly;
    let mut reasons = Vec::new();
    let actions = vec![method.clone()];

    match method.as_str() {
        "GET" | "HEAD" | "OPTIONS" => {}
        "DELETE" => {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push("HTTP DELETE 请求可能删除远端业务资源".to_string());
        }
        _ => {
            bump(&mut level, RiskLevel::L1WriteChange);
            reasons.push(format!("HTTP {method} 请求可能触发服务端写入或副作用"));
        }
    }

    finalize_assessment(level, env, target_name, reasons, actions)
}

/// 统一执行生产环境红线升级，并组装前端确认策略。
fn finalize_assessment(
    mut level: RiskLevel,
    env: EnvironmentTag,
    target_name: &str,
    mut reasons: Vec<String>,
    mut actions: Vec<String>,
) -> RiskAssessment {
    actions.dedup();

    // 生产环境红线：任何 L1 写操作一律升级为 L2 高危确认
    if env.is_production() && level >= RiskLevel::L1WriteChange {
        level = RiskLevel::L2Destructive;
        reasons
            .push("生产环境（PROD）红线保护已激活：所有变更操作必须手动输入确认口令".to_string());
    }

    if reasons.is_empty() {
        reasons.push("已通过本地静态解析，未检测到数据变更或破坏性指令".to_string());
    }

    let (summary, requires_confirmation, required_confirm_phrase) = match level {
        RiskLevel::L0ReadOnly => ("只读安全操作".to_string(), false, None),
        RiskLevel::L1WriteChange => ("数据变更操作（需二次确认）".to_string(), true, None),
        RiskLevel::L2Destructive => {
            let phrase = if target_name.trim().is_empty() {
                "CONFIRM".to_string()
            } else {
                target_name.trim().to_string()
            };
            ("高危破坏性操作（红线拦截）".to_string(), true, Some(phrase))
        }
    };

    RiskAssessment {
        level,
        summary,
        reasons,
        requires_confirmation,
        required_confirm_phrase,
        detected_actions: actions,
    }
}

fn bump(current: &mut RiskLevel, candidate: RiskLevel) {
    if candidate > *current {
        *current = candidate;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sql_readonly_vs_write_vs_destructive() {
        let r0 = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "SELECT id, username FROM users WHERE id = 1 LIMIT 20".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "local_mysql".to_string(),
        });
        assert_eq!(r0.level, RiskLevel::L0ReadOnly);
        assert!(!r0.requires_confirmation);

        let r1 = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "UPDATE users SET status = 1 WHERE id = 42".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "local_mysql".to_string(),
        });
        assert_eq!(r1.level, RiskLevel::L1WriteChange);
        assert!(r1.requires_confirmation);
        assert!(r1.required_confirm_phrase.is_none());

        // 无 WHERE 的 DELETE 直接判 L2
        let r2 = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "DELETE FROM users".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "local_mysql".to_string(),
        });
        assert_eq!(r2.level, RiskLevel::L2Destructive);
        assert_eq!(r2.required_confirm_phrase.as_deref(), Some("local_mysql"));

        // 多语句拼接注入必须被揪出
        let r_multi = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "SELECT 1; DROP TABLE orders;".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "orders_db".to_string(),
        });
        assert_eq!(r_multi.level, RiskLevel::L2Destructive);

        // 生产环境普通 UPDATE 自动升级 L2 红线保护
        let r_prod = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "UPDATE users SET username = 'mars666' WHERE id = 1".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "prod_orders".to_string(),
        });
        assert_eq!(r_prod.level, RiskLevel::L2Destructive);
        assert_eq!(
            r_prod.required_confirm_phrase.as_deref(),
            Some("prod_orders")
        );

        // 会话控制语句风控分级：KILL QUERY / pg_cancel_backend 至少 L1（PROD 升 L2），
        // KILL / pg_terminate_backend 直接 L2 高危确认，绝不可误判为只读 SELECT。
        let r_kill_q_dev = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "KILL QUERY 42".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "dev_mysql".to_string(),
        });
        assert_eq!(r_kill_q_dev.level, RiskLevel::L1WriteChange);
        assert!(r_kill_q_dev.requires_confirmation);

        let r_kill_conn_dev = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "KILL 42".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "dev_mysql".to_string(),
        });
        assert_eq!(r_kill_conn_dev.level, RiskLevel::L2Destructive);
        assert_eq!(
            r_kill_conn_dev.required_confirm_phrase.as_deref(),
            Some("dev_mysql")
        );

        let r_pg_cancel_prod = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "SELECT pg_cancel_backend(12345)".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "prod_pg".to_string(),
        });
        assert_eq!(r_pg_cancel_prod.level, RiskLevel::L2Destructive);
        assert_eq!(
            r_pg_cancel_prod.required_confirm_phrase.as_deref(),
            Some("prod_pg")
        );

        let r_pg_term_dev = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Sql,
            command: "SELECT pg_terminate_backend(12345)".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "dev_pg".to_string(),
        });
        assert_eq!(r_pg_term_dev.level, RiskLevel::L2Destructive);
        assert!(r_pg_term_dev.requires_confirmation);
    }

    #[test]
    fn test_shell_and_redis_risk_guard() {
        let safe_sh = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "df -h && docker ps | head -n 20".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "prod-node-1".to_string(),
        });
        assert_eq!(safe_sh.level, RiskLevel::L0ReadOnly);

        let dangerous_sh = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "rm -rf /var/log/nginx".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "dev-node-1".to_string(),
        });
        assert_eq!(dangerous_sh.level, RiskLevel::L2Destructive);

        let prod_keys = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "KEYS session:*".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "prod-redis".to_string(),
        });
        assert_eq!(prod_keys.level, RiskLevel::L2Destructive);

        let docker_ps = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "docker ps".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "local-docker".to_string(),
        });
        assert_eq!(docker_ps.level, RiskLevel::L0ReadOnly);

        let docker_restart = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "docker restart mysql".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "mysql".to_string(),
        });
        assert_eq!(docker_restart.level, RiskLevel::L1WriteChange);

        let docker_rm = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "docker rm -f mysql".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "mysql".to_string(),
        });
        assert_eq!(docker_rm.level, RiskLevel::L2Destructive);

        let docker_rmi = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "docker rmi redis:8".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis:8".to_string(),
        });
        assert_eq!(docker_rmi.level, RiskLevel::L2Destructive);

        let rt_start = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "runtime start mock-svc".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "mock-svc".to_string(),
        });
        assert_eq!(rt_start.level, RiskLevel::L1WriteChange);

        let rt_stop = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "runtime stop mock-svc".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "mock-svc".to_string(),
        });
        assert_eq!(rt_stop.level, RiskLevel::L1WriteChange);

        let rt_del = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "runtime delete mock-svc".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "mock-svc".to_string(),
        });
        assert_eq!(rt_del.level, RiskLevel::L2Destructive);
        assert_eq!(rt_del.required_confirm_phrase.as_deref(), Some("mock-svc"));

        let vault_merge = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "vault import merge".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "REPLACE_VAULT".to_string(),
        });
        assert_eq!(vault_merge.level, RiskLevel::L1WriteChange);

        let vault_replace = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Shell,
            command: "vault import replace".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "REPLACE_VAULT".to_string(),
        });
        assert_eq!(vault_replace.level, RiskLevel::L2Destructive);
        assert_eq!(
            vault_replace.required_confirm_phrase.as_deref(),
            Some("REPLACE_VAULT")
        );
    }

    #[test]
    fn test_http_loadtest_risk_guard() {
        // DEV + GET + 低并发 -> 至少 L1 二次确认
        let low_get = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "LOADTEST GET VU=10 https://dev.example.com/health".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "健康检查".to_string(),
        });
        assert_eq!(low_get.level, RiskLevel::L1WriteChange);
        assert!(low_get.requires_confirmation);
        assert!(low_get.required_confirm_phrase.is_none());
        assert!(low_get.detected_actions.contains(&"LOADTEST".to_string()));
        assert!(low_get.detected_actions.contains(&"GET".to_string()));

        // DEV + GET + VU >= 50 -> 升级为 L2 红线确认
        let high_vu = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "LOADTEST GET VU=50 https://dev.example.com/health".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "健康检查".to_string(),
        });
        assert_eq!(high_vu.level, RiskLevel::L2Destructive);
        assert_eq!(high_vu.required_confirm_phrase.as_deref(), Some("健康检查"));

        // DEV + POST + VU >= 20 -> 非只读中高并发升级 L2
        let mid_post = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "LOADTEST POST VU=20 https://dev.example.com/orders".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "创建订单".to_string(),
        });
        assert_eq!(mid_post.level, RiskLevel::L2Destructive);
        assert_eq!(
            mid_post.required_confirm_phrase.as_deref(),
            Some("创建订单")
        );

        // PROD + GET + VU=5 -> 生产红线升级 L2
        let prod_get = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "LOADTEST GET VU=5 https://prod.example.com/health".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "线上健康接口".to_string(),
        });
        assert_eq!(prod_get.level, RiskLevel::L2Destructive);
        assert_eq!(
            prod_get.required_confirm_phrase.as_deref(),
            Some("线上健康接口")
        );
    }

    #[test]
    fn test_extract_suggested_actions_with_risk() {
        let md = "建议先检查磁盘：\n```bash\ndf -h\n```\n然后清理旧数据：\n```sql\nDELETE FROM temp_logs;\n```\n查看缓存：\n```redis\nGET session:1\n```";
        let actions = extract_suggested_actions(md, EnvironmentTag::Dev, "demo_db");
        assert_eq!(actions.len(), 3);
        assert_eq!(actions[0].domain, ActionDomain::Shell);
        assert_eq!(actions[0].assessment.level, RiskLevel::L0ReadOnly);
        assert_eq!(actions[1].domain, ActionDomain::Sql);
        assert_eq!(actions[1].assessment.level, RiskLevel::L2Destructive);
        assert_eq!(actions[2].domain, ActionDomain::Redis);
        assert_eq!(actions[2].assessment.level, RiskLevel::L0ReadOnly);
    }

    #[tokio::test]
    async fn test_openai_compatible_loopback_chat() {
        use oxihelm_types::{AiChatInput, AiChatMessage, AiConfigView, AiProviderKind};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.contains("POST /v1/chat/completions"));
            assert!(req.contains("Bearer test-key-123"));

            let body = serde_json::json!({
                "model": "deepseek-chat",
                "choices": [{
                    "message": {
                        "role": "assistant",
                        "content": "请执行以下只读巡检命令：\n```bash\nuptime && free -m\n```"
                    }
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let cfg = AiConfigView {
            provider: AiProviderKind::Deepseek,
            base_url: format!("http://{addr}/v1"),
            model: "deepseek-chat".to_string(),
            temperature: 0.2,
            has_api_key: true,
            api_key_masked: Some("tes***123".to_string()),
        };
        let reply = chat_completion(
            &cfg,
            Some("test-key-123"),
            &AiChatInput {
                messages: vec![AiChatMessage {
                    role: "user".to_string(),
                    content: "看看服务器负载".to_string(),
                }],
                connection_id: None,
                extra_context: None,
            },
            EnvironmentTag::Prod,
            "prod-web-1",
            None,
        )
        .await
        .unwrap();
        assert_eq!(reply.actions.len(), 1);
        assert_eq!(reply.actions[0].domain, ActionDomain::Shell);
        assert_eq!(reply.actions[0].assessment.level, RiskLevel::L0ReadOnly);

        server.await.unwrap();
    }

    #[test]
    fn test_http_testsuite_risk_guard() {
        let dev_ro = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "TESTSUITE READONLY CASES=4 https://dev.example.com/health".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "健康套件".to_string(),
        });
        assert_eq!(dev_ro.level, RiskLevel::L0ReadOnly);
        assert!(!dev_ro.requires_confirmation);

        let dev_write = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "TESTSUITE WRITE CASES=4 https://dev.example.com/orders".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "订单套件".to_string(),
        });
        assert_eq!(dev_write.level, RiskLevel::L1WriteChange);
        assert!(dev_write.requires_confirmation);

        let prod_ro = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Http,
            command: "TESTSUITE READONLY CASES=4 https://prod.example.com/health".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "线上回归".to_string(),
        });
        assert_eq!(prod_ro.level, RiskLevel::L2Destructive);
        assert_eq!(prod_ro.required_confirm_phrase.as_deref(), Some("线上回归"));
    }

    #[tokio::test]
    async fn test_ai_generate_test_cases_redacts_secret_headers() {
        use oxihelm_types::{
            AiConfigView, AiProviderKind, AssertionKind, GenerateTestCasesInput, HttpHeader,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let raw_req = String::from_utf8_lossy(&buf[..n]);
            assert!(!raw_req.contains("super-secret-token"), "敏感请求头泄露！");
            assert!(raw_req.contains("***REDACTED***"));

            let inner_cases = serde_json::json!([
                {
                    "name": "正向鉴权查询",
                    "category": "positive",
                    "description": "携带有效令牌正常返回",
                    "method": "GET",
                    "url": "http://127.0.0.1:9999/orders",
                    "headers": [{"key": "Authorization", "value": "***REDACTED***", "enabled": true}],
                    "body": null,
                    "assertions": [{"kind": "status_equals", "target": null, "expected": "200"}]
                }
            ])
            .to_string();
            let content = format!("```json\n{inner_cases}\n```");
            let body = serde_json::json!({
                "model": "mock-gpt",
                "choices": [{"message": {"role": "assistant", "content": content}}]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let cfg = AiConfigView {
            provider: AiProviderKind::Custom,
            base_url: format!("http://{addr}/v1"),
            model: "mock-gpt".to_string(),
            temperature: 0.2,
            has_api_key: true,
            api_key_masked: Some("sk-***".to_string()),
        };

        let res = generate_ai_test_cases(
            &cfg,
            Some("sk-mock"),
            &GenerateTestCasesInput {
                name: "订单列表".to_string(),
                method: "GET".to_string(),
                url: "http://127.0.0.1:9999/orders".to_string(),
                headers: vec![HttpHeader {
                    key: "Authorization".to_string(),
                    value: "Bearer super-secret-token".to_string(),
                    enabled: true,
                }],
                body: None,
                sample_response_status: Some(200),
                sample_response_body: Some(r#"{"ok":true}"#.to_string()),
                use_ai: true,
            },
        )
        .await
        .unwrap();

        assert_eq!(res.source, "ai");
        assert_eq!(res.cases.len(), 1);
        assert_eq!(res.cases[0].assertions[0].kind, AssertionKind::StatusEquals);
        assert_eq!(
            res.cases[0].headers[0].value, "Bearer super-secret-token",
            "本地应无痕回填原凭证便于执行"
        );
        assert!(res.notice.unwrap_or_default().contains("脱敏"));

        server.await.unwrap();
    }

    #[test]
    fn test_assess_redis_multiline_readonly_and_high_risk_detection() {
        let safe1 = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "PING\nINFO server\nINFO stats\nTIME".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(safe1.level, RiskLevel::L0ReadOnly);

        let safe2 = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "# 内存健康检查\nINFO memory\nMEMORY DOCTOR\nMEMORY STATS\nDBSIZE".to_string(),
            env: EnvironmentTag::Prod,
            target_name: "redis".to_string(),
        });
        assert_eq!(safe2.level, RiskLevel::L0ReadOnly);

        let high = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "PING\nFLUSHALL".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(high.level, RiskLevel::L2Destructive);

        let latency_reset = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "PING\nLATENCY RESET".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(latency_reset.level, RiskLevel::L1WriteChange);

        let mem_purge = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "MEMORY PURGE".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(mem_purge.level, RiskLevel::L1WriteChange);

        let config_get_acl_ro = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "CONFIG GET maxmemory\nCONFIG GET maxmemory-policy\nACL WHOAMI\nACL LIST"
                .to_string(),
            env: EnvironmentTag::Prod,
            target_name: "redis".to_string(),
        });
        assert_eq!(config_get_acl_ro.level, RiskLevel::L0ReadOnly);

        let cmd_count_ro = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "INFO modules\nCOMMAND COUNT".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(cmd_count_ro.level, RiskLevel::L0ReadOnly);

        let config_set = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "CONFIG SET maxmemory 1gb".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(config_set.level, RiskLevel::L2Destructive);

        let acl_deluser = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "ACL DELUSER admin".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(acl_deluser.level, RiskLevel::L2Destructive);

        let acl_log_reset = assess_command_risk(&RiskAssessInput {
            domain: ActionDomain::Redis,
            command: "ACL LOG RESET".to_string(),
            env: EnvironmentTag::Dev,
            target_name: "redis".to_string(),
        });
        assert_eq!(acl_log_reset.level, RiskLevel::L1WriteChange);
    }
}
