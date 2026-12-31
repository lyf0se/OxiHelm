//! Redis 原生命令三级风险评估（逐行解析并按最高风险定级，杜绝多行夹带高危指令绕过）。
//!
//! 补齐脚本执行（`EVAL`/`EVALSHA`/`FCALL`/`FUNCTION`）、模块加载（`MODULE LOAD`）与
//! 反序列化恢复（`RESTORE`/`MIGRATE`）等高危指令的 L2 红线识别。

use oxihelm_types::{EnvironmentTag, RiskAssessment, RiskLevel};

use crate::{bump, finalize_assessment};

/// 按 Redis 命令行语法拆分 token（支持单/双引号与反斜杠转义），用于识别命令与子命令。
fn tokenize_redis_line(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut has_token = false;
    for ch in line.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            has_token = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
            continue;
        }
        match ch {
            '\\' => {
                escaped = true;
                has_token = true;
            }
            '\'' | '"' => {
                quote = Some(ch);
                has_token = true;
            }
            c if c.is_whitespace() => {
                if has_token {
                    tokens.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        tokens.push(cur);
    }
    tokens
}

/// 与 `redis_driver::split_redis_commands` 一致：引号外丢弃 `\r` 并按 `\n` 切分，
/// 避免 `EV\rAL` 在预检阶段被拆成无关命令、执行阶段移除 `\r` 后拼回 `EVAL` 的绕过。
fn split_commands_for_risk(raw: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut in_quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match in_quote {
            Some(q) => {
                current.push(ch);
                if ch == '\\' {
                    escaped = true;
                } else if ch == q {
                    in_quote = None;
                }
            }
            None => {
                if ch == '\n' {
                    lines.push(std::mem::take(&mut current));
                } else if ch == '\r' {
                    continue;
                } else {
                    if ch == '\'' || ch == '"' {
                        in_quote = Some(ch);
                    } else if ch == '\\' {
                        escaped = true;
                    }
                    current.push(ch);
                }
            }
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
        .into_iter()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("//"))
        .collect()
}

/// 评估单条或多条 Redis 命令风险。
pub(crate) fn assess_redis(cmd: &str, env: EnvironmentTag, target_name: &str) -> RiskAssessment {
    let lines = split_commands_for_risk(cmd);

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
    // 脚本执行 / 模块动态加载 / 序列化负载恢复等直接升级为 L2 红线
    let destructive = [
        "FLUSHDB",
        "FLUSHALL",
        "SHUTDOWN",
        "DEBUG",
        "SLAVEOF",
        "REPLICAOF",
        "SWAPDB",
        "EVAL",
        "EVALSHA",
        "EVAL_RO",
        "EVALSHA_RO",
        "FCALL",
        "FCALL_RO",
        "FUNCTION",
        "RESTORE",
        "MIGRATE",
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

    for line in &lines {
        let tokens = tokenize_redis_line(line);
        let op = tokens.first().map(|s| s.to_uppercase()).unwrap_or_default();
        let subop = tokens.get(1).map(|s| s.to_uppercase()).unwrap_or_default();
        let subop2 = tokens.get(2).map(|s| s.to_uppercase()).unwrap_or_default();
        if op.is_empty() {
            continue;
        }
        actions.push(op.clone());

        if destructive.contains(&op.as_str()) {
            bump(&mut level, RiskLevel::L2Destructive);
            let desc = match op.as_str() {
                "EVAL" | "EVALSHA" | "EVAL_RO" | "EVALSHA_RO" | "FCALL" | "FCALL_RO" => {
                    format!("高危 Redis 脚本执行指令：{op} 可在服务端执行任意 Lua 脚本")
                }
                "FUNCTION" => format!("高危 Redis 函数库管理指令：FUNCTION {subop}"),
                "RESTORE" | "MIGRATE" => {
                    format!("高危 Redis 序列化负载指令：{op} 可反序列化恢复/迁移键值")
                }
                _ => format!("高危 Redis 管理/清库指令：{op}"),
            };
            reasons.push(desc);
            continue;
        }

        match op.as_str() {
            "MODULE" => {
                if matches!(subop.as_str(), "LIST" | "HELP") {
                    // 只读模块列表放行
                } else {
                    bump(&mut level, RiskLevel::L2Destructive);
                    reasons.push(format!(
                        "高危 Redis 模块加载指令：MODULE {}（可加载动态库导致任意代码执行）",
                        if subop.is_empty() { "<未知>" } else { &subop }
                    ));
                }
            }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assess_command_risk;
    use oxihelm_types::{ActionDomain, RiskAssessInput};

    fn redis_req(command: &str, env: EnvironmentTag) -> RiskAssessInput {
        RiskAssessInput::new(ActionDomain::Redis, command, env, "redis")
    }

    #[test]
    fn test_redis_scripts_modules_and_restore_are_high_risk() {
        for cmd in [
            "EVAL \"return 1\" 0",
            "EVALSHA abcdef 0",
            "EVAL_RO \"return 1\" 0",
            "FCALL myfunc 0",
            "FCALL_RO myfunc 0",
            "FUNCTION LOAD \"#!lua\"",
            "MODULE LOAD /tmp/evil.so",
            "MODULE UNLOAD evil",
            "RESTORE mykey 0 \"payload\"",
            "MIGRATE 10.0.0.2 6379 key 0 5000",
        ] {
            let r = assess_command_risk(&redis_req(cmd, EnvironmentTag::Dev));
            assert_eq!(r.level, RiskLevel::L2Destructive, "应命中 L2: {cmd}");
        }
        let module_list = assess_command_risk(&redis_req("MODULE LIST", EnvironmentTag::Prod));
        assert_eq!(module_list.level, RiskLevel::L0ReadOnly);
        // 多行夹带脚本指令同样按最高风险定级
        let multi =
            assess_command_risk(&redis_req("PING\nEVAL \"return 1\" 0", EnvironmentTag::Dev));
        assert_eq!(multi.level, RiskLevel::L2Destructive);
        // 引号包裹的脚本体不会破坏命令识别
        let quoted = assess_command_risk(&redis_req(
            "EVAL \"redis.call('get','k')\" 1 k",
            EnvironmentTag::Dev,
        ));
        assert_eq!(quoted.level, RiskLevel::L2Destructive);
    }

    #[test]
    fn test_redis_cr_injection_matches_execution_semantics() {
        // 执行层 split_redis_commands 会移除引号外 \r，风控预检必须按同样语义归一化
        for cmd in [
            "EV\rAL return 1 0",
            "EV\rALSHA abc 0",
            "MOD\rULE LOAD /tmp/evil.so",
            "FL\rUSHALL",
            "PING\nEV\rAL return 1 0",
        ] {
            let r = assess_command_risk(&redis_req(cmd, EnvironmentTag::Dev));
            assert_eq!(
                r.level,
                RiskLevel::L2Destructive,
                "回车注入应命中 L2: {cmd:?}"
            );
        }
    }

    #[test]
    fn test_redis_readonly_and_existing_rules() {
        let safe1 = assess_command_risk(&redis_req(
            "PING\nINFO server\nINFO stats\nTIME",
            EnvironmentTag::Dev,
        ));
        assert_eq!(safe1.level, RiskLevel::L0ReadOnly);
        let safe2 = assess_command_risk(&redis_req(
            "# 内存健康检查\nINFO memory\nMEMORY DOCTOR\nMEMORY STATS\nDBSIZE",
            EnvironmentTag::Prod,
        ));
        assert_eq!(safe2.level, RiskLevel::L0ReadOnly);
        let high = assess_command_risk(&redis_req("PING\nFLUSHALL", EnvironmentTag::Dev));
        assert_eq!(high.level, RiskLevel::L2Destructive);
        let prod_keys = assess_command_risk(&redis_req("KEYS session:*", EnvironmentTag::Prod));
        assert_eq!(prod_keys.level, RiskLevel::L2Destructive);
        let config_set =
            assess_command_risk(&redis_req("CONFIG SET maxmemory 1gb", EnvironmentTag::Dev));
        assert_eq!(config_set.level, RiskLevel::L2Destructive);
        let acl_deluser = assess_command_risk(&redis_req("ACL DELUSER admin", EnvironmentTag::Dev));
        assert_eq!(acl_deluser.level, RiskLevel::L2Destructive);
        let set_get = assess_command_risk(&redis_req("SET k v", EnvironmentTag::Dev));
        assert_eq!(set_get.level, RiskLevel::L1WriteChange);
    }
}
