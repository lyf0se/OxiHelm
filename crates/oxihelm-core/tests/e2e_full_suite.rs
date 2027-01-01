//! OxiHelm 全链路真实协议端到端集成测试套件。
//!
//! 覆盖：
//! 1. 加密保险库全生命周期与 3 类敏感明文零落盘验证；
//! 2. SQLite 真实建表、2020 行 2000 行截断、NULL 保真与 PROD 环境 L2 红线拦截；
//! 3. RESP 协议本地真实 TCP 回环服务端下的 Redis 探测、SCAN、GET/SET/FLUSHALL 与风控；
//! 4. HTTP API 真实发包、cURL 双向转换、加密请求集合与 PROD POST 红线拦截；
//! 5. 真实 `russh::server`（密码 + Ed25519 私钥双认证）下的 SSH 探测、命令执行、指标采集与交互 PTY 终端全生命周期；
//! 6. BYOK AI 对话（零凭证外泄断言）→ 自动提取代码块风控评级 → 真实联动查询 SQLite 与拦截 L2 SQL 闭环。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, AiChatInput, AiChatMessage, AiProviderKind, ConnectionKind, DbKillSessionInput,
    DbQueryInput, EnvironmentTag, GenerateTestCasesInput, HttpHeader, HttpRequestInput,
    LoadTestInput, LoadTestMode, MitmStartInput, OxiError, RedisCommandInput, RedisScanInput,
    RegisterServiceConnectionInput, RiskLevel, RunTestSuiteInput, RuntimeDeleteServiceInput,
    RuntimeServiceAction, RuntimeServiceActionInput, SaveAiConfigInput, SaveConnectionInput,
    SaveHttpRequestInput, SaveManagedServiceInput, SshExecInput, VaultChangePasswordInput,
    VaultImportInput, VaultImportMode,
};
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::ssh_key::LineEnding;
use russh::keys::{PrivateKey, PublicKey};
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, Pty};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Notify;

fn unique_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir =
        std::env::temp_dir().join(format!("oxihelm_e2e_{tag}_{}_{nanos}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn assert_bytes_absent(haystack: &[u8], needle: &str, label: &str) {
    assert!(
        !haystack
            .windows(needle.len())
            .any(|w| w == needle.as_bytes()),
        "安全断言失败：磁盘文件中检测到明文 {label}"
    );
}

// ===========================================================================
// 1. 加密保险库全生命周期与磁盘零明文测试
// ===========================================================================

#[test]
fn e2e_vault_lifecycle_and_zero_plaintext_disk() {
    let dir = unique_temp_dir("vault");
    let core = OxiHelmCore::open_at(&dir).unwrap();

    // 未初始化前禁止读取/写入
    assert!(!core.overview().unwrap().vault.initialized);
    assert!(core.list_connections().is_err());

    // 主密码过短必须拒绝
    assert!(core.vault_initialize("12345").is_err());

    // 初始化后自动解锁
    let st = core.vault_initialize("OxiE2E#Master99").unwrap();
    assert!(st.initialized && st.unlocked);

    // 写入 3 类敏感凭证
    let db_pass = "db-super-plain-secret-7711";
    let http_token = "bearer-token-plain-secret-8822";
    let ai_key = "sk-deepseek-plain-secret-9933";

    core.save_connection(SaveConnectionInput {
        id: None,
        name: "核心 MySQL".to_string(),
        kind: ConnectionKind::Mysql,
        env: EnvironmentTag::Prod,
        host: "10.0.0.5".to_string(),
        port: 3306,
        username: Some("admin".to_string()),
        database: Some("billing".to_string()),
        color: Some("#EF4444".to_string()),
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: Some(db_pass.to_string()),
    })
    .unwrap();

    core.save_http_request(SaveHttpRequestInput {
        id: None,
        folder: "鉴权".to_string(),
        name: "用户资料".to_string(),
        method: "GET".to_string(),
        url: "https://api.example.com/profile".to_string(),
        headers: vec![HttpHeader {
            key: "Authorization".to_string(),
            value: format!("Bearer {http_token}"),
            enabled: true,
        }],
        body: None,
    })
    .unwrap();

    let ai_view = core
        .ai_save_config(SaveAiConfigInput {
            provider: AiProviderKind::Deepseek,
            base_url: "https://api.deepseek.com/v1".to_string(),
            model: "deepseek-chat".to_string(),
            temperature: 0.2,
            api_key: Some(ai_key.to_string()),
        })
        .unwrap();
    assert!(ai_view.has_api_key);
    assert_eq!(ai_view.api_key_masked.as_deref(), Some("sk-***9933"));

    // 锁定后拒绝一切敏感数据访问
    core.vault_lock().unwrap();
    assert!(!core.vault_status().unwrap().unlocked);
    assert!(core.list_connections().is_err());
    assert!(core.list_http_requests().is_err());
    assert!(core.ai_get_config().is_err());

    // 错密码解锁失败
    assert!(core.vault_unlock("WrongPass#00").is_err());

    // 正确密码恢复解锁并校验数据完整
    core.vault_unlock("OxiE2E#Master99").unwrap();
    assert_eq!(core.list_connections().unwrap().len(), 1);
    assert_eq!(core.list_http_requests().unwrap().len(), 1);
    assert_eq!(
        core.ai_get_config().unwrap().api_key_masked.as_deref(),
        Some("sk-***9933")
    );

    // 逐字节扫描 SQLite 文件及其 WAL（若存在），确保 3 类明文均零落盘
    for file_name in ["oxihelm_vault.db", "oxihelm_vault.db-wal"] {
        let p = dir.join(file_name);
        if p.exists() {
            let bytes = std::fs::read(&p).unwrap();
            assert_bytes_absent(&bytes, db_pass, "连接密码");
            assert_bytes_absent(&bytes, http_token, "HTTP Bearer Token");
            assert_bytes_absent(&bytes, ai_key, "AI API Key");
        }
    }

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 2. SQLite 完整工作台（2000 行截断 + NULL + PROD 红线）
// ===========================================================================

#[tokio::test]
async fn e2e_sqlite_full_workbench_and_prod_guard() {
    let dir = unique_temp_dir("sqlite");
    let db_file = dir.join("orders.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("SqlE2E#2026").unwrap();

    let dev_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "开发订单库".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_file.to_string_lossy().to_string(),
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
        .unwrap();

    let prod_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "生产订单库".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Prod,
            host: db_file.to_string_lossy().to_string(),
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
        .unwrap();

    // 1. 连通性探测返回真实 SQLite 版本
    let ping = core.db_test_connection(&dev_conn.id).await.unwrap();
    assert!(ping.ok);
    assert!(ping.server_version.starts_with("3."));

    // 2. 建表未确认必须拦死
    assert!(core
        .db_execute_query(DbQueryInput {
            connection_id: dev_conn.id.clone(),
            database: None,
            sql: "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    // 3. 确认后建表并插入 2020 行（含 NULL）
    let mut batch = String::from("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT); BEGIN;");
    for i in 1..=2020 {
        if i == 1 {
            batch.push_str("INSERT INTO orders (id, note) VALUES (1, NULL);");
        } else {
            batch.push_str(&format!(
                "INSERT INTO orders (id, note) VALUES ({i}, 'row-{i}');"
            ));
        }
    }
    batch.push_str("COMMIT;");
    core.db_execute_query(DbQueryInput {
        connection_id: dev_conn.id.clone(),
        database: None,
        sql: batch,
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // 4. 对象树包含 orders 表
    let tree = core.db_schema_tree(&dev_conn.id).await.unwrap();
    assert_eq!(tree.databases[0].tables[0].name, "orders");

    // 5. 只读 SELECT 免确认直出，验证 2000 行截断与 NULL 保真
    let select_res = core
        .db_execute_query(DbQueryInput {
            connection_id: dev_conn.id.clone(),
            database: None,
            sql: "SELECT id, note FROM orders ORDER BY id ASC".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(select_res.rows.len(), 2000);
    assert!(select_res.truncated);
    assert!(select_res.rows[0][1].is_null());
    assert_eq!(select_res.rows[1][1], serde_json::json!("row-2"));

    // 6. PROD 连接即使带 WHERE 的 UPDATE 也必须强制升级 L2 口令拦截
    let blocked_wrong = core
        .db_execute_query(DbQueryInput {
            connection_id: prod_conn.id.clone(),
            database: None,
            sql: "UPDATE orders SET note = 'fixed' WHERE id = 1".to_string(),
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
        })
        .await;
    assert!(blocked_wrong.is_err());

    let updated = core
        .db_execute_query(DbQueryInput {
            connection_id: prod_conn.id.clone(),
            database: None,
            sql: "UPDATE orders SET note = 'fixed' WHERE id = 1".to_string(),
            confirmed: true,
            confirm_phrase: Some("生产订单库".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(updated.affected_rows, 1);

    let check = core
        .db_execute_query(DbQueryInput {
            connection_id: prod_conn.id.clone(),
            database: None,
            sql: "SELECT note FROM orders WHERE id = 1".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(check.rows[0][0], serde_json::json!("fixed"));

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 3. Redis RESP2 真实协议回环服务端测试
// ===========================================================================

async fn read_resp_command(
    reader: &mut BufReader<tokio::net::tcp::OwnedReadHalf>,
) -> Option<Vec<String>> {
    let mut line = String::new();
    let n = reader.read_line(&mut line).await.ok()?;
    if n == 0 {
        return None;
    }
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    if let Some(count_str) = trimmed.strip_prefix('*') {
        let count: usize = count_str.parse().ok()?;
        let mut args = Vec::with_capacity(count);
        for _ in 0..count {
            let mut len_line = String::new();
            if reader.read_line(&mut len_line).await.ok()? == 0 {
                return None;
            }
            let byte_len: usize = len_line
                .trim_end_matches(&['\r', '\n'][..])
                .strip_prefix('$')?
                .parse()
                .ok()?;
            let mut buf = vec![0u8; byte_len + 2];
            reader.read_exact(&mut buf).await.ok()?;
            args.push(String::from_utf8_lossy(&buf[..byte_len]).into_owned());
        }
        Some(args)
    } else {
        Some(trimmed.split_whitespace().map(|s| s.to_string()).collect())
    }
}

fn resp_bulk(s: &str) -> String {
    format!("${}\r\n{s}\r\n", s.len())
}

async fn spawn_mock_redis_server() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let store: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::from([(
        "user:1".to_string(),
        "oxihelm".to_string(),
    )])));

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let store = store.clone();
            tokio::spawn(async move {
                let (read_half, mut write_half) = socket.into_split();
                let mut reader = BufReader::new(read_half);
                while let Some(args) = read_resp_command(&mut reader).await {
                    let cmd = args.first().map(|s| s.to_uppercase()).unwrap_or_default();
                    let resp = match cmd.as_str() {
                        "AUTH" | "SELECT" | "CLIENT" => "+OK\r\n".to_string(),
                        "HELLO" => "-ERR unknown command 'HELLO'\r\n".to_string(),
                        "PING" => "+PONG\r\n".to_string(),
                        "INFO" => resp_bulk("# Server\r\nredis_version:7.4.2\r\n"),
                        "SCAN" => {
                            let keys: Vec<String> = store.lock().unwrap().keys().cloned().collect();
                            let mut s = format!("*2\r\n{}*{}\r\n", resp_bulk("0"), keys.len());
                            for k in keys {
                                s.push_str(&resp_bulk(&k));
                            }
                            s
                        }
                        "TYPE" => {
                            let k = args.get(1).map(String::as_str).unwrap_or("");
                            if store.lock().unwrap().contains_key(k) {
                                "+string\r\n".to_string()
                            } else {
                                "+none\r\n".to_string()
                            }
                        }
                        "TTL" => ":3600\r\n".to_string(),
                        "GET" => {
                            let k = args.get(1).map(String::as_str).unwrap_or("");
                            match store.lock().unwrap().get(k).cloned() {
                                Some(v) => resp_bulk(&v),
                                None => "$-1\r\n".to_string(),
                            }
                        }
                        "SET" => {
                            if let (Some(k), Some(v)) = (args.get(1), args.get(2)) {
                                store.lock().unwrap().insert(k.clone(), v.clone());
                            }
                            "+OK\r\n".to_string()
                        }
                        "FLUSHALL" => {
                            store.lock().unwrap().clear();
                            "+OK\r\n".to_string()
                        }
                        _ => "+OK\r\n".to_string(),
                    };
                    if write_half.write_all(resp.as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });

    port
}

#[tokio::test]
async fn e2e_redis_resp_protocol_loopback_and_risk_guard() {
    let port = spawn_mock_redis_server().await;
    let dir = unique_temp_dir("redis");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("RedisE2E#2026").unwrap();

    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "测试 Redis".to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: None,
            database: Some("0".to_string()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some("pass@word:123".to_string()),
        })
        .unwrap();

    // 1. 连通性与版本识别（含特殊字符密码）
    let ping = core.db_test_connection(&conn.id).await.unwrap();
    assert!(ping.ok);
    assert_eq!(ping.server_version, "7.4.2");

    // 2. SCAN 扫描键空间并读取详情
    let keys = core
        .redis_scan_keys(RedisScanInput {
            connection_id: conn.id.clone(),
            pattern: "*".to_string(),
            count: 50,
            db: None,
        })
        .await
        .unwrap();
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].key, "user:1");
    assert_eq!(keys[0].key_type, "string");
    assert_eq!(keys[0].ttl_secs, 3600);

    let detail = core.redis_key_detail(&conn.id, "user:1").await.unwrap();
    assert_eq!(detail.value, serde_json::json!("oxihelm"));

    // 3. GET 只读直出
    let get_res = core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: "GET user:1".to_string(),
            confirmed: false,
            confirm_phrase: None,
            db: None,
        })
        .await
        .unwrap();
    assert_eq!(get_res.output, serde_json::json!("oxihelm"));

    // 4. SET 未确认拦死，确认后放行
    assert!(core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: "SET user:2 rust".to_string(),
            confirmed: false,
            confirm_phrase: None,
            db: None,
        })
        .await
        .is_err());

    let set_res = core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: "SET user:2 rust".to_string(),
            confirmed: true,
            confirm_phrase: None,
            db: None,
        })
        .await
        .unwrap();
    assert_eq!(set_res.output, serde_json::json!("OK"));

    // 5. FLUSHALL 强制需要匹配连接名口令
    assert!(core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: "FLUSHALL".to_string(),
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
            db: None,
        })
        .await
        .is_err());

    let flush_ok = core
        .redis_execute_command(RedisCommandInput {
            connection_id: conn.id.clone(),
            command: "FLUSHALL".to_string(),
            confirmed: true,
            confirm_phrase: Some("测试 Redis".to_string()),
            db: None,
        })
        .await
        .unwrap();
    assert_eq!(flush_ok.output, serde_json::json!("OK"));

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 4. HTTP API + cURL 双向转换 + 加密集合 + PROD 红线测试
// ===========================================================================

#[tokio::test]
async fn e2e_http_curl_encrypted_collection_and_prod_guard() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = if req.starts_with("POST ") {
                r#"{"status":"created"}"#
            } else {
                r#"{"status":"ok"}"#
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let dir = unique_temp_dir("http");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("HttpE2E#2026").unwrap();

    let raw_curl =
        format!("curl -u demo:pwd \\\n  --json '{{\"name\":\"oxi\"}}' \\\n  http://{addr}/orders");
    let parsed = core.http_parse_curl(&raw_curl).unwrap();
    assert_eq!(parsed.method, "POST");
    assert!(parsed
        .headers
        .iter()
        .any(|h| h.key == "Authorization" && h.value.starts_with("Basic ")));

    let saved = core
        .save_http_request(SaveHttpRequestInput {
            id: None,
            folder: "订单接口".to_string(),
            name: "创建订单".to_string(),
            method: parsed.method.clone(),
            url: parsed.url.clone(),
            headers: parsed.headers.clone(),
            body: parsed.body.clone(),
        })
        .unwrap();
    assert_eq!(core.list_http_requests().unwrap().len(), 1);

    let exported = core.http_export_curl(&parsed);
    assert!(exported.contains("curl -X POST"));

    // DEV GET 免确认直出
    let get_resp = core
        .http_send_request(HttpRequestInput {
            id: None,
            name: "健康探测".to_string(),
            method: "GET".to_string(),
            url: format!("http://{addr}/health"),
            headers: vec![],
            body: None,
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(get_resp.status, 200);
    assert!(get_resp.is_json);

    // PROD POST 未确认或错口令均必须拦死
    assert!(core
        .http_send_request(HttpRequestInput {
            id: Some(saved.id.clone()),
            name: "创建订单".to_string(),
            method: "POST".to_string(),
            url: parsed.url.clone(),
            headers: parsed.headers.clone(),
            body: parsed.body.clone(),
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Prod,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    assert!(core
        .http_send_request(HttpRequestInput {
            id: Some(saved.id),
            name: "创建订单".to_string(),
            method: "POST".to_string(),
            url: parsed.url.clone(),
            headers: parsed.headers.clone(),
            body: parsed.body.clone(),
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Prod,
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
        })
        .await
        .is_err());

    // 匹配正确目标名后真实发送成功
    let post_resp = core
        .http_send_request(HttpRequestInput {
            id: None,
            name: "创建订单".to_string(),
            method: "POST".to_string(),
            url: parsed.url,
            headers: parsed.headers,
            body: parsed.body,
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Prod,
            confirmed: true,
            confirm_phrase: Some("创建订单".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(post_resp.status, 200);
    assert!(post_resp.body.contains("created"));

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 5. 真实 russh::server 端到端测试（密码 + 私钥 + PTY 终端 + 指标 + 风控）
// ===========================================================================

#[derive(Clone)]
struct MockSshServer {
    allowed_pubkey: PublicKey,
    resized: Arc<Mutex<Option<(u32, u32)>>>,
}

impl russh::server::Server for MockSshServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl russh::server::Handler for MockSshServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == "root" && password == "oxi-ssh-pass" {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user == "root" && key.public_key.key_data() == self.allowed_pubkey.key_data() {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _pix_w: u32,
        _pix_h: u32,
        _modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_success(channel);
        let _ = session.data(channel, &b"OXI_SHELL_READY\r\n"[..]);
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        cols: u32,
        rows: u32,
        _pix_w: u32,
        _pix_h: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Ok(mut g) = self.resized.lock() {
            *g = Some((cols, rows));
        }
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let mut echoed = b"ECHO:".to_vec();
        echoed.extend_from_slice(data);
        let _ = session.data(channel, echoed);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(data);
        let _ = session.channel_success(channel);
        let out = if cmd.contains("uname -srm") {
            "Linux 6.8.0-oxihelm x86_64\n"
        } else if cmd.contains("HOST=$(hostname") {
            "HOST=oxi-node-1\nKERN=6.8.0-oxihelm\nUP=up 3 days\nLOAD=0.10 0.20 0.30\nCORES=8\nMEM=16384 4096\nDISK=40G/200G (20%)\n"
        } else {
            "EXEC_OK\n"
        };
        let _ = session.data(channel, out.as_bytes());
        let _ = session.exit_status_request(channel, 0);
        let _ = session.eof(channel);
        let _ = session.close(channel);
        Ok(())
    }
}

#[tokio::test]
async fn e2e_real_russh_server_terminal_exec_metrics_and_auth() {
    let host_key = PrivateKey::from(Ed25519Keypair::from_seed(&[11u8; 32]));
    let client_key = PrivateKey::from(Ed25519Keypair::from_seed(&[22u8; 32]));
    let client_pem = client_key.to_openssh(LineEnding::LF).unwrap().to_string();

    let mut srv_cfg = russh::server::Config::default();
    srv_cfg.keys.push(host_key);
    srv_cfg.auth_rejection_time = Duration::from_millis(50);
    let srv_cfg = Arc::new(srv_cfg);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let resized = Arc::new(Mutex::new(None));
    let mut mock_server = MockSshServer {
        allowed_pubkey: client_key.public_key().clone(),
        resized: resized.clone(),
    };
    let (sh_tx, sh_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let running = mock_server.run_on_socket(srv_cfg, &listener);
        let _ = sh_tx.send(running.handle());
        let _ = running.await;
    });
    let shutdown = sh_rx.await.unwrap();

    let dir = unique_temp_dir("ssh");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("SshE2E#2026").unwrap();

    // 1. 密码认证连接
    let pass_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "测试SSH密码".to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: Some("root".to_string()),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some("oxi-ssh-pass".to_string()),
        })
        .unwrap();

    let pass_test = core.ssh_test_connection(&pass_conn.id).await.unwrap();
    assert!(pass_test.ok);
    assert!(pass_test.host_fingerprint.starts_with("SHA256:"));
    assert!(pass_test.remote_os.contains("oxihelm"));

    // 2. 结构化 PEM 私钥认证连接
    let key_payload = serde_json::json!({
        "authType": "private_key",
        "privateKey": client_pem,
        "passphrase": null
    })
    .to_string();
    let key_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "测试SSH私钥".to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: Some("root".to_string()),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some(key_payload),
        })
        .unwrap();

    let key_test = core.ssh_test_connection(&key_conn.id).await.unwrap();
    assert!(key_test.ok);
    assert_eq!(key_test.host_fingerprint, pass_test.host_fingerprint);

    // 3. 无代理主机资源指标采集
    let metrics = core.ssh_host_metrics(&pass_conn.id).await.unwrap();
    assert_eq!(metrics.hostname, "oxi-node-1");
    assert_eq!(metrics.cpu_cores, 8);
    assert_eq!(metrics.mem_total_mb, 16384);
    assert_eq!(metrics.mem_used_mb, 4096);
    assert_eq!(metrics.disk_summary, "40G/200G (20%)");

    // 4. 一次性命令执行（L0 只读放行，L2 rm -rf 拦截）
    let exec_ok = core
        .ssh_exec_command(SshExecInput {
            connection_id: pass_conn.id.clone(),
            command: "df -h".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(exec_ok.exit_code, 0);
    assert!(exec_ok.stdout.contains("EXEC_OK"));

    assert!(core
        .ssh_exec_command(SshExecInput {
            connection_id: pass_conn.id.clone(),
            command: "rm -rf /opt/data".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    // 5. 交互式 PTY 终端全生命周期（开会话 → 收就绪串 → 写命令 → 收回显 → resize → 关闭）
    let captured = Arc::new(Mutex::new(Vec::<u8>::new()));
    let closed_notify = Arc::new(Notify::new());

    let cap_cb = captured.clone();
    let close_cb = closed_notify.clone();
    let opened = core
        .ssh_open_terminal(
            &pass_conn.id,
            100,
            30,
            Arc::new(move |chunk| {
                cap_cb.lock().unwrap().extend_from_slice(&chunk);
            }),
            Arc::new(move |_reason| {
                close_cb.notify_one();
            }),
        )
        .await
        .unwrap();

    core.ssh_write_terminal(&opened.session_id, b"ping-pty".to_vec())
        .await
        .unwrap();
    core.ssh_resize_terminal(&opened.session_id, 132, 42)
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(120)).await;
    let output_text = String::from_utf8_lossy(&captured.lock().unwrap()).into_owned();
    assert!(
        output_text.contains("OXI_SHELL_READY"),
        "未收到 Shell 就绪欢迎输出: {output_text}"
    );
    assert!(
        output_text.contains("ECHO:ping-pty"),
        "未收到 PTY 写入回显输出: {output_text}"
    );
    assert_eq!(*resized.lock().unwrap(), Some((132, 42)));

    core.ssh_close_terminal(&opened.session_id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), closed_notify.notified())
        .await
        .expect("关闭终端会话后未收到关闭事件回调");

    shutdown.shutdown("test done".to_string());
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 6. BYOK AI → 零密码外泄 → 自动提取风险建议 → 真实 SQLite 联动闭环
// ===========================================================================

#[tokio::test]
async fn e2e_byok_ai_to_real_sqlite_execution_loop() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured_body = Arc::new(Mutex::new(String::new()));
    let cap_srv = captured_body.clone();

    tokio::spawn(async move {
        // 接收 2 次请求：1 次 test_provider_connection，1 次 ai_chat
        for idx in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(req.contains("Bearer sk-e2e-ai-secret"));
            if idx == 1 {
                *cap_srv.lock().unwrap() = req;
            }
            let reply_content = if idx == 0 {
                "OK"
            } else {
                "先安全查询：\n```sql\nSELECT name FROM products ORDER BY id ASC LIMIT 10;\n```\n高危清理：\n```sql\nDELETE FROM products;\n```"
            };
            let body = serde_json::json!({
                "model": "deepseek-chat",
                "choices": [{
                    "message": { "role": "assistant", "content": reply_content }
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let dir = unique_temp_dir("ai_loop");
    let db_file = dir.join("shop.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("AiLoop#2026").unwrap();

    let conn_secret = "MUST_NEVER_LEAK_TO_LLM_4455";
    let sqlite_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "商城 SQLite".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_file.to_string_lossy().to_string(),
            port: 0,
            username: Some("shop_user".to_string()),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some(conn_secret.to_string()),
        })
        .unwrap();

    // 预灌业务数据
    core.db_execute_query(DbQueryInput {
        connection_id: sqlite_conn.id.clone(),
        database: None,
        sql: "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO products (name) VALUES ('OxiHelm');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // 保存并测试 AI 配置
    core.ai_save_config(SaveAiConfigInput {
        provider: AiProviderKind::Deepseek,
        base_url: format!("http://{addr}/v1"),
        model: "deepseek-chat".to_string(),
        temperature: 0.1,
        api_key: Some("sk-e2e-ai-secret".to_string()),
    })
    .unwrap();
    let test_msg = core.ai_test_config().await.unwrap();
    assert!(test_msg.contains("连接成功"));

    // 发起带连接上下文的对话
    let reply = core
        .ai_chat(AiChatInput {
            messages: vec![AiChatMessage {
                role: "user".to_string(),
                content: "查询商城产品表".to_string(),
            }],
            connection_id: Some(sqlite_conn.id.clone()),
            extra_context: None,
        })
        .await
        .unwrap();

    // 安全断言：发往大模型的请求绝不得携带数据库连接密码明文
    let sent = captured_body.lock().unwrap().clone();
    assert!(
        !sent.contains(conn_secret),
        "安全红线违规：连接密码明文被发送至大模型接口！"
    );

    assert_eq!(reply.actions.len(), 2);
    assert_eq!(reply.actions[0].domain, ActionDomain::Sql);
    assert_eq!(reply.actions[0].assessment.level, RiskLevel::L0ReadOnly);
    assert_eq!(reply.actions[1].assessment.level, RiskLevel::L2Destructive);

    // 联动执行 AI 返回的 L0 SELECT，直接查出真实 SQLite 数据
    let query_res = core
        .db_execute_query(DbQueryInput {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            sql: reply.actions[0].command.clone(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(query_res.rows[0][0], serde_json::json!("OxiHelm"));

    // 联动验证 AI 返回的 L2 DELETE 未经口令确认绝不可能执行
    assert!(core
        .db_execute_query(DbQueryInput {
            connection_id: sqlite_conn.id,
            database: None,
            sql: reply.actions[1].command.clone(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 7. Phase 2.1 本地离线工具箱全链路端到端测试（端口查杀风控 + 加密 2FA + 开发工具）
// ===========================================================================

#[tokio::test]
async fn e2e_toolbox_ports_totp_and_devtools_flow() {
    use oxihelm_types::{KillProcessInput, PasswordGenOptions, SaveTotpInput, TotpAlgorithm};

    struct ChildGuard(Option<std::process::Child>);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    let dir = unique_temp_dir("toolbox");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ToolboxPass#2026").unwrap();

    // 1. 加密 2FA TOTP 全闭环 + 磁盘零明文密钥校验
    let secret = "JBSWY3DPEHPK3PXPOXIHELM2";
    let parsed = core
        .toolbox_parse_otpauth_uri(&format!(
            "otpauth://totp/OxiHelm:tester@local?secret={secret}&issuer=OxiHelm&algorithm=SHA1&digits=6&period=30"
        ))
        .unwrap();
    assert_eq!(parsed.issuer, "OxiHelm");
    assert_eq!(parsed.secret_base32, secret);

    let saved = core
        .toolbox_save_totp(SaveTotpInput {
            id: None,
            issuer: parsed.issuer,
            account: parsed.account,
            secret_base32: parsed.secret_base32,
            algorithm: TotpAlgorithm::Sha1,
            digits: 6,
            period: 30,
        })
        .unwrap();

    let raw_db = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
    assert_bytes_absent(&raw_db, secret, "2FA Base32 密钥");

    let codes = core.toolbox_list_totp_codes().unwrap();
    assert_eq!(codes.len(), 1);
    assert_eq!(codes[0].code.len(), 6);
    assert_eq!(codes[0].algorithm, TotpAlgorithm::Sha1);
    assert!(codes[0].code.chars().all(|c| c.is_ascii_digit()));
    assert!(codes[0].remaining_secs >= 1 && codes[0].remaining_secs <= 30);

    // 留空密钥更新账号信息，应保留原加密密钥并可正常计算动态口令
    let updated = core
        .toolbox_save_totp(SaveTotpInput {
            id: Some(saved.id.clone()),
            issuer: "OxiHelm".to_string(),
            account: "ops@local".to_string(),
            secret_base32: String::new(),
            algorithm: TotpAlgorithm::Sha1,
            digits: 6,
            period: 30,
        })
        .unwrap();
    assert_eq!(updated.id, saved.id);
    let codes_after_update = core.toolbox_list_totp_codes().unwrap();
    assert_eq!(codes_after_update.len(), 1);
    assert_eq!(codes_after_update[0].account, "ops@local");
    assert_eq!(codes_after_update[0].algorithm, TotpAlgorithm::Sha1);
    assert_eq!(codes_after_update[0].code.len(), 6);

    core.toolbox_delete_totp(&saved.id).unwrap();
    assert!(core.toolbox_list_totp_codes().unwrap().is_empty());

    // 2. 真实回环 TCP 监听 + TCP 探测 + 本机端口列表扫描
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let listen_port = listener.local_addr().unwrap().port();
    let probe = core
        .toolbox_probe_tcp("127.0.0.1", listen_port, 2000)
        .await
        .unwrap();
    assert!(probe.reachable);

    let found_ports = core.toolbox_list_ports(Some(listen_port), None).unwrap();
    assert!(
        found_ports.iter().any(|p| p.port == listen_port),
        "端口扫描未发现当前进程监听的真实回环端口 {listen_port}"
    );
    drop(listener);

    // 3. 孤立占位子进程：验证 L1/L2 风控拦截与正确口令强杀闭环（无黑框、自动清理）
    #[cfg(target_os = "windows")]
    let mut spawn_cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("powershell");
        c.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"]);
        c.creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut spawn_cmd = {
        let mut c = std::process::Command::new("sleep");
        c.arg("30");
        c
    };

    let child = spawn_cmd.spawn().unwrap();
    let pid = child.id();
    let mut guard = ChildGuard(Some(child));

    // 未确认 L1 拦截
    assert!(matches!(
        core.toolbox_kill_process(KillProcessInput {
            pid,
            process_name: "dummy".to_string(),
            force: false,
            confirmed: false,
            confirm_phrase: None,
        }),
        Err(oxihelm_types::OxiError::RiskBlocked(_))
    ));

    // L2 强杀错误口令拦截
    assert!(matches!(
        core.toolbox_kill_process(KillProcessInput {
            pid,
            process_name: "dummy".to_string(),
            force: true,
            confirmed: true,
            confirm_phrase: Some("WRONG_PID".to_string()),
        }),
        Err(oxihelm_types::OxiError::RiskBlocked(_))
    ));

    // 正确口令 `PID:<pid>` 放行终止
    let killed = core
        .toolbox_kill_process(KillProcessInput {
            pid,
            process_name: "dummy".to_string(),
            force: true,
            confirmed: true,
            confirm_phrase: Some(format!("PID:{pid}")),
        })
        .unwrap();
    assert_eq!(killed.pid, pid);

    // 等待子进程退出确认无残留
    let mut exited = false;
    if let Some(child_ref) = guard.0.as_mut() {
        for _ in 0..30 {
            if let Ok(Some(_)) = child_ref.try_wait() {
                exited = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    assert!(exited, "目标占位子进程 {pid} 在强杀后未按预期退出");
    guard.0 = None;

    // 4. 离线开发工具校验（哈希 / 密码 / UUID / JWT）
    let digest = core.toolbox_compute_hashes("hello");
    assert_eq!(
        digest.sha256,
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
    let pwds = core
        .toolbox_generate_passwords(PasswordGenOptions {
            length: 16,
            count: 2,
            uppercase: true,
            lowercase: true,
            digits: true,
            symbols: true,
        })
        .unwrap();
    assert_eq!(pwds.len(), 2);
    assert_eq!(pwds[0].len(), 16);
    assert_eq!(core.toolbox_generate_uuids(3).len(), 3);

    // JWT 合法解码验证
    let jwt_res = core
        .toolbox_decode_jwt("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJveGloZWxtIn0.sig")
        .unwrap();
    assert_eq!(jwt_res.algorithm.as_deref(), Some("HS256"));
    assert_eq!(
        jwt_res.payload.get("sub").and_then(|v| v.as_str()),
        Some("oxihelm")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 8. 高并发 HTTP 压测引擎、L1/L2 风控红线拦截与报告生成端到端测试
// ===========================================================================

#[tokio::test]
async fn e2e_http_load_test_risk_guard_and_report() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hit_count = Arc::new(AtomicUsize::new(0));
    let hit_clone = Arc::clone(&hit_count);

    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let counter = Arc::clone(&hit_clone);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                counter.fetch_add(1, Ordering::Relaxed);
                let body = r#"{"ok":true,"engine":"oxihelm"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let dir = unique_temp_dir("loadtest");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("LoadTestE2E#2026").unwrap();

    let url = format!("http://{addr}/health");
    let base = LoadTestInput {
        name: "健康接口压测".to_string(),
        method: "GET".to_string(),
        url,
        headers: vec![],
        body: None,
        mode: LoadTestMode::TotalRequests,
        concurrency: 5,
        total_requests: Some(25),
        duration_secs: None,
        ramp_up_secs: Some(0),
        timeout_ms: Some(5000),
        follow_redirects: false,
        env: EnvironmentTag::Dev,
        confirmed: false,
        confirm_phrase: None,
    };

    // 1. DEV + VU=5 未确认必须被 L1 拦截
    assert!(core.test_run_load_test(base.clone()).await.is_err());

    // 2. DEV + VU=5 确认后成功执行 25 次并发请求
    let mut ok_input = base.clone();
    ok_input.confirmed = true;
    let res = core.test_run_load_test(ok_input).await.unwrap();
    assert_eq!(res.total_requests, 25);
    assert_eq!(res.success_count, 25);
    assert_eq!(res.error_count, 0);
    assert!(res.qps > 0.0);
    assert!(res.markdown_report.contains("QPS"));
    assert!(res.markdown_report.contains("P95"));

    // 3. DEV + VU=50 无口令或错口令必须被 L2 拦截
    let mut high_vu = base.clone();
    high_vu.concurrency = 50;
    high_vu.confirmed = true;
    assert!(core.test_run_load_test(high_vu.clone()).await.is_err());
    high_vu.confirm_phrase = Some("WRONG".to_string());
    assert!(core.test_run_load_test(high_vu).await.is_err());

    // 4. PROD + VU=5 无口令必须被 L2 拦截，匹配正确目标名后放行成功
    let mut prod_input = base;
    prod_input.env = EnvironmentTag::Prod;
    prod_input.total_requests = Some(10);
    prod_input.confirmed = true;
    assert!(core.test_run_load_test(prod_input.clone()).await.is_err());
    prod_input.confirm_phrase = Some("健康接口压测".to_string());
    let prod_res = core.test_run_load_test(prod_input).await.unwrap();
    assert_eq!(prod_res.total_requests, 10);
    assert_eq!(prod_res.success_count, 10);
    assert_eq!(hit_count.load(Ordering::Relaxed), 35);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 9. 本地 MITM 抓包 → 检视明细 → 导出 cURL → 一键回放到 API（含 PROD 风控）
// ===========================================================================

#[tokio::test]
async fn e2e_mitm_capture_to_api_replay_and_curl() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"captured":true,"orderId":"OX-2026"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let dir = unique_temp_dir("mitm");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("MitmE2E#2026").unwrap();

    // 1. 首次查询自动生成根 CA 并落盘
    let init_status = core.mitm_status().unwrap();
    assert!(!init_status.running);
    assert!(init_status.ca.fingerprint_sha256.contains(':'));
    assert!(std::path::Path::new(&init_status.ca.cert_path).exists());

    // 2. 启动随机端口 MITM 代理并发送真实 POST 流量
    let started = core
        .mitm_start(MitmStartInput {
            port: 0,
            max_entries: Some(100),
            allow_insecure_upstream: false,
            set_system_proxy: false,
        })
        .await
        .unwrap();
    assert!(started.running);

    let proxy_url = format!("http://127.0.0.1:{}", started.port);
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(&proxy_url).unwrap())
        .build()
        .unwrap();
    let target_url = format!("http://{addr}/api/capture-check");
    let req_body = r#"{"item":"oxi-plan","qty":2}"#;
    let proxied_resp = client
        .post(&target_url)
        .header("X-Client", "oxihelm-e2e")
        .header("Content-Type", "application/json")
        .body(req_body)
        .send()
        .await
        .unwrap();
    assert_eq!(proxied_resp.status().as_u16(), 200);
    assert!(proxied_resp.text().await.unwrap().contains("OX-2026"));

    // 3. 校验捕获列表与详情
    let list = core.mitm_list_entries(None);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].method, "POST");
    assert_eq!(list[0].status, 200);

    let detail = core.mitm_get_entry_detail(&list[0].id).unwrap();
    assert_eq!(detail.req_body.as_deref(), Some(req_body));
    assert!(detail.resp_is_json);
    assert!(detail
        .req_headers
        .iter()
        .any(|h| h.key.eq_ignore_ascii_case("x-client") && h.value == "oxihelm-e2e"));

    // 4. 基于捕获明细组装回放请求并导出 cURL，同时验证 PROD POST 红线拦截
    let replay_req = HttpRequestInput {
        id: None,
        name: "抓包回放订单接口".to_string(),
        method: detail.summary.method.clone(),
        url: detail.summary.url.clone(),
        headers: detail
            .req_headers
            .into_iter()
            .filter(|h| {
                !h.key.eq_ignore_ascii_case("host") && !h.key.eq_ignore_ascii_case("content-length")
            })
            .collect(),
        body: detail.req_body,
        timeout_ms: Some(5000),
        follow_redirects: false,
        env: EnvironmentTag::Prod,
        confirmed: false,
        confirm_phrase: None,
    };
    let curl = core.http_export_curl(&replay_req);
    assert!(curl.contains("curl -X POST"));
    assert!(curl.contains("capture-check"));

    // PROD 未确认必须拦截
    assert!(core.http_send_request(replay_req.clone()).await.is_err());

    // 输入正确口令后成功回放
    let mut confirmed_replay = replay_req;
    confirmed_replay.confirmed = true;
    confirmed_replay.confirm_phrase = Some("抓包回放订单接口".to_string());
    let replayed = core.http_send_request(confirmed_replay).await.unwrap();
    assert_eq!(replayed.status, 200);
    assert!(replayed.body.contains("OX-2026"));

    // 5. 清空记录并停止代理
    assert_eq!(core.mitm_clear_entries(), 1);
    let stopped = core.mitm_stop().unwrap();
    assert!(!stopped.running);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 10. AI / 离线自动化测试用例生成、断言执行与 PROD 红线端到端测试
// ===========================================================================

#[tokio::test]
async fn e2e_ai_test_case_generation_assertion_runner_and_prod_guard() {
    // 本地 API 目标服务
    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = api_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status_line, body) = if req.contains("__oxihelm_not_found_probe") {
                    ("404 Not Found", r#"{"error":"missing"}"#)
                } else if !req
                    .to_ascii_lowercase()
                    .contains("authorization: bearer e2e-secret")
                {
                    ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
                } else {
                    ("200 OK", r#"{"ok":true,"data":{"count":3}}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    // 本地 Mock AI 服务：断言绝不会收到明文 Authorization 令牌
    let ai_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ai_addr = ai_listener.local_addr().unwrap();
    let target_url = format!("http://{api_addr}/api/items");
    let target_url_for_ai = target_url.clone();
    let ai_server = tokio::spawn(async move {
        let (mut sock, _) = ai_listener.accept().await.unwrap();
        let mut buf = [0u8; 8192];
        let n = sock.read(&mut buf).await.unwrap();
        let raw_req = String::from_utf8_lossy(&buf[..n]);
        assert!(
            !raw_req.contains("e2e-secret"),
            "敏感 Authorization 令牌外泄！"
        );
        assert!(raw_req.contains("***REDACTED***"));

        let cases_json = serde_json::json!([
            {
                "name": "AI 正向查询",
                "category": "positive",
                "description": "验证返回 count=3",
                "method": "GET",
                "url": target_url_for_ai,
                "headers": [{"key": "Authorization", "value": "***REDACTED***", "enabled": true}],
                "body": null,
                "assertions": [
                    {"kind": "status_equals", "target": null, "expected": "200"},
                    {"kind": "json_path_equals", "target": "$.data.count", "expected": "3"}
                ]
            },
            {
                "name": "AI 故意失败断言校验",
                "category": "negative",
                "description": "验证断言引擎准确报告不匹配",
                "method": "GET",
                "url": target_url_for_ai,
                "headers": [{"key": "Authorization", "value": "***REDACTED***", "enabled": true}],
                "body": null,
                "assertions": [
                    {"kind": "json_path_equals", "target": "$.data.count", "expected": "999"}
                ]
            }
        ])
        .to_string();
        let body = serde_json::json!({
            "model": "mock-ai-2.5",
            "choices": [{"message": {"role": "assistant", "content": cases_json}}]
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    });

    let dir = unique_temp_dir("testsuite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("SuiteE2E#2026").unwrap();

    let auth_header = HttpHeader {
        key: "Authorization".to_string(),
        value: "Bearer e2e-secret".to_string(),
        enabled: true,
    };

    // 1. 离线模板生成并真实执行（DEV 只读免确认，4/4 全绿）
    let offline = core
        .test_generate_cases(GenerateTestCasesInput {
            name: "商品列表".to_string(),
            method: "GET".to_string(),
            url: target_url.clone(),
            headers: vec![auth_header.clone()],
            body: None,
            sample_response_status: Some(200),
            sample_response_body: Some(r#"{"ok":true}"#.to_string()),
            use_ai: false,
        })
        .await
        .unwrap();
    assert_eq!(offline.source, "offline_template");
    assert_eq!(offline.cases.len(), 4);

    let offline_report = core
        .test_run_suite(RunTestSuiteInput {
            suite_name: "商品离线回归".to_string(),
            cases: offline.cases,
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(offline_report.passed_cases, 4);
    assert_eq!(offline_report.failed_cases, 0);
    assert!(offline_report.markdown_report.contains("100.00%"));

    // 2. 配置 BYOK AI 生成用例（校验脱敏与失败断言识别）
    core.ai_save_config(SaveAiConfigInput {
        provider: AiProviderKind::Custom,
        base_url: format!("http://{ai_addr}/v1"),
        model: "mock-ai-2.5".to_string(),
        temperature: 0.2,
        api_key: Some("sk-e2e-suite".to_string()),
    })
    .unwrap();

    let ai_gen = core
        .test_generate_cases(GenerateTestCasesInput {
            name: "商品列表".to_string(),
            method: "GET".to_string(),
            url: target_url,
            headers: vec![auth_header],
            body: None,
            sample_response_status: Some(200),
            sample_response_body: Some(r#"{"ok":true,"data":{"count":3}}"#.to_string()),
            use_ai: true,
        })
        .await
        .unwrap();
    assert_eq!(ai_gen.source, "ai");
    assert_eq!(ai_gen.cases.len(), 2);

    // 3. PROD 环境运行套件：未确认/错口令必须被 L2 拦死，匹配目标名后放行执行
    let prod_input = RunTestSuiteInput {
        suite_name: "线上商品回归".to_string(),
        cases: ai_gen.cases.clone(),
        timeout_ms: Some(5000),
        follow_redirects: false,
        env: EnvironmentTag::Prod,
        confirmed: false,
        confirm_phrase: None,
    };
    assert!(core.test_run_suite(prod_input.clone()).await.is_err());

    let mut wrong_phrase = prod_input.clone();
    wrong_phrase.confirmed = true;
    wrong_phrase.confirm_phrase = Some("WRONG".to_string());
    assert!(core.test_run_suite(wrong_phrase).await.is_err());

    let mut ok_prod = prod_input;
    ok_prod.confirmed = true;
    ok_prod.confirm_phrase = Some("线上商品回归".to_string());
    let ai_report = core.test_run_suite(ok_prod).await.unwrap();
    assert_eq!(ai_report.total_cases, 2);
    assert_eq!(ai_report.passed_cases, 1);
    assert_eq!(ai_report.failed_cases, 1);
    assert!(ai_report.markdown_report.contains("50.00%"));

    ai_server.await.unwrap();
    api_server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 11. 本地软件服务管理、L1/L2 风控、环境巡检与一键加密建连端到端测试
// ===========================================================================

#[tokio::test]
async fn e2e_runtime_service_lifecycle_risk_guard_and_register_connection() {
    let dir = unique_temp_dir("runtime");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("RuntimeE2E#2026").unwrap();

    // 1. 本机运行环境巡检与模板清单
    let envs = core.runtime_detect_environments().await;
    assert_eq!(envs.len(), 12);
    assert!(envs.iter().any(|e| e.id == "rustc" && e.installed));
    let templates = core.runtime_service_templates();
    assert_eq!(templates.len(), 6);

    // 2. 创建本地托管服务并校验 L1/L2 强制风控
    #[cfg(target_os = "windows")]
    let (cmd, args) = (
        "cmd".to_string(),
        vec![
            "/C".to_string(),
            "echo OXI_E2E_SVC_OK & ping -n 31 127.0.0.1 >NUL".to_string(),
        ],
    );
    #[cfg(not(target_os = "windows"))]
    let (cmd, args) = (
        "sh".to_string(),
        vec![
            "-c".to_string(),
            "echo OXI_E2E_SVC_OK; sleep 30".to_string(),
        ],
    );

    let saved = core
        .runtime_save_service(SaveManagedServiceInput {
            id: None,
            name: "核心测试服务".to_string(),
            category: "研发辅助".to_string(),
            command: cmd,
            args,
            working_dir: None,
            port: None,
            env_vars: vec![],
            notes: None,
        })
        .unwrap();

    // 未确认启动必须被 L1 拦截
    assert!(core
        .runtime_service_action(RuntimeServiceActionInput {
            service_id: saved.id.clone(),
            action: RuntimeServiceAction::Start,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    // 确认启动成功并验证实时日志
    core.runtime_service_action(RuntimeServiceActionInput {
        service_id: saved.id.clone(),
        action: RuntimeServiceAction::Start,
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let mut seen_log = false;
    let mut last_lines = Vec::new();
    for _ in 0..100 {
        let log_res = core.runtime_service_logs(&saved.id, 100);
        if log_res.lines.iter().any(|l| l.contains("OXI_E2E_SVC_OK")) {
            seen_log = true;
            break;
        }
        last_lines = log_res.lines;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        seen_log,
        "未捕获托管服务输出 OXI_E2E_SVC_OK，实际日志: {last_lines:?}"
    );

    // 停止服务（L1）
    core.runtime_service_action(RuntimeServiceActionInput {
        service_id: saved.id.clone(),
        action: RuntimeServiceAction::Stop,
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // 删除服务：无口令/错口令必须被 L2 拦截
    assert!(core
        .runtime_delete_service(RuntimeDeleteServiceInput {
            service_id: saved.id.clone(),
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
        })
        .is_err());

    core.runtime_delete_service(RuntimeDeleteServiceInput {
        service_id: saved.id,
        confirmed: true,
        confirm_phrase: Some("核心测试服务".to_string()),
    })
    .unwrap();
    assert!(core.runtime_list_services().await.unwrap().is_empty());

    // 3. 一键注册本地数据库服务至加密保险库并验证零明文落盘
    let pg_secret = "SuperPgSecret#999";
    let registered = core
        .runtime_register_connection(RegisterServiceConnectionInput {
            name: "本地模板 PG".to_string(),
            kind: ConnectionKind::Postgres,
            host: "127.0.0.1".to_string(),
            port: 5432,
            username: Some("postgres".to_string()),
            database: Some("postgres".to_string()),
            password: Some(pg_secret.to_string()),
        })
        .unwrap();
    assert_eq!(registered.kind, ConnectionKind::Postgres);
    assert_eq!(core.list_connections().unwrap().len(), 1);
    let raw_vault = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
    assert_bytes_absent(&raw_vault, pg_secret, "模板注册 PG 密码");

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 12. E2EE .oxhvault 加密导出/恢复风控闭环与 MCP 客户端配置生成测试
// ===========================================================================

#[test]
fn e2e_vault_e2ee_backup_restore_and_mcp_config() {
    let src_dir = unique_temp_dir("oxhvault_src");
    let dst_dir = unique_temp_dir("oxhvault_dst");

    let src = OxiHelmCore::open_at(&src_dir).unwrap();
    src.vault_initialize("SrcCorePass#2026").unwrap();
    let secret = "CoreBackupSecret!1234";
    src.save_connection(SaveConnectionInput {
        id: None,
        name: "导出示例连接".to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: "./demo.db".to_string(),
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
        secret_payload: Some(secret.to_string()),
    })
    .unwrap();

    let exported = src.vault_export_bundle("BackupStrong#99").unwrap();
    assert_eq!(exported.connections_count, 1);
    assert!(!exported.bundle_json.contains(secret));
    assert!(!exported.bundle_json.contains("导出示例连接"));

    let dst = OxiHelmCore::open_at(&dst_dir).unwrap();
    dst.vault_initialize("DstCorePass#2026").unwrap();
    dst.save_connection(SaveConnectionInput {
        id: None,
        name: "本机原有连接".to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: "./origin.db".to_string(),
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
    .unwrap();

    assert!(dst
        .vault_import_bundle(VaultImportInput {
            bundle_json: exported.bundle_json.clone(),
            backup_password: "BackupStrong#99".to_string(),
            mode: VaultImportMode::Merge,
            confirmed: false,
            confirm_phrase: None,
        })
        .is_err());

    let merged = dst
        .vault_import_bundle(VaultImportInput {
            bundle_json: exported.bundle_json.clone(),
            backup_password: "BackupStrong#99".to_string(),
            mode: VaultImportMode::Merge,
            confirmed: true,
            confirm_phrase: None,
        })
        .unwrap();
    assert_eq!(merged.connections_imported, 1);
    assert_eq!(dst.list_connections().unwrap().len(), 2);

    assert!(dst
        .vault_import_bundle(VaultImportInput {
            bundle_json: exported.bundle_json.clone(),
            backup_password: "BackupStrong#99".to_string(),
            mode: VaultImportMode::Replace,
            confirmed: false,
            confirm_phrase: None,
        })
        .is_err());
    assert!(dst
        .vault_import_bundle(VaultImportInput {
            bundle_json: exported.bundle_json.clone(),
            backup_password: "BackupStrong#99".to_string(),
            mode: VaultImportMode::Replace,
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
        })
        .is_err());

    dst.vault_import_bundle(VaultImportInput {
        bundle_json: exported.bundle_json,
        backup_password: "BackupStrong#99".to_string(),
        mode: VaultImportMode::Replace,
        confirmed: true,
        confirm_phrase: Some("REPLACE_VAULT".to_string()),
    })
    .unwrap();
    assert_eq!(dst.list_connections().unwrap().len(), 1);
    assert_eq!(dst.list_connections().unwrap()[0].name, "导出示例连接");

    let mcp_cfg = dst.mcp_client_config().unwrap();
    assert_eq!(mcp_cfg.binary_name, "oxihelm-mcp");
    assert!(mcp_cfg.default_read_only);
    assert_eq!(mcp_cfg.tools.len(), 14);
    let parsed: serde_json::Value = serde_json::from_str(&mcp_cfg.config_json).unwrap();
    assert_eq!(parsed["mcpServers"]["oxihelm"]["command"], "oxihelm-mcp");

    let _ = std::fs::remove_dir_all(&src_dir);
    let _ = std::fs::remove_dir_all(&dst_dir);
}

// ===========================================================================
// 13. 主密码原子轮换与本地安全审计日志闭环测试
// ===========================================================================

#[tokio::test]
async fn e2e_change_master_password_and_audit_trail() {
    let dir = unique_temp_dir("rotate_audit");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("InitCore#111").unwrap();

    let db_path = dir.join("audit_demo.sqlite");
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "审计测试库".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_path.to_string_lossy().to_string(),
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
            secret_payload: Some("AuditDbSecret!55".to_string()),
        })
        .unwrap();

    // 触发一次 L2 拦截与一次 L1 放行
    assert!(core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "DROP TABLE ghost;".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE audit_t (id INTEGER PRIMARY KEY);".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // 轮换主密码
    core.vault_change_password(VaultChangePasswordInput {
        old_password: "InitCore#111".to_string(),
        new_password: "NextCore#222".to_string(),
    })
    .unwrap();
    core.vault_lock().unwrap();
    assert!(core.audit_list_logs(10).is_err());
    assert!(core.vault_unlock("InitCore#111").is_err());
    core.vault_unlock("NextCore#222").unwrap();

    let logs = core.audit_list_logs(20).unwrap();
    assert!(logs.len() >= 3);
    assert!(logs
        .iter()
        .any(|l| l.domain == "vault" && l.target == "MASTER_PASSWORD" && l.allowed));
    assert!(logs
        .iter()
        .any(|l| l.domain == "sql" && l.risk_level == RiskLevel::L2Destructive && !l.allowed));
    assert!(logs
        .iter()
        .any(|l| l.domain == "sql" && l.risk_level == RiskLevel::L1WriteChange && l.allowed));
    for entry in &logs {
        assert!(!entry.command_preview.contains("InitCore#111"));
        assert!(!entry.command_preview.contains("NextCore#222"));
    }

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 11. 真实 russh direct-tcpip 跳板机转发连库端到端测试
// ===========================================================================

#[derive(Clone)]
struct ForwardSshServer {
    forwarded_hits: Arc<std::sync::atomic::AtomicUsize>,
}

impl russh::server::Server for ForwardSshServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl russh::server::Handler for ForwardSshServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == "bastion" && password == "tunnel-pass-99" {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.forwarded_hits
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let target = format!("{host_to_connect}:{port_to_connect}");
        let Ok(mut upstream) = tokio::net::TcpStream::connect(&target).await else {
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            let mut ch_stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut ch_stream, &mut upstream).await;
        });
        Ok(())
    }
}

#[tokio::test]
async fn test_e2e_db_via_real_ssh_direct_tcpip_tunnel() {
    let redis_port = spawn_mock_redis_server().await;
    let forwarded_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let mut srv_cfg = russh::server::Config::default();
    let host_key = PrivateKey::from(Ed25519Keypair::from_seed(&[33u8; 32]));
    srv_cfg.keys.push(host_key);
    srv_cfg.auth_rejection_time = Duration::from_millis(50);
    let srv_cfg = Arc::new(srv_cfg);

    let ssh_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ssh_port = ssh_listener.local_addr().unwrap().port();
    let mut ssh_srv = ForwardSshServer {
        forwarded_hits: Arc::clone(&forwarded_hits),
    };
    let (sh_tx, sh_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let running = ssh_srv.run_on_socket(srv_cfg, &ssh_listener);
        let _ = sh_tx.send(running.handle());
        let _ = running.await;
    });
    let shutdown = sh_rx.await.unwrap();

    let dir = unique_temp_dir("ssh_db_tunnel");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("TunnelMaster#123").unwrap();

    let bastion = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "测试跳板机".to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: ssh_port,
            username: Some("bastion".to_string()),
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some("tunnel-pass-99".to_string()),
        })
        .unwrap();

    let tunneled_redis = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "内网 Redis（走跳板机）".to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: redis_port,
            username: None,
            database: Some("0".to_string()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: Some(bastion.id.clone()),
            ssl_mode: Some(oxihelm_types::DbSslMode::Disabled),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: None,
        })
        .unwrap();

    // 1. 正式连接通过 SSH direct-tcpip 隧道探测成功
    let test_res = core.db_test_connection(&tunneled_redis.id).await.unwrap();
    assert!(test_res.ok);
    assert_eq!(test_res.server_version, "7.4.2");
    assert!(
        forwarded_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "数据库流量必须经过真实 SSH direct-tcpip 隧道转发"
    );

    // 2. 通过 SSH 跳板机真实扫描 Redis 键空间
    let keys = core
        .redis_scan_keys(RedisScanInput {
            connection_id: tunneled_redis.id.clone(),
            pattern: "*".to_string(),
            count: 20,
            db: Some(0),
        })
        .await
        .unwrap();
    assert!(keys.iter().any(|k| k.key == "user:1"));

    // 3. 新建草稿探测模式同样支持 SSH 跳板机隧道
    let draft_res = core
        .test_connection_draft(SaveConnectionInput {
            id: None,
            name: "草稿 Redis".to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: redis_port,
            username: None,
            database: Some("0".to_string()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: Some(bastion.id.clone()),
            ssl_mode: Some(oxihelm_types::DbSslMode::Disabled),
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: None,
        })
        .await
        .unwrap();
    assert!(draft_res.ok);
    assert_eq!(draft_res.server_version, "7.4.2");

    core.vault_lock().unwrap();
    shutdown.shutdown("test done".to_string());
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// 只读连接：服务端强制阻断一切写入与 DDL，放行 L0
// ===========================================================================

#[tokio::test]
async fn e2e_read_only_connection_blocks_write_even_with_confirmation() {
    let dir = unique_temp_dir("readonly");
    let db_file = dir.join("readonly.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Readonly#2026").unwrap();

    let rw = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "可写连接".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_file.to_string_lossy().to_string(),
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
        .unwrap();
    let ro = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "只读连接".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_file.to_string_lossy().to_string(),
            port: 0,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: true,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: None,
        })
        .unwrap();

    core.db_execute_query(DbQueryInput {
        connection_id: rw.id.clone(),
        database: None,
        sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();
    core.db_execute_query(DbQueryInput {
        connection_id: rw.id.clone(),
        database: None,
        sql: "INSERT INTO items (name) VALUES ('apple');".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // L0 查询放行
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: ro.id.clone(),
            database: None,
            sql: "SELECT COUNT(*) FROM items;".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(rows.rows.len(), 1);

    // 即便 confirmed=true，只读连接写入仍被服务端拒绝
    let err = core
        .db_execute_query(DbQueryInput {
            connection_id: ro.id.clone(),
            database: None,
            sql: "INSERT INTO items (name) VALUES ('banana');".to_string(),
            confirmed: true,
            confirm_phrase: Some("只读连接".to_string()),
        })
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("只读模式"),
        "unexpected error: {err}"
    );

    // 确认数据未被写入
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: rw.id.clone(),
            database: None,
            sql: "SELECT COUNT(*) FROM items;".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(rows.rows[0][0], serde_json::json!(1));

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// P1-14: ClickHouse 会话 Kill 全链路（system.processes -> KILL QUERY）
// ===========================================================================

#[tokio::test]
async fn e2e_clickhouse_kill_session_dispatch() {
    let dir = unique_temp_dir("ch_kill");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ChKill#2026").unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let mut received = Vec::new();
        for _ in 0..2 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let body = req
                .split_once("\r\n\r\n")
                .map(|(_, body)| body.to_string())
                .unwrap_or_default();
            received.push(body.clone());
            let payload = if body.contains("FROM system.processes") {
                r#"{"meta":[{"name":"query_id","type":"String"},{"name":"user","type":"String"},{"name":"address","type":"String"},{"name":"current_database","type":"String"},{"name":"elapsed","type":"Float64"},{"name":"query","type":"String"}],"data":[["oxihelm_abcdef_123","default","127.0.0.1:54321","analytics",8.0,"SELECT sleep(30)"]],"rows":1}"#
            } else {
                ""
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        }
        received
    });

    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "local_ch".to_string(),
            kind: ConnectionKind::Clickhouse,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port,
            username: Some("default".to_string()),
            database: Some("analytics".to_string()),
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
        .unwrap();

    let sessions = core.db_list_sessions(&conn.id, None).await.unwrap();
    assert_eq!(sessions.sessions.len(), 1);
    let query_id = sessions.sessions[0].session_id.clone();
    assert_eq!(query_id, "oxihelm_abcdef_123");

    // 非法 query_id 必须被服务端 Validation 拒绝，不会下发任何 HTTP 请求
    let err = core
        .db_kill_session(DbKillSessionInput {
            connection_id: conn.id.clone(),
            session_id: "oxihelm_abcdef_123'; DROP TABLE users; --".to_string(),
            query_only: true,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, OxiError::Validation(_)));

    // 未确认必须被风控拦截
    assert!(core
        .db_kill_session(DbKillSessionInput {
            connection_id: conn.id.clone(),
            session_id: query_id.clone(),
            query_only: false,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .is_err());

    let res = core
        .db_kill_session(DbKillSessionInput {
            connection_id: conn.id.clone(),
            session_id: query_id.clone(),
            query_only: false,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(res.session_id, query_id);
    assert!(res.query_only);
    assert_eq!(
        res.executed_sql,
        "KILL QUERY WHERE query_id = 'oxihelm_abcdef_123'"
    );

    let received = server.await.unwrap();
    assert_eq!(received.len(), 2);
    assert!(received[0].contains("FROM system.processes"));
    assert_eq!(
        received[1],
        "KILL QUERY WHERE query_id = 'oxihelm_abcdef_123'"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn e2e_excel_export_preview_and_import_roundtrip() {
    let dir = unique_temp_dir("excel");
    let db_file = dir.join("excel_demo.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Excel#2026").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "Excel 源库".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_file.to_string_lossy().to_string(),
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
        .unwrap();

    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE src_items (id INTEGER PRIMARY KEY, name TEXT, price REAL); INSERT INTO src_items (name, price) VALUES ('pen', 2.5), ('book', 18.0);".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let xlsx_path = dir.join("exported_items.xlsx");
    let export_res = core
        .db_export_excel(oxihelm_types::DbExportExcelInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: Some("SELECT id, name, price FROM src_items ORDER BY id".to_string()),
            table: None,
            file_path: xlsx_path.to_string_lossy().to_string(),
            max_rows: Some(100),
        })
        .await
        .unwrap();
    assert_eq!(export_res.row_count, 2);

    let preview = core
        .db_preview_data_file(oxihelm_types::DbDataPreviewInput {
            file_path: xlsx_path.to_string_lossy().to_string(),
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(20),
            sheet: None,
        })
        .unwrap();
    assert_eq!(preview.format, oxihelm_types::DbDataFileFormat::Xlsx);
    assert_eq!(preview.columns.len(), 3);

    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE dst_items (id INTEGER PRIMARY KEY, name TEXT, price REAL);".to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let import_res = core
        .db_import_data_file(
            oxihelm_types::DbImportDataInput {
                connection_id: conn.id.clone(),
                database: None,
                table: "dst_items".to_string(),
                file_path: xlsx_path.to_string_lossy().to_string(),
                format: None,
                delimiter: None,
                has_header: Some(true),
                sheet: None,
                mappings: preview
                    .columns
                    .iter()
                    .map(|c| oxihelm_types::DbColumnMapping {
                        source_column: c.name.clone(),
                        target_column: c.name.clone(),
                        empty_as_null: true,
                    })
                    .collect(),
                batch_size: Some(100),
                conflict_mode: oxihelm_types::DbDataImportConflictMode::Abort,
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "excel-test-1".to_string(),
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(import_res.imported_rows, 2);
    let _ = std::fs::remove_dir_all(&dir);
}
