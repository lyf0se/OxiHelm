//! OxiHelm 真机环境端到端实测套件（环境变量驱动，默认 `#[ignore]`）。
//!
//! 本文件绝不包含任何硬编码密码、IP 或私钥，所有目标参数均通过环境变量临时注入：
//! - MySQL: `OXI_LIVE_MYSQL_HOST`（默认 127.0.0.1）、`OXI_LIVE_MYSQL_PORT`（默认 3306）、
//!   `OXI_LIVE_MYSQL_USER`（默认 root）、`OXI_LIVE_MYSQL_PASS`（必填）
//! - PostgreSQL: `OXI_LIVE_PG_HOST`（默认 127.0.0.1）、`OXI_LIVE_PG_PORT`（默认 5432）、
//!   `OXI_LIVE_PG_USER`（默认 postgres）、`OXI_LIVE_PG_DB`（默认 postgres）、`OXI_LIVE_PG_PASS`（可选）
//! - Redis: `OXI_LIVE_REDIS_HOST`（默认 127.0.0.1）、`OXI_LIVE_REDIS_PORT`（默认 6379）、
//!   `OXI_LIVE_REDIS_PASS`（可选）
//! - SSH/SFTP: `OXI_LIVE_SSH_HOST`（必填）、`OXI_LIVE_SSH_PORT`（默认 22）、
//!   `OXI_LIVE_SSH_USER`（默认 root）、`OXI_LIVE_SSH_KEY_PATH`（必填）
//!
//! 运行示例：
//! `cargo test -p oxihelm-core --test live_env_suite -- --ignored --nocapture --test-threads=1`

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbQueryInput, EnvironmentTag, OxiError, RedisCommandInput, RedisScanInput,
    SaveConnectionInput, SftpDeleteInput, SftpWriteTextInput, SshExecInput,
};
use serde_json::json;

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn env_required(key: &str) -> String {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| panic!("缺少必填环境变量：{key}"))
}

fn unique_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir =
        std::env::temp_dir().join(format!("oxihelm_live_{tag}_{}_{nanos}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .subsec_nanos();
    format!("{}_{nanos}", std::process::id())
}

fn assert_bytes_absent(haystack: &[u8], needle: &str, label: &str) {
    assert!(
        !needle.is_empty()
            && !haystack
                .windows(needle.len())
                .any(|w| w == needle.as_bytes()),
        "安全断言失败：保险库磁盘文件中检测到明文 {label}"
    );
}

// ===========================================================================
// 1. Docker / 真机 MySQL 全链路测试
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 MySQL 连接参数"]
async fn live_mysql_full_flow() {
    let host = env_or("OXI_LIVE_MYSQL_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_MYSQL_PORT", "3306")
        .parse()
        .expect("OXI_LIVE_MYSQL_PORT 必须是有效端口号");
    let user = env_or("OXI_LIVE_MYSQL_USER", "root");
    let pass = env_required("OXI_LIVE_MYSQL_PASS");

    let dir = unique_temp_dir("mysql");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#MySQL2026").unwrap();

    let target_name = "本地真机 MySQL";
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.to_string(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: Some(user),
            database: None,
            color: Some("#2563EB".to_string()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some(pass.clone()),
        })
        .unwrap();

    // 1. 连通探测与版本检查
    let test_res = core.db_test_connection(&conn.id).await.unwrap();
    println!(
        "[MySQL] 连接探测成功: version={}, elapsed_ms={}, msg={}",
        test_res.server_version, test_res.elapsed_ms, test_res.message
    );
    assert!(test_res.ok);
    assert!(!test_res.server_version.is_empty());

    // 2. Schema 对象树
    let tree = core.db_schema_tree(&conn.id).await.unwrap();
    let db_names: Vec<&str> = tree.databases.iter().map(|d| d.name.as_str()).collect();
    println!(
        "[MySQL] Schema 数据库列表 ({} 个): {:?}",
        db_names.len(),
        db_names
    );
    assert!(!tree.databases.is_empty());
    assert!(db_names
        .iter()
        .any(|d| d.eq_ignore_ascii_case("information_schema") || d.eq_ignore_ascii_case("mysql")));

    // 3. L0 只读查询（含版本、时间、整数、NULL）
    let probe = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "SELECT VERSION() AS ver, NOW() AS now_ts, 42 AS num, NULL AS empty_val"
                .to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    println!(
        "[MySQL] L0 探测行: cols={:?}, row={:?}, elapsed_ms={}",
        probe.columns, probe.rows, probe.elapsed_ms
    );
    assert_eq!(probe.columns, vec!["ver", "now_ts", "num", "empty_val"]);
    assert_eq!(probe.rows.len(), 1);
    assert!(probe.rows[0][0].is_string());
    assert!(probe.rows[0][1].is_string());
    assert_eq!(
        probe.rows[0][2].as_i64(),
        Some(42),
        "期望 num 为原生 JSON 整数 42，实际: {:?}",
        probe.rows[0][2]
    );
    assert!(probe.rows[0][3].is_null());

    // 4. 隔离临时库写/查/改/风控闭环（结尾务必 DROP 清理）
    let temp_db = format!("oxihelm_live_test_{}", unique_suffix());
    let create_db_sql = format!(
        "CREATE DATABASE IF NOT EXISTS `{temp_db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
    );

    // L1 建库未确认必须被拦截
    let blocked_create = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: create_db_sql.clone(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(
        matches!(blocked_create, Err(OxiError::RiskBlocked(_))),
        "期望未确认建库被风控拦截，实际为: {blocked_create:?}"
    );

    // 确认建库
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: create_db_sql,
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // 使用独立异步块包裹写测试，确保无论断言是否失败都执行 DROP DATABASE 清理
    let flow_res: Result<(), String> = async {
        // 建表（覆盖 INT / VARCHAR / DOUBLE / DECIMAL / BIGINT 雪花 ID / BIT / JSON / DATETIME）
        core.db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: Some(temp_db.clone()),
            sql: "CREATE TABLE items (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(64), score DOUBLE, amount DECIMAL(12, 2), snowflake_id BIGINT, flags BIT(1), meta JSON, created_at DATETIME)"
                .to_string(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("建表失败: {e}"))?;

        // 插入 3 条记录（含中文 UTF-8、浮点、精确小数、超 JS 安全范围大整数、BIT、JSON 与时间）
        let ins = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: r#"INSERT INTO items (name, score, amount, snowflake_id, flags, meta, created_at) VALUES ('锈舵', 98.5, 12345.60, 1864293847261923456, b'1', '{"env":"dev"}', '2026-12-21 10:00:00'), ('beta', 87.25, 0.50, 42, b'0', '{"env":"test"}', '2026-12-21 11:30:00'), ('gamma', NULL, NULL, NULL, NULL, NULL, '2026-12-21 12:45:00')"#
                    .to_string(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("插入数据失败: {e}"))?;
        if ins.affected_rows != 3 {
            return Err(format!("期望 affected_rows=3，实际 {}", ins.affected_rows));
        }

        // L0 查询验证 3 行数据与原生 JSON 类型转换
        let sel = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: "SELECT id, name, score, amount, snowflake_id, flags, meta, created_at FROM items ORDER BY id ASC".to_string(),
                confirmed: false,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("查询数据失败: {e}"))?;
        println!("[MySQL] 隔离表查询结果: {:?}", sel.rows);
        if sel.rows.len() != 3 {
            return Err(format!("期望查询 3 行，实际 {}", sel.rows.len()));
        }
        if sel.rows[0][0].as_i64() != Some(1) {
            return Err(format!("期望 id 为原生 JSON 整数 1，实际: {:?}", sel.rows[0][0]));
        }
        if sel.rows[0][1].as_str() != Some("锈舵") {
            return Err(format!("中文编码不匹配: {:?}", sel.rows[0][1]));
        }
        let score_val = sel.rows[0][2]
            .as_f64()
            .ok_or_else(|| format!("期望 score 为原生 JSON 浮点，实际: {:?}", sel.rows[0][2]))?;
        if (score_val - 98.5).abs() > 1e-6 {
            return Err(format!("浮点数不匹配: {:?}", sel.rows[0][2]));
        }
        if sel.rows[0][3].as_str() != Some("12345.60") {
            return Err(format!(
                "期望 amount 保留精确 DECIMAL 字符串 \"12345.60\"，实际: {:?}",
                sel.rows[0][3]
            ));
        }
        if sel.rows[0][4].as_str() != Some("1864293847261923456") {
            return Err(format!(
                "期望超安全范围 snowflake_id 保留字符串，实际: {:?}",
                sel.rows[0][4]
            ));
        }
        if sel.rows[1][4].as_i64() != Some(42) {
            return Err(format!(
                "期望安全范围内 snowflake_id 为原生 JSON 整数 42，实际: {:?}",
                sel.rows[1][4]
            ));
        }
        if sel.rows[0][5].as_i64() != Some(1) || sel.rows[1][5].as_i64() != Some(0) {
            return Err(format!(
                "期望 flags BIT(1) 为原生整数 1/0，实际: {:?} / {:?}",
                sel.rows[0][5], sel.rows[1][5]
            ));
        }
        if sel.rows[0][6].get("env").and_then(|v| v.as_str()) != Some("dev") {
            return Err(format!(
                "期望 meta 为原生 JSON 对象 {{\"env\":\"dev\"}}，实际: {:?}",
                sel.rows[0][6]
            ));
        }
        if !sel.rows[2][2].is_null() {
            return Err(format!("NULL 保真失败: {:?}", sel.rows[2][2]));
        }

        // 带 WHERE 的 UPDATE（L1 确认）
        let upd = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: "UPDATE items SET score = 99.0 WHERE name = 'beta'".to_string(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("更新数据失败: {e}"))?;
        if upd.affected_rows != 1 {
            return Err(format!("期望 UPDATE affected_rows=1，实际 {}", upd.affected_rows));
        }

        // 无 WHERE DELETE 在错误口令下必须被 L2 拦截
        let blocked_del = core
            .db_execute_query(DbQueryInput {
                connection_id: conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: "DELETE FROM items".to_string(),
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
            })
            .await;
        if !matches!(blocked_del, Err(OxiError::RiskBlocked(_))) {
            return Err(format!("期望 L2 DELETE 被拦截，实际: {blocked_del:?}"));
        }

        // 验证表数据未被误删
        let check_tree = core
            .db_schema_tree(&conn.id)
            .await
            .map_err(|e| format!("二次读取 Schema 失败: {e}"))?;
        let found_temp = check_tree
            .databases
            .iter()
            .find(|d| d.name == temp_db)
            .ok_or_else(|| "Schema 树中未发现新建临时库".to_string())?;
        if !found_temp.tables.iter().any(|t| t.name == "items") {
            return Err("临时库下未发现 items 表".to_string());
        }

        Ok(())
    }
    .await;

    // 无论前置步骤成功或失败，始终清理临时测试库
    let drop_res = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: format!("DROP DATABASE IF EXISTS `{temp_db}`"),
            confirmed: true,
            confirm_phrase: Some(target_name.to_string()),
        })
        .await;
    let _ = std::fs::remove_dir_all(&dir);

    drop_res.unwrap_or_else(|e| panic!("清理临时测试库 `{temp_db}` 失败: {e}"));
    println!("[MySQL] 已彻底清理临时测试库 `{temp_db}`");
    if let Err(err) = flow_res {
        panic!("MySQL 真机实测失败: {err}");
    }
}

// ===========================================================================
// 2. Docker / 真机 Redis 全链路测试
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 Redis 连接参数"]
async fn live_redis_full_flow() {
    let host = env_or("OXI_LIVE_REDIS_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_REDIS_PORT", "6379")
        .parse()
        .expect("OXI_LIVE_REDIS_PORT 必须是有效端口号");
    let pass = std::env::var("OXI_LIVE_REDIS_PASS")
        .ok()
        .filter(|s| !s.is_empty());

    let dir = unique_temp_dir("redis");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#Redis2026").unwrap();

    let target_name = "本地真机 Redis";
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: None,
            database: Some("0".to_string()),
            color: Some("#E06C3A".to_string()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: pass,
        })
        .unwrap();

    // 1. 连通探测
    let test_res = core.db_test_connection(&conn.id).await.unwrap();
    println!(
        "[Redis] 连接探测成功: version={}, elapsed_ms={}, msg={}",
        test_res.server_version, test_res.elapsed_ms, test_res.message
    );
    assert!(test_res.ok);
    assert!(!test_res.server_version.is_empty());

    let prefix = format!("oxihelm:live:{}", unique_suffix());
    let k_str = format!("{prefix}:str");
    let k_hash = format!("{prefix}:hash");
    let k_list = format!("{prefix}:list");
    let k_set = format!("{prefix}:set");
    let k_zset = format!("{prefix}:zset");
    let all_keys = [&k_str, &k_hash, &k_list, &k_set, &k_zset];

    // 2. L1 未确认写入必须被拦截
    let blocked_set = core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: format!("SET {k_str} \"hello oxihelm\" EX 120"),
            confirmed: false,
            confirm_phrase: None,
            db: None,
        })
        .await;
    assert!(
        matches!(blocked_set, Err(OxiError::RiskBlocked(_))),
        "期望未确认 SET 被风控拦截，实际为: {blocked_set:?}"
    );

    let flow_res: Result<(), String> = async {
        // 写入 5 种常见数据类型（均附带 120s TTL 兜底防残留）
        let cmds = vec![
            format!("SET {k_str} \"hello oxihelm\" EX 120"),
            format!("HSET {k_hash} f1 v1 f2 v2"),
            format!("EXPIRE {k_hash} 120"),
            format!("RPUSH {k_list} a b c"),
            format!("EXPIRE {k_list} 120"),
            format!("SADD {k_set} x y"),
            format!("EXPIRE {k_set} 120"),
            format!("ZADD {k_zset} 10 alpha 20 beta"),
            format!("EXPIRE {k_zset} 120"),
        ];
        for cmd in cmds {
            core.redis_execute_command(RedisCommandInput {
                connection_id: conn.id.clone(),
                command: cmd.clone(),
                confirmed: true,
                confirm_phrase: None,
                db: None,
            })
            .await
            .map_err(|e| format!("执行 `{cmd}` 失败: {e}"))?;
        }

        // SCAN 扫描隔离前缀
        let scanned = core
            .redis_scan_keys(RedisScanInput {
                connection_id: conn.id.clone(),
                pattern: format!("{prefix}:*"),
                count: 50,
                db: None,
            })
            .await
            .map_err(|e| format!("SCAN 失败: {e}"))?;
        println!("[Redis] SCAN 命中 ({} 个): {:?}", scanned.len(), scanned);
        if scanned.len() != 5 {
            return Err(format!("期望 SCAN 返回 5 个键，实际 {}", scanned.len()));
        }
        for entry in &scanned {
            if entry.ttl_secs <= 0 {
                return Err(format!("键 `{}` TTL 异常: {}", entry.key, entry.ttl_secs));
            }
        }

        // 逐一验证 5 类键详情解析
        let d_str = core
            .redis_key_detail(&conn.id, &k_str)
            .await
            .map_err(|e| format!("读取 String 失败: {e}"))?;
        if d_str.key_type != "string" || d_str.value.as_str() != Some("hello oxihelm") {
            return Err(format!("String 详情异常: {d_str:?}"));
        }

        let d_hash = core
            .redis_key_detail(&conn.id, &k_hash)
            .await
            .map_err(|e| format!("读取 Hash 失败: {e}"))?;
        if d_hash.key_type != "hash"
            || d_hash.value.get("f1").and_then(|v| v.as_str()) != Some("v1")
            || d_hash.value.get("f2").and_then(|v| v.as_str()) != Some("v2")
        {
            return Err(format!("Hash 详情异常: {d_hash:?}"));
        }

        let d_list = core
            .redis_key_detail(&conn.id, &k_list)
            .await
            .map_err(|e| format!("读取 List 失败: {e}"))?;
        if d_list.key_type != "list" || d_list.value != json!(["a", "b", "c"]) {
            return Err(format!("List 详情异常: {d_list:?}"));
        }

        let d_set = core
            .redis_key_detail(&conn.id, &k_set)
            .await
            .map_err(|e| format!("读取 Set 失败: {e}"))?;
        let set_items: Vec<&str> = d_set
            .value
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        if d_set.key_type != "set"
            || set_items.len() != 2
            || !set_items.contains(&"x")
            || !set_items.contains(&"y")
        {
            return Err(format!("Set 详情异常: {d_set:?}"));
        }

        let d_zset = core
            .redis_key_detail(&conn.id, &k_zset)
            .await
            .map_err(|e| format!("读取 ZSet 失败: {e}"))?;
        let zset_flat = format!("{}", d_zset.value);
        if d_zset.key_type != "zset"
            || !zset_flat.contains("alpha")
            || !zset_flat.contains("beta")
            || !zset_flat.contains("10")
            || !zset_flat.contains("20")
        {
            return Err(format!("ZSet 详情异常: {d_zset:?}"));
        }

        // L2 高危 FLUSHDB 拦截验证（绝不真正执行）
        let blocked_flush = core
            .redis_execute_command(RedisCommandInput {
                connection_id: conn.id.clone(),
                command: "FLUSHDB".to_string(),
                confirmed: false,
                confirm_phrase: None,
                db: None,
            })
            .await;
        if !matches!(blocked_flush, Err(OxiError::RiskBlocked(_))) {
            return Err(format!(
                "期望未确认 FLUSHDB 被拦截，实际: {blocked_flush:?}"
            ));
        }
        let blocked_flush_wrong = core
            .redis_execute_command(RedisCommandInput {
                connection_id: conn.id.clone(),
                command: "FLUSHDB".to_string(),
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
                db: None,
            })
            .await;
        if !matches!(blocked_flush_wrong, Err(OxiError::RiskBlocked(_))) {
            return Err(format!(
                "期望错误口令 FLUSHDB 被拦截，实际: {blocked_flush_wrong:?}"
            ));
        }

        Ok(())
    }
    .await;

    // 无论前置步骤成功或失败，始终 DEL 清理全部隔离测试键
    let del_cmd = format!(
        "DEL {}",
        all_keys
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    );
    let del_res = core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: del_cmd,
            confirmed: true,
            confirm_phrase: None,
            db: None,
        })
        .await;
    let remaining = core
        .redis_scan_keys(RedisScanInput {
            connection_id: conn.id.clone(),
            pattern: format!("{prefix}:*"),
            count: 50,
            db: None,
        })
        .await;
    let _ = std::fs::remove_dir_all(&dir);

    del_res.unwrap_or_else(|e| panic!("清理 Redis 临时测试键失败: {e}"));
    let rem = remaining.unwrap_or_else(|e| panic!("复核 Redis 清理结果失败: {e}"));
    assert!(rem.is_empty(), "Redis 清理后仍残留键: {rem:?}");
    println!("[Redis] 已彻底清理 5 个临时测试键，复核残留=0");
    if let Err(err) = flow_res {
        panic!("Redis 真机实测失败: {err}");
    }
}

// ===========================================================================
// 3. 公网 / 真机 SSH（RSA 私钥）+ PTY + 主机监控 + SFTP 全链路测试
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 SSH 连接参数与私钥路径"]
async fn live_ssh_and_sftp_full_flow() {
    let host = env_required("OXI_LIVE_SSH_HOST");
    let port: u16 = env_or("OXI_LIVE_SSH_PORT", "22")
        .parse()
        .expect("OXI_LIVE_SSH_PORT 必须是有效端口号");
    let user = env_or("OXI_LIVE_SSH_USER", "root");
    let key_path = env_required("OXI_LIVE_SSH_KEY_PATH");
    let pem = std::fs::read_to_string(&key_path)
        .unwrap_or_else(|e| panic!("读取私钥文件 `{key_path}` 失败: {e}"));
    assert!(
        pem.trim_start().starts_with("-----BEGIN"),
        "私钥文件不是有效的 PEM / OpenSSH 私钥格式"
    );

    // 选取私钥正文一段特征字符（绝不打印出来），用于校验保险库磁盘零明文
    let key_body_probe: String = pem
        .lines()
        .find(|l| !l.starts_with("-----") && l.trim().len() >= 40)
        .map(|l| l.trim()[..40].to_string())
        .expect("无法提取私钥正文探测片段");

    let dir = unique_temp_dir("ssh");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#Ssh2026").unwrap();

    let target_name = "公网真机 SSH";

    // 1. 裸 PEM 私钥形态保存并探测连通性
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Dev,
            host: host.clone(),
            port,
            username: Some(user.clone()),
            database: None,
            color: Some("#0F766E".to_string()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some(pem.clone()),
        })
        .unwrap();

    let probe_raw = core.ssh_test_connection(&conn.id).await.unwrap();
    println!(
        "[SSH] 裸 PEM 探测成功: os={}, fingerprint={}, elapsed_ms={}",
        probe_raw.remote_os, probe_raw.host_fingerprint, probe_raw.elapsed_ms
    );
    assert!(probe_raw.ok);
    assert!(probe_raw.host_fingerprint.starts_with("SHA256:"));
    assert!(
        probe_raw.remote_os.to_lowercase().contains("linux"),
        "远端 OS 不含 Linux: {}",
        probe_raw.remote_os
    );

    // 2. 更新为结构化 JSON 私钥形态，并验证保险库磁盘零明文
    let json_secret = json!({
        "authType": "private_key",
        "privateKey": pem,
    })
    .to_string();
    core.save_connection(SaveConnectionInput {
        id: Some(conn.id.clone()),
        name: target_name.to_string(),
        kind: ConnectionKind::Ssh,
        env: EnvironmentTag::Dev,
        host,
        port,
        username: Some(user),
        database: None,
        color: Some("#0F766E".to_string()),
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: Some(json_secret),
    })
    .unwrap();

    let vault_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
    assert_bytes_absent(&vault_bytes, &key_body_probe, "SSH 私钥正文");
    println!("[SSH] 保险库磁盘零明文校验通过");

    let probe_json = core.ssh_test_connection(&conn.id).await.unwrap();
    assert!(probe_json.ok);
    println!(
        "[SSH] JSON 私钥形态探测成功: elapsed_ms={}",
        probe_json.elapsed_ms
    );

    // 3. 无代理主机资源指标采集
    let metrics = core.ssh_host_metrics(&conn.id).await.unwrap();
    println!(
        "[SSH] 主机指标: host={}, kernel={}, cores={}, mem={}/{}MB, load={}, disk={}, uptime={}",
        metrics.hostname,
        metrics.kernel,
        metrics.cpu_cores,
        metrics.mem_used_mb,
        metrics.mem_total_mb,
        metrics.load_avg,
        metrics.disk_summary,
        metrics.uptime
    );
    assert_ne!(metrics.hostname, "unknown");
    assert_ne!(metrics.kernel, "unknown");
    assert!(metrics.cpu_cores >= 1);
    assert!(metrics.mem_total_mb > 0);
    assert_ne!(metrics.disk_summary, "—");

    // 4. 单次 Shell 执行与风控拦截
    let exec_ok = core
        .ssh_exec_command(SshExecInput {
            connection_id: conn.id.clone(),
            command: "uname -a && id".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    println!(
        "[SSH] L0 exec 成功: exit_code={}, elapsed_ms={}, stdout={}",
        exec_ok.exit_code,
        exec_ok.elapsed_ms,
        exec_ok.stdout.trim()
    );
    assert_eq!(exec_ok.exit_code, 0);
    assert!(exec_ok.stdout.contains("uid="));

    let blocked_rm_unconfirmed = core
        .ssh_exec_command(SshExecInput {
            connection_id: conn.id.clone(),
            command: "rm -rf /tmp/oxihelm_should_never_run".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(matches!(
        blocked_rm_unconfirmed,
        Err(OxiError::RiskBlocked(_))
    ));

    let blocked_rm_wrong = core
        .ssh_exec_command(SshExecInput {
            connection_id: conn.id.clone(),
            command: "rm -rf /tmp/oxihelm_should_never_run".to_string(),
            confirmed: true,
            confirm_phrase: Some("WRONG_PHRASE".to_string()),
        })
        .await;
    assert!(matches!(blocked_rm_wrong, Err(OxiError::RiskBlocked(_))));

    // 5. 交互式 PTY 终端闭环
    let captured_out = Arc::new(Mutex::new(Vec::<u8>::new()));
    let closed_reason = Arc::new(Mutex::new(Option::<String>::None));
    let out_cb = captured_out.clone();
    let closed_cb = closed_reason.clone();

    let opened = core
        .ssh_open_terminal(
            &conn.id,
            120,
            32,
            Arc::new(move |bytes| {
                if let Ok(mut buf) = out_cb.lock() {
                    buf.extend_from_slice(&bytes);
                }
            }),
            Arc::new(move |reason| {
                if let Ok(mut slot) = closed_cb.lock() {
                    *slot = Some(reason);
                }
            }),
        )
        .await
        .unwrap();
    assert!(opened.host_fingerprint.starts_with("SHA256:"));

    tokio::time::sleep(Duration::from_millis(400)).await;
    core.ssh_write_terminal(&opened.session_id, b"echo OXI_LIVE_PTY_OK_2026\n".to_vec())
        .await
        .unwrap();

    let mut saw_marker = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let text = {
            let guard = captured_out.lock().unwrap();
            String::from_utf8_lossy(&guard).into_owned()
        };
        if text.contains("OXI_LIVE_PTY_OK_2026") {
            saw_marker = true;
            break;
        }
    }
    assert!(
        saw_marker,
        "10 秒内未在 PTY 输出中捕获标记 OXI_LIVE_PTY_OK_2026"
    );

    core.ssh_resize_terminal(&opened.session_id, 140, 40)
        .await
        .unwrap();
    let _ = core
        .ssh_write_terminal(&opened.session_id, b"exit\n".to_vec())
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    core.ssh_close_terminal(&opened.session_id).await.unwrap();

    let mut closed_ok = false;
    for _ in 0..20 {
        if closed_reason.lock().unwrap().is_some() {
            closed_ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let reason_text = closed_reason.lock().unwrap().clone().unwrap_or_default();
    println!("[SSH] PTY 交互闭环通过: closed_reason={reason_text}");
    assert!(closed_ok, "PTY 关闭回调未触发");

    // 6. 真实 SFTP 全链路闭环（隔离于 /tmp/oxihelm_live_test_<suffix>）
    let home = core.sftp_list_dir(&conn.id, "").await.unwrap();
    println!(
        "[SFTP] 家目录列举成功: cwd={}, entries={}",
        home.cwd,
        home.entries.len()
    );
    assert!(!home.cwd.is_empty());

    let remote_dir = format!("/tmp/oxihelm_live_test_{}", unique_suffix());
    let remote_txt = format!("{remote_dir}/hello.txt");
    let remote_bin = format!("{remote_dir}/payload.bin");
    let local_upload = dir.join("upload_payload.bin");
    let local_download = dir.join("download_payload.bin");

    core.sftp_mkdir(&conn.id, &remote_dir).await.unwrap();

    let sftp_res: Result<(), String> = async {
        // 写入文本文件风控拦截验证
        let blocked_write = core
            .sftp_write_text_file(SftpWriteTextInput {
                connection_id: conn.id.clone(),
                remote_path: remote_txt.clone(),
                content: "blocked".to_string(),
                confirmed: false,
                confirm_phrase: None,
            })
            .await;
        if !matches!(blocked_write, Err(OxiError::RiskBlocked(_))) {
            return Err(format!(
                "期望未确认 SFTP 写入被拦截，实际: {blocked_write:?}"
            ));
        }

        // 确认后写入含中文 UTF-8 多行文本并读回校验
        let sample_text = "OxiHelm 锈舵 SFTP 真机测试\n第二行: UTF-8 & 符号 <>&\"'\n";
        core.sftp_write_text_file(SftpWriteTextInput {
            connection_id: conn.id.clone(),
            remote_path: remote_txt.clone(),
            content: sample_text.to_string(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("SFTP 写入文本失败: {e}"))?;

        let read_back = core
            .sftp_read_text_file(&conn.id, &remote_txt)
            .await
            .map_err(|e| format!("SFTP 读取文本失败: {e}"))?;
        if read_back != sample_text {
            return Err(format!(
                "SFTP 文本回读不一致: len_expected={}, len_actual={}",
                sample_text.len(),
                read_back.len()
            ));
        }

        // 本地生成 32KB 校验文件 -> 上传 -> 下载 -> 字节级校验
        let payload: Vec<u8> = (0..(32 * 1024))
            .map(|i| ((i * 31 + 17) % 251) as u8)
            .collect();
        std::fs::write(&local_upload, &payload)
            .map_err(|e| format!("写入本地测试文件失败: {e}"))?;

        let up_bytes = core
            .sftp_upload_file(&conn.id, &local_upload.to_string_lossy(), &remote_bin)
            .await
            .map_err(|e| format!("SFTP 上传失败: {e}"))?;
        let down_bytes = core
            .sftp_download_file(&conn.id, &remote_bin, &local_download.to_string_lossy())
            .await
            .map_err(|e| format!("SFTP 下载失败: {e}"))?;
        let downloaded =
            std::fs::read(&local_download).map_err(|e| format!("读取下载文件失败: {e}"))?;
        if up_bytes != payload.len() as u64
            || down_bytes != payload.len() as u64
            || downloaded != payload
        {
            return Err(format!(
                "SFTP 32KB 二进制回环不一致: up={up_bytes}, down={down_bytes}, actual={}",
                downloaded.len()
            ));
        }

        // 列出隔离目录并检查权限格式
        let listed = core
            .sftp_list_dir(&conn.id, &remote_dir)
            .await
            .map_err(|e| format!("SFTP 列出测试目录失败: {e}"))?;
        println!("[SFTP] 隔离目录内容: {:?}", listed.entries);
        let txt_entry = listed
            .entries
            .iter()
            .find(|e| e.name == "hello.txt")
            .ok_or_else(|| "目录中未找到 hello.txt".to_string())?;
        let bin_entry = listed
            .entries
            .iter()
            .find(|e| e.name == "payload.bin")
            .ok_or_else(|| "目录中未找到 payload.bin".to_string())?;
        if !txt_entry.permissions.starts_with('-') || !txt_entry.permissions.contains('(') {
            return Err(format!("Unix 权限格式异常: {}", txt_entry.permissions));
        }
        if bin_entry.size != payload.len() as u64 {
            return Err(format!("远端文件大小不符: {}", bin_entry.size));
        }

        // L2 删除风控拦截验证（无口令/错口令）
        let blocked_del = core
            .sftp_delete(SftpDeleteInput {
                connection_id: conn.id.clone(),
                remote_path: remote_txt.clone(),
                is_dir: false,
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
            })
            .await;
        if !matches!(blocked_del, Err(OxiError::RiskBlocked(_))) {
            return Err(format!(
                "期望错误口令 SFTP 删除被拦截，实际: {blocked_del:?}"
            ));
        }

        Ok(())
    }
    .await;

    // 始终清理远端临时文件与目录
    let del_txt = core
        .sftp_delete(SftpDeleteInput {
            connection_id: conn.id.clone(),
            remote_path: remote_txt.clone(),
            is_dir: false,
            confirmed: true,
            confirm_phrase: Some(target_name.to_string()),
        })
        .await;
    let del_bin = core
        .sftp_delete(SftpDeleteInput {
            connection_id: conn.id.clone(),
            remote_path: remote_bin.clone(),
            is_dir: false,
            confirmed: true,
            confirm_phrase: Some(target_name.to_string()),
        })
        .await;
    let del_dir = core
        .sftp_delete(SftpDeleteInput {
            connection_id: conn.id.clone(),
            remote_path: remote_dir.clone(),
            is_dir: true,
            confirmed: true,
            confirm_phrase: Some(target_name.to_string()),
        })
        .await;

    // 确认目录已彻底删除
    let check_gone = core.sftp_list_dir(&conn.id, &remote_dir).await;
    let _ = std::fs::remove_dir_all(&dir);

    if let Err(err) = sftp_res {
        eprintln!("[SFTP] 清理结果: del_txt={del_txt:?}, del_bin={del_bin:?}, del_dir={del_dir:?}");
        panic!("SFTP 真机实测失败: {err}");
    }
    del_txt.unwrap_or_else(|e| panic!("删除远端临时文本文件失败: {e}"));
    del_bin.unwrap_or_else(|e| panic!("删除远端临时二进制文件失败: {e}"));
    del_dir.unwrap_or_else(|e| panic!("删除远端临时目录失败: {e}"));
    assert!(check_gone.is_err(), "删除后仍可列举临时目录 `{remote_dir}`");
    println!("[SFTP] 已彻底清理远端临时目录 `{remote_dir}`，复核零残留");
}

// ===========================================================================
// 4. 本地 Docker Desktop 真机只读探测与风控拦截测试（零破坏）
// ===========================================================================

#[tokio::test]
#[ignore = "需本机运行 Docker Desktop / dockerd（仅只读探测与风控拦截，绝不启停或删除容器）"]
async fn live_docker_full_flow() {
    use oxihelm_types::{
        DockerContainerAction, DockerContainerActionInput, DockerContainerLogsInput,
        DockerRemoveImageInput,
    };

    let dir = unique_temp_dir("docker");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#Docker2026").unwrap();

    // 1. 引擎连通概览
    let overview = core.docker_overview().await.unwrap();
    println!(
        "[Docker] 概览: available={}, endpoint={}, version={}, os={}, arch={}, running={}, stopped={}, images={}",
        overview.available,
        overview.endpoint,
        overview.server_version,
        overview.os_info,
        overview.arch,
        overview.containers_running,
        overview.containers_stopped,
        overview.images_count
    );
    assert!(
        overview.available,
        "本地 Docker 不可用: {}",
        overview.message
    );

    // 2. 容器列表（断言包含用户运行中的 mysql 与 redis）
    let containers = core.docker_list_containers(true, None).await.unwrap();
    let names: Vec<&str> = containers.iter().map(|c| c.name.as_str()).collect();
    println!("[Docker] 容器列表 ({} 个): {:?}", containers.len(), names);
    let mysql_c = containers
        .iter()
        .find(|c| c.name == "mysql")
        .expect("未在本地 Docker 容器列表中找到 mysql");
    let redis_c = containers
        .iter()
        .find(|c| c.name == "redis")
        .expect("未在本地 Docker 容器列表中找到 redis");

    // 3. 只读拉取 redis 最近 20 行日志
    let logs = core
        .docker_container_logs(DockerContainerLogsInput {
            container_id: redis_c.id.clone(),
            tail: 20,
            timestamps: true,
        })
        .await
        .unwrap();
    println!(
        "[Docker] redis 日志只读拉取成功: lines={}, truncated={}, elapsed_ms={}",
        logs.lines.len(),
        logs.truncated,
        logs.elapsed_ms
    );
    assert!(!logs.lines.is_empty(), "期望 redis 容器存在日志输出");

    // 4. 本地镜像列表
    let images = core.docker_list_images(None).await.unwrap();
    println!("[Docker] 本地镜像数: {}", images.len());
    assert!(!images.is_empty(), "期望本地存在至少 1 个镜像");

    // 5. 严格风控拦截校验（绝不真正触达执行）
    let stop_blocked = core
        .docker_container_action(DockerContainerActionInput {
            container_id: mysql_c.id.clone(),
            container_name: mysql_c.name.clone(),
            action: DockerContainerAction::Stop,
            force: false,
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(
        matches!(stop_blocked, Err(OxiError::RiskBlocked(_))),
        "期望未确认停止容器被风控拦截，实际: {stop_blocked:?}"
    );

    let rm_blocked = core
        .docker_container_action(DockerContainerActionInput {
            container_id: mysql_c.id.clone(),
            container_name: mysql_c.name.clone(),
            action: DockerContainerAction::Remove,
            force: true,
            confirmed: true,
            confirm_phrase: Some("WRONG_NAME".to_string()),
        })
        .await;
    assert!(
        matches!(rm_blocked, Err(OxiError::RiskBlocked(_))),
        "期望错口令删除容器被 L2 拦截，实际: {rm_blocked:?}"
    );

    let rmi_blocked = core
        .docker_remove_image(DockerRemoveImageInput {
            image_id: images[0].id.clone(),
            image_tag: images[0].repo_tags[0].clone(),
            force: false,
            confirmed: true,
            confirm_phrase: Some("WRONG_TAG".to_string()),
        })
        .await;
    assert!(
        matches!(rmi_blocked, Err(OxiError::RiskBlocked(_))),
        "期望错口令删除镜像被 L2 拦截，实际: {rmi_blocked:?}"
    );

    println!("[Docker] 风控拦截全部命中（mysql/redis 容器及镜像未被改动）");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
#[ignore = "需通过环境变量注入真机 PostgreSQL 连接参数"]
async fn live_postgres_full_flow() {
    let host = env_or("OXI_LIVE_PG_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_PG_PORT", "5432").parse().unwrap_or(5432);
    let user = env_or("OXI_LIVE_PG_USER", "postgres");
    let db = env_or("OXI_LIVE_PG_DB", "postgres");
    let pass = std::env::var("OXI_LIVE_PG_PASS").ok();

    let dir = unique_temp_dir("live-pg");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LivePgVault#2026").unwrap();

    let target_name = "真机 PostgreSQL";
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.to_string(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: Some(user),
            database: Some(db.clone()),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: pass.clone(),
            color: Some("#336791".to_string()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
        })
        .unwrap();

    // 1. 保险库零明文落盘检查
    if let Some(ref p) = pass {
        if !p.is_empty() {
            let disk_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
            assert_bytes_absent(&disk_bytes, p, "PostgreSQL 密码");
            println!("[PG] 保险库零明文落盘验证通过");
        }
    }

    // 2. 连通性探测
    let ping = core.db_test_connection(&conn.id).await.unwrap();
    assert!(ping.ok);
    println!(
        "[PG] 连通成功：{} ({} ms)",
        ping.server_version, ping.elapsed_ms
    );

    let schema = format!("oxihelm_live_{}", unique_suffix());
    let conn_id = conn.id.clone();
    let db_name = db.clone();

    let test_body = async {
        // 3. 创建隔离临时 Schema 与全类型表
        core.db_execute_query(DbQueryInput {
            connection_id: conn_id.clone(),
            database: Some(db_name.clone()),
            sql: format!("CREATE SCHEMA \"{schema}\""),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("创建临时 schema 失败: {e}"))?;

        core.db_execute_query(DbQueryInput {
            connection_id: conn_id.clone(),
            database: Some(db_name.clone()),
            sql: format!(
                "CREATE TABLE \"{schema}\".\"items\" (
                    id SERIAL PRIMARY KEY,
                    small_v SMALLINT NOT NULL,
                    big_id BIGINT NOT NULL,
                    flag BOOLEAN NOT NULL,
                    score DOUBLE PRECISION NOT NULL,
                    amount NUMERIC(12, 4) NOT NULL,
                    meta JSONB NOT NULL,
                    uid UUID NOT NULL,
                    d DATE NOT NULL,
                    ts TIMESTAMPTZ NOT NULL,
                    raw_bin BYTEA NOT NULL,
                    str_num TEXT NOT NULL,
                    empty_note TEXT
                )"
            ),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("创建全类型验证表失败: {e}"))?;

        core.db_execute_query(DbQueryInput {
            connection_id: conn_id.clone(),
            database: Some(db_name.clone()),
            sql: format!("COMMENT ON TABLE \"{schema}\".\"items\" IS 'OxiHelm 真机验证表'"),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("设置表注释失败: {e}"))?;

        // 4. 对象树发现验证
        let tree = core
            .db_schema_tree(&conn_id)
            .await
            .map_err(|e| format!("获取对象树失败: {e}"))?;
        let cur_db = tree
            .databases
            .iter()
            .find(|d| d.name == db_name)
            .ok_or_else(|| format!("对象树中未找到当前库 {db_name}"))?;
        let tbl_key = format!("{schema}.items");
        let tbl_node = cur_db
            .tables
            .iter()
            .find(|t| t.name == tbl_key)
            .ok_or_else(|| format!("对象树中未发现新建表 {tbl_key}"))?;
        if tbl_node.comment.as_deref() != Some("OxiHelm 真机验证表") {
            return Err(format!("表注释不匹配: {:?}", tbl_node.comment));
        }
        println!(
            "[PG] 对象树发现 `{tbl_key}` 且注释匹配（共 {} 个库）",
            tree.databases.len()
        );

        // 5. 多语句脚本（触发 Simple Query 自动降级）
        let insert_res = core
            .db_execute_query(DbQueryInput {
                connection_id: conn_id.clone(),
                database: Some(db_name.clone()),
                sql: format!(
                    "INSERT INTO \"{schema}\".\"items\" (small_v, big_id, flag, score, amount, meta, uid, d, ts, raw_bin, str_num, empty_note)
                     VALUES (7, 1864293847261923456, TRUE, 98.5, 12345.6000, '{{\"engine\":\"pg18\",\"ok\":true}}'::jsonb, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', DATE '2026-12-21', TIMESTAMPTZ '2026-12-21 12:30:00+00', E'\\\\xdeadbeef', '42', NULL);
                     INSERT INTO \"{schema}\".\"items\" (small_v, big_id, flag, score, amount, meta, uid, d, ts, raw_bin, str_num, empty_note)
                     VALUES (-3, 42, FALSE, 0.25, -0.0050, '[]'::jsonb, '11111111-2222-3333-4444-555555555555', DATE '2026-01-02', NOW(), E'\\\\x0102', 'hello', 'note');"
                ),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("多语句 INSERT 失败: {e}"))?;
        if insert_res.affected_rows != 2 {
            return Err(format!("期望影响 2 行，实际 {}", insert_res.affected_rows));
        }
        println!(
            "[PG] 多语句 Simple Query 写入成功：影响 {} 行 ({} ms)",
            insert_res.affected_rows, insert_res.elapsed_ms
        );

        // 6. 全类型 Extended Query 映射验证
        let q = core
            .db_execute_query(DbQueryInput {
                connection_id: conn_id.clone(),
                database: Some(db_name.clone()),
                sql: format!(
                    "SELECT id, small_v, big_id, flag, score, amount, meta, uid, d, ts, raw_bin, str_num, empty_note
                     FROM \"{schema}\".\"items\" ORDER BY id ASC"
                ),
                confirmed: false,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("全类型查询失败: {e}"))?;
        if q.rows.len() != 2 {
            return Err(format!("期望返回 2 行，实际 {}", q.rows.len()));
        }
        let r0 = &q.rows[0];
        let r1 = &q.rows[1];
        if r0[0] != json!(1)
            || r0[1] != json!(7)
            || r0[2] != json!("1864293847261923456")
            || r0[3] != json!(true)
            || r0[4] != json!(98.5)
            || r0[5] != json!("12345.6000")
            || r0[6] != json!({"engine": "pg18", "ok": true})
            || r0[7] != json!("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11")
            || r0[8] != json!("2026-12-21")
            || !r0[9].as_str().map(|s| !s.is_empty()).unwrap_or(false)
            || r0[10] != json!("<BINARY 4 bytes>")
            || r0[11] != json!("42")
            || !r0[12].is_null()
        {
            return Err(format!("第一行类型映射不符合预期: {r0:?}"));
        }
        if r1[1] != json!(-3)
            || r1[2] != json!(42)
            || r1[3] != json!(false)
            || r1[5] != json!("-0.0050")
            || r1[6] != json!([])
            || r1[10] != json!("<BINARY 2 bytes>")
            || r1[12] != json!("note")
        {
            return Err(format!("第二行类型映射不符合预期: {r1:?}"));
        }
        println!("[PG] 全 13 列类型映射验证全部通过（NUMERIC/BIGINT/JSONB/UUID/DATE/TIMESTAMPTZ/BYTEA/NULL 零丢精度）");

        // 7. L1 / L2 风控守卫验证
        let update_blocked = core
            .db_execute_query(DbQueryInput {
                connection_id: conn_id.clone(),
                database: Some(db_name.clone()),
                sql: format!("UPDATE \"{schema}\".\"items\" SET empty_note = 'updated' WHERE id = 1"),
                confirmed: false,
                confirm_phrase: None,
            })
            .await;
        if !matches!(update_blocked, Err(OxiError::RiskBlocked(_))) {
            return Err(format!("期望未确认 UPDATE 被拦截，实际: {update_blocked:?}"));
        }

        let update_ok = core
            .db_execute_query(DbQueryInput {
                connection_id: conn_id.clone(),
                database: Some(db_name.clone()),
                sql: format!("UPDATE \"{schema}\".\"items\" SET empty_note = 'updated' WHERE id = 1"),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("已确认 UPDATE 失败: {e}"))?;
        if update_ok.affected_rows != 1 {
            return Err(format!("期望 UPDATE 影响 1 行，实际 {}", update_ok.affected_rows));
        }

        let drop_blocked = core
            .db_execute_query(DbQueryInput {
                connection_id: conn_id.clone(),
                database: Some(db_name.clone()),
                sql: format!("DROP SCHEMA \"{schema}\" CASCADE"),
                confirmed: true,
                confirm_phrase: Some("WRONG_PHRASE".to_string()),
            })
            .await;
        if !matches!(drop_blocked, Err(OxiError::RiskBlocked(_))) {
            return Err(format!("期望错口令 DROP SCHEMA 被拦截，实际: {drop_blocked:?}"));
        }
        println!("[PG] L1 UPDATE 与 L2 DROP SCHEMA 风控守卫全部命中");

        Ok(())
    }
    .await;

    // 8. 无论断言成功或失败均彻底清理临时 Schema
    let cleanup = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: Some(db.clone()),
            sql: format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"),
            confirmed: true,
            confirm_phrase: Some(target_name.to_string()),
        })
        .await;
    let remain = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id,
            database: Some(db),
            sql: format!(
                "SELECT schema_name FROM information_schema.schemata WHERE schema_name = '{schema}'"
            ),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    let _ = std::fs::remove_dir_all(&dir);

    test_body.unwrap();
    cleanup.unwrap();
    let remain_res = remain.unwrap();
    assert_eq!(remain_res.rows.len(), 0, "临时 schema 清理后仍存在残留！");
    println!("[PG] 临时 schema `{schema}` 已彻底清理，残留验证 0 行");
}

// ===========================================================================
// 迭代 E 实库回归：PostgreSQL COPY 传输 / BLOB 保真 / 自动建表结构复制；MySQL 字节自适应批
// ===========================================================================

#[allow(clippy::too_many_arguments)]
async fn run_live_transfer(
    core: &OxiHelmCore,
    source_id: &str,
    target_id: &str,
    source_table: &str,
    target_table: &str,
    target_db: Option<&str>,
    mode: &str,
    auto_create: bool,
    phrase: Option<&str>,
) -> oxihelm_types::OxiResult<serde_json::Value> {
    let payload = json!({
        "sourceConnectionId": source_id,
        "sourceTables": [source_table],
        "targetConnectionId": target_id,
        "targetDatabase": target_db,
        "targetTables": [target_table],
        "mode": mode,
        "autoCreate": auto_create,
        "confirmed": true,
        "confirmPhrase": phrase,
    });
    let task_id = format!("live-xfer-{source_table}-{mode}-{}", unique_suffix());
    core.db_transfer_data(&payload.to_string(), task_id, |_| {})
        .await
}

#[allow(clippy::too_many_arguments)]
async fn run_live_transfer_batch(
    core: &OxiHelmCore,
    source_id: &str,
    target_id: &str,
    tables: &[(&str, &str)],
    target_db: Option<&str>,
    mode: &str,
    auto_create: bool,
    phrase: Option<&str>,
) -> oxihelm_types::OxiResult<serde_json::Value> {
    let source_tables: Vec<&str> = tables.iter().map(|(s, _)| *s).collect();
    let target_tables: Vec<&str> = tables.iter().map(|(_, t)| *t).collect();
    let payload = json!({
        "sourceConnectionId": source_id,
        "sourceTables": source_tables,
        "targetConnectionId": target_id,
        "targetDatabase": target_db,
        "targetTables": target_tables,
        "mode": mode,
        "autoCreate": auto_create,
        "confirmed": true,
        "confirmPhrase": phrase,
    });
    let task_id = format!("live-xfer-batch-{mode}-{}", unique_suffix());
    core.db_transfer_data(&payload.to_string(), task_id, |_| {})
        .await
}

fn save_live_sqlite(
    core: &OxiHelmCore,
    dir: &std::path::Path,
    file: &str,
) -> oxihelm_types::ConnectionSummary {
    let host = dir.join(file).to_string_lossy().into_owned();
    core.save_connection(SaveConnectionInput {
        id: None,
        name: format!("实库传输源-{file}"),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host,
        port: 0,
        username: None,
        database: None,
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: None,
    })
    .unwrap()
}

#[tokio::test]
#[ignore = "需通过环境变量注入真机 PostgreSQL 连接参数（迭代 E：COPY 传输 / BLOB / 结构复制实库回归）"]
async fn live_transfer_pg_copy_blob_and_structure_roundtrip() {
    let host = env_or("OXI_LIVE_PG_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_PG_PORT", "5432").parse().unwrap_or(5432);
    let user = env_or("OXI_LIVE_PG_USER", "postgres");
    let db = env_or("OXI_LIVE_PG_DB", "postgres");
    let pass = std::env::var("OXI_LIVE_PG_PASS").ok();
    let suffix = unique_suffix();
    let parent = format!("oxi_xfer_parent_{suffix}");
    let child = format!("oxi_xfer_child_{suffix}");
    let child_idx = format!("idx_{child}_status");

    let dir = unique_temp_dir("live-pg-xfer");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LivePgXfer#2026").unwrap();

    let target_name = "真机 PostgreSQL 传输";
    let pg_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.into(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: Some(user),
            database: Some(db.clone()),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: pass,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
        })
        .unwrap();
    let src = save_live_sqlite(&core, &dir, "pg_xfer_src.sqlite");

    let setup_sql = format!(
        "CREATE TABLE \"{parent}\" (id INTEGER PRIMARY KEY, label TEXT); \
         CREATE TABLE \"{child}\" (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES \"{parent}\"(id) ON DELETE CASCADE, \
           payload BLOB, note TEXT, amount NUMERIC(12,2) DEFAULT 0.00, status TEXT DEFAULT 'new'); \
         CREATE INDEX \"{child_idx}\" ON \"{child}\"(status); \
         INSERT INTO \"{parent}\" VALUES (1, 'p1'), (2, 'p2'); \
         INSERT INTO \"{child}\" (id, parent_id, payload, note, amount) VALUES \
           (1, 1, X'00FF10DEADBEEF', 'tab' || char(9) || 'here' || char(10) || 'line2 \\ back', 12.5), \
           (2, 2, NULL, '中文🚀', 0), \
           (3, 1, X'', 'plain', 99.99);"
    );
    core.db_execute_query(DbQueryInput {
        connection_id: src.id.clone(),
        database: None,
        sql: setup_sql,
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .expect("初始化 SQLite 源表失败");

    let q = |sql: String| {
        let core = &core;
        let conn_id = pg_conn.id.clone();
        let db = db.clone();
        async move {
            core.db_execute_query(DbQueryInput {
                connection_id: conn_id,
                database: Some(db),
                sql,
                confirmed: true,
                confirm_phrase: None,
            })
            .await
        }
    };

    let body = async {
        // 1) 同一批次 [parent, child] autoCreate：父表先建，子表规划时即可放行尚未存在的引用表
        let batch = run_live_transfer_batch(
            &core,
            &src.id,
            &pg_conn.id,
            &[(&parent, &parent), (&child, &child)],
            Some(&db),
            "append",
            true,
            None,
        )
        .await
        .map_err(|e| format!("同批次 COPY 传输失败: {e}"))?;
        assert_eq!(batch["totalRows"], json!(5), "{batch}");
        assert_eq!(batch["tables"].as_array().map(|a| a.len()), Some(2), "{batch}");

        // 2) COPY 文本流保真：BLOB（含空字节串）、NULL、制表/换行/反斜杠文本均无损
        let rows = q(format!(
            "SELECT encode(payload, 'hex'), note, status, amount FROM \"{child}\" ORDER BY id"
        ))
        .await
        .map_err(|e| format!("读取子表失败: {e}"))?;
        assert_eq!(rows.rows.len(), 3, "{:?}", rows.rows);
        assert_eq!(rows.rows[0][0], json!("00ff10deadbeef"), "{:?}", rows.rows[0]);
        assert_eq!(rows.rows[0][1], json!("tab\there\nline2 \\ back"), "{:?}", rows.rows[0]);
        assert_eq!(rows.rows[0][2], json!("new"), "{:?}", rows.rows[0]);
        assert_eq!(rows.rows[0][3], json!("12.5"), "{:?}", rows.rows[0]);
        assert_eq!(rows.rows[1][0], serde_json::Value::Null, "{:?}", rows.rows[1]);
        assert_eq!(rows.rows[1][1], json!("中文🚀"), "{:?}", rows.rows[1]);
        assert_eq!(rows.rows[2][0], json!(""), "{:?}", rows.rows[2]);
        assert_eq!(rows.rows[2][3], json!("99.99"), "{:?}", rows.rows[2]);

        // 3) 自动建表结构复制：外键与索引存在，默认值在目标库实际生效
        let fk = q(format!(
            "SELECT count(*) FROM information_schema.table_constraints WHERE table_schema = 'public' AND table_name = '{child}' AND constraint_type = 'FOREIGN KEY'"
        ))
        .await
        .map_err(|e| format!("查询外键失败: {e}"))?;
        assert_eq!(fk.rows[0][0], json!(1), "外键未复制：{:?}", fk.rows);
        let idx = q(format!(
            "SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = '{child}' AND indexdef LIKE '%(status)%'"
        ))
        .await
        .map_err(|e| format!("查询索引失败: {e}"))?;
        assert_eq!(idx.rows[0][0], json!(1), "索引未复制：{:?}", idx.rows);
        q(format!(
            "INSERT INTO \"{child}\" (id, parent_id) VALUES (99, 1)"
        ))
        .await
        .map_err(|e| format!("写入默认值验证行失败: {e}"))?;
        let default_row = q(format!("SELECT status, amount FROM \"{child}\" WHERE id = 99"))
            .await
            .map_err(|e| format!("查询默认值失败: {e}"))?;
        assert_eq!(default_row.rows[0][0], json!("new"), "{:?}", default_row.rows);
        assert_eq!(default_row.rows[0][1], json!("0.00"), "{:?}", default_row.rows);

        // 4) replace 模式：TRUNCATE + COPY 重新写入（L2 口令为目标连接名）
        let r3 = run_live_transfer(&core, &src.id, &pg_conn.id, &child, &child, Some(&db), "replace", false, Some(target_name))
            .await
            .map_err(|e| format!("replace COPY 传输失败: {e}"))?;
        assert_eq!(r3["totalRows"], json!(3), "{r3}");
        let count = q(format!("SELECT count(*) FROM \"{child}\"")).await.unwrap();
        assert_eq!(count.rows[0][0], json!(3), "replace 后行数应为 3：{:?}", count.rows);

        // 5) upsert 模式回落到 INSERT ... ON CONFLICT 路径，仍应正确更新
        core.db_execute_query(DbQueryInput {
            connection_id: src.id.clone(),
            database: None,
            sql: format!("UPDATE \"{child}\" SET note = 'updated' WHERE id = 1"),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("更新 SQLite 源表失败: {e}"))?;
        let r4 = run_live_transfer(&core, &src.id, &pg_conn.id, &child, &child, Some(&db), "upsert", false, None)
            .await
            .map_err(|e| format!("upsert 传输失败: {e}"))?;
        assert_eq!(r4["totalRows"], json!(3), "{r4}");
        let note = q(format!("SELECT note FROM \"{child}\" WHERE id = 1")).await.unwrap();
        assert_eq!(note.rows[0][0], json!("updated"), "upsert 未更新：{:?}", note.rows);
        println!("[PG-XFER] COPY/BLOB/结构复制/replace/upsert 全链路实库验证通过");
        Ok::<(), String>(())
    }
    .await;

    let cleanup = core
        .db_execute_query(DbQueryInput {
            connection_id: pg_conn.id.clone(),
            database: Some(db.clone()),
            sql: format!("DROP TABLE IF EXISTS \"{child}\"; DROP TABLE IF EXISTS \"{parent}\";"),
            confirmed: true,
            confirm_phrase: Some(target_name.into()),
        })
        .await;
    let _ = cleanup;
    let _ = std::fs::remove_dir_all(&dir);
    body.unwrap();
}

#[tokio::test]
#[ignore = "需通过环境变量注入真机 MySQL 连接参数（迭代 E：BLOB 传输 / 字节自适应批实库回归）"]
async fn live_transfer_mysql_blob_and_byte_adaptive_batch() {
    let host = env_or("OXI_LIVE_MYSQL_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_MYSQL_PORT", "3306")
        .parse()
        .unwrap_or(3306);
    let user = env_or("OXI_LIVE_MYSQL_USER", "root");
    let pass = env_required("OXI_LIVE_MYSQL_PASS");
    let suffix = unique_suffix();
    let temp_db = format!("oxihelm_xfer_{suffix}");

    let dir = unique_temp_dir("live-mysql-xfer");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveMyXfer#2026").unwrap();

    let target_name = "真机 MySQL 传输";
    let my_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.into(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: Some(user),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some(pass),
        })
        .unwrap();
    let src = save_live_sqlite(&core, &dir, "mysql_xfer_src.sqlite");
    let dst_lite = save_live_sqlite(&core, &dir, "mysql_src_target.sqlite");

    core.db_execute_query(DbQueryInput {
        connection_id: src.id.clone(),
        database: None,
        sql: "CREATE TABLE wide (id INTEGER PRIMARY KEY, payload BLOB, body TEXT); \
              WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10) \
              INSERT INTO wide (id, payload, body) SELECT x, \
                CASE WHEN x % 3 = 0 THEN X'00FF10' ELSE NULL END, \
                substr(hex(zeroblob(100000)), 1, 200000) FROM c; \
              CREATE TABLE m_parent (id INTEGER PRIMARY KEY, code TEXT DEFAULT 'n/a'); \
              CREATE UNIQUE INDEX ux_m_parent_code ON m_parent(code); \
              CREATE TABLE m_child (id INTEGER PRIMARY KEY, parent_code TEXT REFERENCES m_parent(code) ON DELETE CASCADE, \
                note TEXT DEFAULT 'hello', body TEXT); \
              CREATE INDEX idx_m_child_note ON m_child(note); \
              INSERT INTO m_parent (id) VALUES (1); \
              INSERT INTO m_child (id, parent_code, body) VALUES (1, 'n/a', 'plain');"
            .into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .expect("初始化 SQLite 源表失败");

    let body = async {
        core.db_execute_query(DbQueryInput {
            connection_id: my_conn.id.clone(),
            database: None,
            sql: format!("CREATE DATABASE `{temp_db}`"),
            confirmed: true,
            confirm_phrase: Some(target_name.into()),
        })
        .await
        .map_err(|e| format!("创建临时库失败: {e}"))?;

        let result = run_live_transfer(
            &core,
            &src.id,
            &my_conn.id,
            "wide",
            "wide",
            Some(&temp_db),
            "append",
            true,
            Some(target_name),
        )
        .await
        .map_err(|e| format!("MySQL 传输失败: {e}"))?;
        assert_eq!(result["totalRows"], json!(10), "{result}");
        let batches = result["totalBatches"].as_u64().unwrap_or(0);
        assert!(
            batches >= 2,
            "2MB 宽表批次应被字节上限拆分，实际 batch={batches}：{result}"
        );

        let stats = core
            .db_execute_query(DbQueryInput {
                connection_id: my_conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: "SELECT COUNT(*), SUM(CHAR_LENGTH(body)), SUM(payload IS NULL), \
                      SUM(HEX(payload) = '00FF10') FROM wide"
                    .into(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("读取 MySQL 目标表失败: {e}"))?;
        assert_eq!(stats.rows[0][0], json!(10), "{:?}", stats.rows[0]);
        assert_eq!(stats.rows[0][1], json!("2000000"), "{:?}", stats.rows[0]);
        assert_eq!(stats.rows[0][2], json!("7"), "{:?}", stats.rows[0]);
        assert_eq!(stats.rows[0][3], json!("3"), "{:?}", stats.rows[0]);
        println!("[MySQL-XFER] BLOB 保真 + 字节自适应批（{batches} 批）实库验证通过");

        // 6) P0 回归：MySQL 作为源端时 TEXT/LONGTEXT 与 utf8mb4_bin 字符串列不得被当成二进制字节
        core.db_execute_query(DbQueryInput {
            connection_id: my_conn.id.clone(),
            database: Some(temp_db.clone()),
            sql: "CREATE TABLE src_kinds (id INT PRIMARY KEY, t TEXT, lt LONGTEXT, b BLOB, vb VARBINARY(16), \
                  vbin VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin); \
                  INSERT INTO src_kinds VALUES (1, 'text-值', 'long-text', X'00FF10', X'DEAD', 'MixedCase');"
                .into(),
            confirmed: true,
            confirm_phrase: Some(target_name.into()),
        })
        .await
        .map_err(|e| format!("创建 MySQL 源端类型表失败: {e}"))?;
        let kinds_payload = json!({
            "sourceConnectionId": my_conn.id,
            "sourceDatabase": temp_db,
            "sourceTables": ["src_kinds"],
            "targetConnectionId": dst_lite.id,
            "targetTables": ["src_kinds_copy"],
            "mode": "append",
            "autoCreate": true,
            "confirmed": true,
        });
        let kinds_res = core
            .db_transfer_data(
                &kinds_payload.to_string(),
                format!("live-mysql-src-kinds-{}", unique_suffix()),
                |_| {},
            )
            .await
            .map_err(|e| format!("MySQL→SQLite 类型传输失败: {e}"))?;
        assert_eq!(kinds_res["totalRows"], json!(1), "{kinds_res}");
        let kinds = core
            .db_execute_query(DbQueryInput {
                connection_id: dst_lite.id.clone(),
                database: None,
                sql: "SELECT typeof(t), t, typeof(lt), lt, typeof(b), hex(b), typeof(vb), hex(vb), typeof(vbin), vbin FROM src_kinds_copy"
                    .into(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("读取 SQLite 目标类型失败: {e}"))?;
        let row = &kinds.rows[0];
        assert_eq!(row[0], json!("text"), "TEXT 被误判为二进制: {row:?}");
        assert_eq!(row[1], json!("text-值"), "{row:?}");
        assert_eq!(row[2], json!("text"), "LONGTEXT 被误判为二进制: {row:?}");
        assert_eq!(row[3], json!("long-text"), "{row:?}");
        assert_eq!(row[4], json!("blob"), "{row:?}");
        assert_eq!(row[5], json!("00FF10"), "{row:?}");
        assert_eq!(row[6], json!("blob"), "{row:?}");
        assert_eq!(row[7], json!("DEAD"), "{row:?}");
        assert_eq!(row[8], json!("text"), "utf8mb4_bin VARCHAR 被误判为二进制: {row:?}");
        assert_eq!(row[9], json!("MixedCase"), "{row:?}");

        // Excel 导出同走流式导出通道：TEXT 列必须是文本而非 <BINARY N bytes> 占位
        let xlsx_path = dir.join("mysql_src_kinds.xlsx");
        core.db_export_excel(oxihelm_types::DbExportExcelInput {
            connection_id: my_conn.id.clone(),
            database: Some(temp_db.clone()),
            sql: Some("SELECT id, t, b, vbin FROM src_kinds".into()),
            table: None,
            file_path: xlsx_path.to_string_lossy().into_owned(),
            max_rows: Some(10),
        })
        .await
        .map_err(|e| format!("MySQL Excel 导出失败: {e}"))?;
        let preview = core
            .db_preview_data_file(oxihelm_types::DbDataPreviewInput {
                file_path: xlsx_path.to_string_lossy().into_owned(),
                format: None,
                delimiter: None,
                has_header: Some(true),
                max_rows: Some(10),
                sheet: None,
            })
            .map_err(|e| format!("读取 Excel 导出结果失败: {e}"))?;
        let xrow = &preview.rows[0];
        assert_eq!(xrow[1], json!("text-值"), "Excel 导出 TEXT 退化为占位: {xrow:?}");
        assert_eq!(xrow[3], json!("MixedCase"), "Excel 导出 utf8mb4_bin VARCHAR 退化: {xrow:?}");
        assert!(
            xrow[2].as_str().unwrap_or_default().contains("<BINARY"),
            "Excel 导出 BLOB 应保持占位文本: {xrow:?}"
        );

        // 7) P1 回归：MySQL autoCreate 对索引/外键/默认值列生成有界类型与合法命名（同批 [m_parent, m_child]）
        let constrained = run_live_transfer_batch(
            &core,
            &src.id,
            &my_conn.id,
            &[("m_parent", "m_parent"), ("m_child", "m_child")],
            Some(&temp_db),
            "append",
            true,
            Some(target_name),
        )
        .await
        .map_err(|e| format!("MySQL autoCreate 约束表传输失败: {e}"))?;
        assert_eq!(constrained["totalRows"], json!(2), "{constrained}");

        let col_meta = core
            .db_execute_query(DbQueryInput {
                connection_id: my_conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: format!(
                    "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_DEFAULT FROM information_schema.columns                      WHERE table_schema = '{temp_db}' AND ((table_name = 'm_parent' AND column_name = 'code')                      OR (table_name = 'm_child' AND column_name IN ('parent_code', 'note', 'body')))                      ORDER BY table_name, column_name"
                ),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("读取 MySQL 列类型失败: {e}"))?;
        let find_col = |table: &str, col: &str| {
            col_meta
                .rows
                .iter()
                .find(|r| r[0] == json!(table) && r[1] == json!(col))
                .unwrap_or_else(|| panic!("缺少列 {table}.{col}: {:?}", col_meta.rows))
        };
        assert_eq!(find_col("m_parent", "code")[2], json!("varchar"), "{:?}", col_meta.rows);
        assert_eq!(find_col("m_child", "parent_code")[2], json!("varchar"), "{:?}", col_meta.rows);
        assert_eq!(find_col("m_child", "note")[2], json!("varchar"), "{:?}", col_meta.rows);
        assert_eq!(find_col("m_child", "body")[2], json!("longtext"), "{:?}", col_meta.rows);
        assert!(
            find_col("m_child", "note")[3].as_str().unwrap_or_default().contains("hello"),
            "默认值丢失: {:?}",
            find_col("m_child", "note")
        );
        let fk_count = core
            .db_execute_query(DbQueryInput {
                connection_id: my_conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: format!(
                    "SELECT COUNT(*) FROM information_schema.table_constraints WHERE table_schema = '{temp_db}'                      AND table_name = 'm_child' AND constraint_type = 'FOREIGN KEY'"
                ),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("读取 MySQL 外键失败: {e}"))?;
        assert_eq!(fk_count.rows[0][0], json!(1), "MySQL 外键未复制: {:?}", fk_count.rows);
        for index_name in ["m_parent__ux_m_parent_code", "m_child__idx_m_child_note"] {
            let idx_count = core
                .db_execute_query(DbQueryInput {
                    connection_id: my_conn.id.clone(),
                    database: Some(temp_db.clone()),
                    sql: format!(
                        "SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = '{temp_db}' AND index_name = '{index_name}'"
                    ),
                    confirmed: true,
                    confirm_phrase: None,
                })
                .await
                .map_err(|e| format!("读取 MySQL 索引失败: {e}"))?;
            assert_eq!(idx_count.rows[0][0], json!(1), "索引 {index_name} 未复制: {:?}", idx_count.rows);
        }
        core.db_execute_query(DbQueryInput {
            connection_id: my_conn.id.clone(),
            database: Some(temp_db.clone()),
            sql: "INSERT INTO m_child (id, parent_code) VALUES (2, 'n/a')".into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .map_err(|e| format!("MySQL 默认值验证写入失败: {e}"))?;
        let default_row = core
            .db_execute_query(DbQueryInput {
                connection_id: my_conn.id.clone(),
                database: Some(temp_db.clone()),
                sql: "SELECT note FROM m_child WHERE id = 2".into(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .map_err(|e| format!("MySQL 默认值验证查询失败: {e}"))?;
        assert_eq!(default_row.rows[0][0], json!("hello"), "{:?}", default_row.rows);
        println!("[MySQL-XFER] 源端类型保真 / Excel 导出 / 约束列有界类型与外键索引克隆实库验证通过");
        Ok::<(), String>(())
    }
    .await;

    let _ = core
        .db_execute_query(DbQueryInput {
            connection_id: my_conn.id.clone(),
            database: None,
            sql: format!("DROP DATABASE IF EXISTS `{temp_db}`"),
            confirmed: true,
            confirm_phrase: Some(target_name.into()),
        })
        .await;
    let _ = std::fs::remove_dir_all(&dir);
    body.unwrap();
}

// ===========================================================================
// Redis 备份 / 还原 / 跨库迁移全链路实测（迭代 G）
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 Redis 连接参数"]
async fn live_redis_backup_restore_transfer_flow() {
    use oxihelm_types::{RedisBackupInput, RedisRestoreInput, RedisTransferInput};

    let host = env_or("OXI_LIVE_REDIS_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_REDIS_PORT", "6379")
        .parse()
        .expect("OXI_LIVE_REDIS_PORT 必须是有效端口号");
    let pass = std::env::var("OXI_LIVE_REDIS_PASS")
        .ok()
        .filter(|s| !s.is_empty());

    let dir = unique_temp_dir("redis_io");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#RedisIO2026").unwrap();
    let target_name = "本地真机 Redis IO";
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.into(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: None,
            database: Some("0".into()),
            color: Some("#E06C3A".into()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: pass,
        })
        .unwrap();

    let prefix = format!("oxihelm:liveio:{}", unique_suffix());
    let pattern = format!("{prefix}:*");
    let k_str = format!("{prefix}:str");
    let k_hash = format!("{prefix}:hash");
    let k_list = format!("{prefix}:list");
    let k_zset = format!("{prefix}:zset");
    let all_keys = vec![
        k_str.clone(),
        k_hash.clone(),
        k_list.clone(),
        k_zset.clone(),
    ];
    let seed_cmd = format!(
        "SET {k_str} \"hello-io\" EX 600\nHSET {k_hash} f1 v1 f2 \"v 2\"\nEXPIRE {k_hash} 600\nRPUSH {k_list} a b c\nZADD {k_zset} 1.5 m1 2.5 m2\nPEXPIRE {k_zset} 600000"
    );
    core.redis_execute_command(RedisCommandInput {
        connection_id: conn.id.clone(),
        command: seed_cmd,
        confirmed: true,
        confirm_phrase: None,
        db: Some(0),
    })
    .await
    .expect("向 db0 写入测试键失败");

    // 1) 备份 db0 → 文件
    let backup_file = dir.join("redis_backup.oxhredis.jsonl");
    let backup_res = core
        .redis_backup_to_file(
            RedisBackupInput {
                connection_id: conn.id.clone(),
                db: Some(0),
                pattern: pattern.clone(),
                output_path: backup_file.to_string_lossy().into_owned(),
            },
            "live-redis-backup".into(),
            |_| {},
        )
        .await
        .expect("Redis 备份失败");
    println!(
        "[Redis-IO] 备份结果: processed={}, skipped={}, msg={}",
        backup_res.processed_keys, backup_res.skipped_keys, backup_res.message
    );
    assert_eq!(
        backup_res.processed_keys, 4,
        "应备份 4 个键: {:?}",
        backup_res
    );
    assert!(backup_file.is_file());
    let content = std::fs::read_to_string(&backup_file).unwrap();
    assert!(content
        .lines()
        .next()
        .unwrap()
        .contains("oxihelm-redis-backup"));
    assert_eq!(content.lines().count(), 5, "文件头 + 4 条记录");

    // 2) 还原到 db1（先清理同前缀残留键）
    let _ = core
        .redis_delete_keys(oxihelm_types::RedisBatchDeleteInput {
            connection_id: conn.id.clone(),
            db: Some(1),
            keys: all_keys.clone(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await;
    let restore_res = core
        .redis_restore_from_file(
            RedisRestoreInput {
                connection_id: conn.id.clone(),
                db: Some(1),
                file_path: backup_file.to_string_lossy().into_owned(),
                replace: true,
                confirmed: true,
                confirm_phrase: Some(target_name.into()),
            },
            "live-redis-restore".into(),
            |_| {},
        )
        .await
        .expect("Redis 还原失败");
    println!(
        "[Redis-IO] 还原结果: processed={}, skipped={}, msg={}",
        restore_res.processed_keys, restore_res.skipped_keys, restore_res.message
    );
    assert_eq!(restore_res.processed_keys, 4);
    let detail = core
        .redis_key_detail_in_db(&conn.id, &k_hash, Some(1))
        .await
        .unwrap();
    assert_eq!(detail.key_type, "hash");
    assert!(detail.ttl_secs > 0, "还原后应保留 TTL: {}", detail.ttl_secs);
    assert_eq!(detail.value.get("f2"), Some(&json!("v 2")));
    let str_detail = core
        .redis_key_detail_in_db(&conn.id, &k_str, Some(1))
        .await
        .unwrap();
    assert_eq!(str_detail.value, json!("hello-io"));
    let zset_detail = core
        .redis_key_detail_in_db(&conn.id, &k_zset, Some(1))
        .await
        .unwrap();
    assert_eq!(zset_detail.key_type, "zset");

    // 3) 跨逻辑库迁移：db1 → db2（不覆盖已存在键：先放一个冲突键应被跳过）
    let conflict_key = format!("{prefix}:conflict");
    core.redis_execute_command(RedisCommandInput {
        connection_id: conn.id.clone(),
        command: format!("SET {conflict_key} \"target-existing\" EX 300"),
        confirmed: true,
        confirm_phrase: None,
        db: Some(2),
    })
    .await
    .unwrap();
    let _ = core
        .redis_delete_keys(oxihelm_types::RedisBatchDeleteInput {
            connection_id: conn.id.clone(),
            db: Some(2),
            keys: vec![
                k_str.clone(),
                k_hash.clone(),
                k_list.clone(),
                k_zset.clone(),
            ],
            confirmed: true,
            confirm_phrase: None,
        })
        .await;
    let transfer_res = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: conn.id.clone(),
                source_db: Some(1),
                pattern: format!("{prefix}:*"),
                target_connection_id: conn.id.clone(),
                target_db: Some(2),
                replace: false,
                delete_source: false,
                confirmed: true,
                confirm_phrase: Some(target_name.into()),
            },
            "live-redis-transfer".into(),
            |_| {},
        )
        .await
        .expect("Redis 跨库迁移失败");
    println!(
        "[Redis-IO] 迁移结果: processed={}, skipped={}, msg={}",
        transfer_res.processed_keys, transfer_res.skipped_keys, transfer_res.message
    );
    assert_eq!(transfer_res.processed_keys, 4);
    let moved = core
        .redis_key_detail_in_db(&conn.id, &k_list, Some(2))
        .await
        .unwrap();
    assert_eq!(moved.key_type, "list");
    // 源库键仍在
    let still_there = core
        .redis_key_detail_in_db(&conn.id, &k_str, Some(1))
        .await
        .unwrap();
    assert_eq!(still_there.value, json!("hello-io"));

    // 4) 迁移并删除源键：db2 → db3（冲突键已存在时 replace=false 跳过，其余迁移后删除源键）
    core.redis_execute_command(RedisCommandInput {
        connection_id: conn.id.clone(),
        command: format!("SET {conflict_key} \"target-existing\" EX 300"),
        confirmed: true,
        confirm_phrase: None,
        db: Some(3),
    })
    .await
    .unwrap();
    let delete_transfer = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: conn.id.clone(),
                source_db: Some(2),
                pattern: format!("{prefix}:*"),
                target_connection_id: conn.id.clone(),
                target_db: Some(3),
                replace: false,
                delete_source: true,
                confirmed: true,
                confirm_phrase: Some(target_name.into()),
            },
            "live-redis-transfer-del".into(),
            |_| {},
        )
        .await
        .expect("Redis 迁移并删除源键失败");
    println!(
        "[Redis-IO] 迁移+删除源键结果: processed={}, skipped={}, msg={}",
        delete_transfer.processed_keys, delete_transfer.skipped_keys, delete_transfer.message
    );
    assert_eq!(
        delete_transfer.skipped_keys, 1,
        "冲突键应被跳过: {:?}",
        delete_transfer
    );
    assert_eq!(delete_transfer.processed_keys, 4);
    let leftover = core
        .redis_scan_keys(RedisScanInput {
            connection_id: conn.id.clone(),
            pattern: pattern.clone(),
            count: 100,
            db: Some(2),
        })
        .await
        .unwrap();
    assert_eq!(
        leftover.len(),
        1,
        "已迁移键应从 db2 删除，仅剩跳过的冲突键: {leftover:?}"
    );
    let moved3 = core
        .redis_key_detail_in_db(&conn.id, &k_zset, Some(3))
        .await
        .unwrap();
    assert_eq!(moved3.key_type, "zset");

    // 清理测试键
    for db in [0i64, 1, 2, 3] {
        let _ = core
            .redis_delete_keys(oxihelm_types::RedisBatchDeleteInput {
                connection_id: conn.id.clone(),
                db: Some(db),
                keys: vec![conflict_key.clone()],
                confirmed: true,
                confirm_phrase: None,
            })
            .await;
    }
    for db in [1i64, 2, 3] {
        let _ = core
            .redis_delete_keys(oxihelm_types::RedisBatchDeleteInput {
                connection_id: conn.id.clone(),
                db: Some(db),
                keys: all_keys.clone(),
                confirmed: true,
                confirm_phrase: None,
            })
            .await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// MongoDB 集合管理 / 批量 CRUD / 流式 BSON 恢复全链路实测（迭代 G）
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 MongoDB 连接参数"]
async fn live_mongo_crud_and_bson_restore_flow() {
    use oxihelm_types::{
        MongoBulkDeleteInput, MongoBulkInsertInput, MongoBulkUpdateInput,
        MongoCreateCollectionInput, MongoDropCollectionInput, MongoQueryInput,
        MongoRenameCollectionInput, MongoRestoreBsonInput,
    };

    let host = env_or("OXI_LIVE_MONGO_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_MONGO_PORT", "27017")
        .parse()
        .expect("OXI_LIVE_MONGO_PORT 必须是有效端口号");
    let dir = unique_temp_dir("mongo");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#Mongo2026").unwrap();
    let target_name = "本地真机 MongoDB";
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: target_name.into(),
            kind: ConnectionKind::Mongodb,
            env: EnvironmentTag::Dev,
            host,
            port,
            username: None,
            database: None,
            color: Some("#13AA52".into()),
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: None,
        })
        .unwrap();
    let db = format!("oxi_live_g_{}", unique_suffix());
    let base = |c: &str| MongoQueryInput {
        connection_id: conn.id.clone(),
        database: db.clone(),
        collection: c.into(),
        filter_json: None,
        sort_json: None,
        projection_json: None,
        page: Some(1),
        page_size: Some(50),
    };

    // 1) 新建集合
    let created = core
        .mongo_create_collection(MongoCreateCollectionInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect("新建集合失败");
    println!("[Mongo-G] 新建集合: {}", created.message);

    // 2) 批量插入 + 查询
    let inserted = core
        .mongo_bulk_insert(MongoBulkInsertInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            documents_json: r#"[{"name":"a","status":"pending"},{"name":"b","status":"pending"},{"name":"c","status":"active"}]"#.into(),
            ordered: true,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect("批量插入失败");
    assert_eq!(inserted.inserted_count, 3, "{}", inserted.message);
    let pending = core
        .mongo_query_documents(MongoQueryInput {
            filter_json: Some(r#"{"status":"pending"}"#.into()),
            ..base("items")
        })
        .await
        .unwrap();
    assert_eq!(pending.total_count, 2);

    // 3) 批量更新
    let updated = core
        .mongo_bulk_update(MongoBulkUpdateInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            filter_json: r#"{"status":"pending"}"#.into(),
            update_json: r#"{"$set":{"status":"done"}}"#.into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect("批量更新失败");
    assert_eq!(updated.matched_count, 2, "{}", updated.message);
    assert_eq!(updated.modified_count, 2);
    let done = core
        .mongo_query_documents(MongoQueryInput {
            filter_json: Some(r#"{"status":"done"}"#.into()),
            ..base("items")
        })
        .await
        .unwrap();
    assert_eq!(done.total_count, 2);

    // 空筛选 / 非操作符更新必须被服务端拒绝
    assert!(core
        .mongo_bulk_update(MongoBulkUpdateInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            filter_json: "{}".into(),
            update_json: r#"{"$set":{"status":"x"}}"#.into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .is_err());
    assert!(core
        .mongo_bulk_delete(MongoBulkDeleteInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            filter_json: "{}".into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .is_err());

    // 4) 批量删除
    let deleted = core
        .mongo_bulk_delete(MongoBulkDeleteInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            filter_json: r#"{"status":"done"}"#.into(),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect("批量删除失败");
    assert_eq!(deleted.deleted_count, 2, "{}", deleted.message);
    let left = core.mongo_query_documents(base("items")).await.unwrap();
    assert_eq!(left.total_count, 1);

    // 5) 重命名集合
    let renamed = core
        .mongo_rename_collection(MongoRenameCollectionInput {
            connection_id: conn.id.clone(),
            database: db.clone(),
            collection: "items".into(),
            new_name: "items_renamed".into(),
            drop_target: false,
            confirmed: true,
            confirm_phrase: Some(target_name.into()),
        })
        .await
        .expect("重命名集合失败");
    println!("[Mongo-G] 重命名: {}", renamed.message);
    let moved = core
        .mongo_query_documents(base("items_renamed"))
        .await
        .unwrap();
    assert_eq!(moved.total_count, 1);

    // 6) 构造 .bson 与 .bson.gz 夹具并流式恢复
    let docs_bson = {
        let mut bytes = Vec::new();
        for (name, n) in [("x", 1), ("y", 2), ("z", 3)] {
            mongodb::bson::doc! {"name": name, "n": n}
                .to_writer(&mut bytes)
                .unwrap();
        }
        bytes
    };
    let bson_path = dir.join("fixture.bson");
    std::fs::write(&bson_path, &docs_bson).unwrap();
    let gz_docs = {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        for (name, n) in [("g1", 10), ("g2", 20)] {
            mongodb::bson::doc! {"name": name, "n": n}
                .to_writer(&mut encoder)
                .unwrap();
        }
        encoder.finish().unwrap()
    };
    let gz_path = dir.join("fixture.bson.gz");
    std::fs::write(&gz_path, &gz_docs).unwrap();

    let restored = core
        .mongo_restore_bson(
            MongoRestoreBsonInput {
                connection_id: conn.id.clone(),
                database: db.clone(),
                collection: "restored".into(),
                file_path: bson_path.to_string_lossy().into_owned(),
                drop_before: false,
                batch_size: Some(2),
                confirmed: true,
                confirm_phrase: None,
            },
            "live-mongo-restore-1".into(),
            |_| {},
        )
        .await
        .expect("BSON 恢复失败");
    assert_eq!(restored.inserted_count, 3, "{}", restored.message);
    let restored_count = core.mongo_query_documents(base("restored")).await.unwrap();
    assert_eq!(restored_count.total_count, 3);

    // drop_before + .bson.gz：先清空再写入 2 条
    let regz = core
        .mongo_restore_bson(
            MongoRestoreBsonInput {
                connection_id: conn.id.clone(),
                database: db.clone(),
                collection: "restored".into(),
                file_path: gz_path.to_string_lossy().into_owned(),
                drop_before: true,
                batch_size: Some(100),
                confirmed: true,
                confirm_phrase: Some(target_name.into()),
            },
            "live-mongo-restore-2".into(),
            |_| {},
        )
        .await
        .expect("GZ BSON 恢复失败");
    assert_eq!(regz.inserted_count, 2, "{}", regz.message);
    let after_gz = core.mongo_query_documents(base("restored")).await.unwrap();
    assert_eq!(after_gz.total_count, 2);

    // 清理：删除测试集合（L2）
    for coll in ["items_renamed", "restored"] {
        let res = core
            .mongo_drop_collection(MongoDropCollectionInput {
                connection_id: conn.id.clone(),
                database: db.clone(),
                collection: coll.into(),
                confirmed: true,
                confirm_phrase: Some(target_name.into()),
            })
            .await;
        assert!(res.is_ok(), "清理集合 {coll} 失败: {res:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// MySQL/MariaDB mTLS（rustls + PEM 客户端身份）真实握手实测（迭代 G）
// ===========================================================================

#[tokio::test]
#[ignore = "需通过环境变量注入真机 MySQL 连接参数与客户端 PEM 路径"]
async fn live_mysql_mtls_pem_handshake() {
    let host = env_or("OXI_LIVE_MYSQL_HOST", "127.0.0.1");
    let port: u16 = env_or("OXI_LIVE_MYSQL_PORT", "3306")
        .parse()
        .expect("OXI_LIVE_MYSQL_PORT 必须是有效端口号");
    let user = env_or("OXI_LIVE_MYSQL_USER", "oxi_mtls");
    let pass = env_required("OXI_LIVE_MYSQL_PASS");
    let cert_path = env_required("OXI_LIVE_MYSQL_CERT_PATH");
    let key_path = env_required("OXI_LIVE_MYSQL_KEY_PATH");
    let cert_pem = std::fs::read_to_string(&cert_path).expect("读取客户端证书失败");
    let key_pem = std::fs::read_to_string(&key_path).expect("读取客户端私钥失败");

    let dir = unique_temp_dir("mysql_mtls");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LiveVault#MySqlMtls2026").unwrap();

    let make_conn = |name: &str, mtls: bool| {
        core.save_connection(SaveConnectionInput {
            id: None,
            name: name.into(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host: host.clone(),
            port,
            username: Some(user.clone()),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(oxihelm_types::DbSslMode::Required),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: mtls.then(|| cert_pem.clone()),
            ssl_key_pem: mtls.then(|| key_pem.clone()),
            secret_payload: Some(pass.clone()),
        })
        .unwrap()
    };

    // 1) 不携带客户端证书：服务端 REQUIRE X509 必须拒绝（证明认证确实走了 mTLS）
    let no_mtls = make_conn("MySQL no-mTLS", false);
    let denied = core.db_test_connection(&no_mtls.id).await;
    assert!(
        denied.is_err(),
        "REQUIRE X509 用户未带客户端证书时不应连接成功: {denied:?}"
    );

    // 2) 携带 PEM 客户端证书/私钥：rustls 握手与 X509 认证必须通过
    let with_mtls = make_conn("MySQL mTLS", true);
    let ok = core
        .db_test_connection(&with_mtls.id)
        .await
        .expect("MySQL mTLS（rustls + PEM 客户端身份）握手失败");
    println!(
        "[MySQL-mTLS] 握手成功: version={}, elapsed_ms={}, msg={}",
        ok.server_version, ok.elapsed_ms, ok.message
    );
    assert!(ok.ok);
    let _ = std::fs::remove_dir_all(&dir);
}
