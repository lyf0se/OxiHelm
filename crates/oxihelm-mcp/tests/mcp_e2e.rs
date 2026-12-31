//! `oxihelm-mcp` 真实 stdio JSON-RPC 2.0 端到端集成测试。

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{ConnectionKind, EnvironmentTag, SaveConnectionInput};
use serde_json::{json, Value};

const MCP_BIN: &str = env!("CARGO_BIN_EXE_oxihelm-mcp");

fn make_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_mcp_e2e_{label}_{}_{nanos}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct McpSession {
    child: Child,
    stdin: Option<ChildStdin>,
    reader: BufReader<ChildStdout>,
}

impl McpSession {
    fn spawn(data_dir: &PathBuf, password: Option<&str>, allow_write: bool) -> Self {
        let mut cmd = Command::new(MCP_BIN);
        cmd.arg("--data-dir")
            .arg(data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(pw) = password {
            cmd.env("OXIHELM_VAULT_PASSWORD", pw);
        }
        if allow_write {
            cmd.arg("--allow-write");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn().expect("启动 oxihelm-mcp 子进程失败");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        Self {
            child,
            stdin: Some(stdin),
            reader: BufReader::new(stdout),
        }
    }

    fn send_notification(&mut self, value: &Value) {
        let line = serde_json::to_string(value).unwrap();
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    fn call(&mut self, value: &Value) -> Value {
        self.send_notification(value);
        let mut line = String::new();
        let n = self.reader.read_line(&mut line).expect("读取 MCP 响应失败");
        assert!(n > 0, "MCP 子进程提前关闭了 stdout");
        serde_json::from_str(line.trim())
            .unwrap_or_else(|e| panic!("MCP 响应不是单行合法 JSON: {e}\n原始输出={line}"))
    }

    fn close(mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
    }
}

#[test]
fn mcp_stdio_handshake_tools_resources_and_risk_tool() {
    let dir = make_temp_dir("handshake");
    let mut sess = McpSession::spawn(&dir, None, false);

    // 1. initialize
    let init = sess.call(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "1.0" }
        }
    }));
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "oxihelm-mcp");

    // 2. notifications/initialized（无回包）
    sess.send_notification(&json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    }));

    // 3. ping
    let ping = sess.call(&json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }));
    assert!(ping["result"].is_object());

    // 4. tools/list（14 个工具）
    let tools = sess.call(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }));
    let tool_arr = tools["result"]["tools"].as_array().unwrap();
    assert_eq!(tool_arr.len(), 14);

    // 5. resources/list（3 个资源）
    let resources = sess.call(&json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/list" }));
    let res_arr = resources["result"]["resources"].as_array().unwrap();
    assert_eq!(res_arr.len(), 3);

    // 6. resources/read oxihelm://overview（校验 mcp.ready == true）
    let ov_res = sess.call(&json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "resources/read",
        "params": { "uri": "oxihelm://overview" }
    }));
    let ov_text = ov_res["result"]["contents"][0]["text"].as_str().unwrap();
    let ov_json: Value = serde_json::from_str(ov_text).unwrap();
    assert!(ov_json["modules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "mcp" && m["ready"] == true));

    // 7. oxihelm_assess_risk
    let risk_res = sess.call(&json!({
        "jsonrpc": "2.0",
        "id": 6,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_assess_risk",
            "arguments": {
                "domain": "sql",
                "command": "DROP TABLE users;"
            }
        }
    }));
    assert_eq!(risk_res["result"]["isError"], false);
    let risk_json: Value =
        serde_json::from_str(risk_res["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(risk_json["level"], "l2_destructive");

    // 8. oxihelm_runtime_environments（至少检测到 rustc）
    let env_res = sess.call(&json!({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_runtime_environments",
            "arguments": {}
        }
    }));
    let env_json: Value =
        serde_json::from_str(env_res["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert!(env_json
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["id"] == "rustc" && e["installed"] == true));

    // 9. 未知方法返回 -32601
    let unknown = sess.call(&json!({ "jsonrpc": "2.0", "id": 8, "method": "nope/method" }));
    assert_eq!(unknown["error"]["code"], -32601);

    sess.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_vault_sqlite_readonly_vs_allow_write_guard() {
    let dir = make_temp_dir("guard");
    let db_path = dir.join("mcp_test.sqlite");
    let pw = "McpVaultPass#2026";
    let secret = "ultra-secret-pass";

    // 先准备包含预置表与加密凭证的隔离保险库
    {
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize(pw).unwrap();
        let conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: "MCP测试库".to_string(),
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
                secret_payload: Some(secret.to_string()),
            })
            .unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(core.db_execute_query(oxihelm_types::DbQueryInput {
            connection_id: conn.id,
            database: None,
            sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('init');".to_string(),
            confirmed: true,
            confirm_phrase: None,
        }))
        .unwrap();
    }

    // --- 阶段 A：默认只读安全模式 ---
    let mut ro = McpSession::spawn(&dir, Some(pw), false);
    let _ = ro.call(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } }
    }));

    // 连接列表绝不泄露明文凭证
    let list_res = ro.call(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "oxihelm_list_connections", "arguments": {} }
    }));
    let list_text = list_res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(!list_text.contains(secret), "MCP 响应泄露了连接明文密码！");
    assert!(list_text.contains("MCP测试库"));

    // Schema 与只读 SELECT 正常放行
    let schema_res = ro.call(&json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": { "name": "oxihelm_db_schema", "arguments": { "target": "MCP测试库" } }
    }));
    assert_eq!(schema_res["result"]["isError"], false);
    assert!(schema_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("notes"));

    let sel_res = ro.call(&json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "MCP测试库", "sql": "SELECT body FROM notes;" } }
    }));
    assert_eq!(sel_res["result"]["isError"], false);
    assert!(sel_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("init"));

    // 默认只读模式下，即使传入 confirmed: true，INSERT 也必须被拦截
    let blocked_ins = ro.call(&json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_db_query",
            "arguments": {
                "target": "MCP测试库",
                "sql": "INSERT INTO notes (body) VALUES ('blocked');",
                "confirmed": true
            }
        }
    }));
    assert_eq!(blocked_ins["result"]["isError"], true);
    assert!(blocked_ins["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("只读安全模式"));
    ro.close();

    // --- 阶段 B：显式 --allow-write 模式 ---
    let mut rw = McpSession::spawn(&dir, Some(pw), true);
    let _ = rw.call(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } }
    }));

    // 未确认 INSERT 仍被内核风控拦截
    let unconfirmed_ins = rw.call(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_db_query",
            "arguments": { "target": "MCP测试库", "sql": "INSERT INTO notes (body) VALUES ('no-confirm');" }
        }
    }));
    assert_eq!(unconfirmed_ins["result"]["isError"], true);

    // 确认后 INSERT 成功
    let ok_ins = rw.call(&json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_db_query",
            "arguments": {
                "target": "MCP测试库",
                "sql": "INSERT INTO notes (body) VALUES ('allowed');",
                "confirmed": true
            }
        }
    }));
    assert_eq!(ok_ins["result"]["isError"], false);

    // 无口令 DROP TABLE 被 L2 拦截
    let blocked_drop = rw.call(&json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_db_query",
            "arguments": {
                "target": "MCP测试库",
                "sql": "DROP TABLE notes;",
                "confirmed": true
            }
        }
    }));
    assert_eq!(blocked_drop["result"]["isError"], true);

    // 正确口令 DROP TABLE 放行成功
    let ok_drop = rw.call(&json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": {
            "name": "oxihelm_db_query",
            "arguments": {
                "target": "MCP测试库",
                "sql": "DROP TABLE notes;",
                "confirmed": true,
                "confirmPhrase": "MCP测试库"
            }
        }
    }));
    assert_eq!(ok_drop["result"]["isError"], false);

    rw.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_list_connections_redacts_mtls_private_key() {
    let dir = make_temp_dir("list_redact");
    let pw = "McpVaultPass#2026";
    let fake_key = "FAKE-MTLS-KEY-MATERIAL-123";

    {
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize(pw).unwrap();
        core.save_connection(SaveConnectionInput {
            id: None,
            name: "mTLS 生产库".into(),
            kind: ConnectionKind::Postgres,
            env: EnvironmentTag::Prod,
            host: "127.0.0.1".into(),
            port: 5432,
            username: Some("app".into()),
            database: Some("app".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: Some(oxihelm_types::DbSslMode::VerifyCa),
            read_only: false,
            ssl_ca_pem: Some("-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----".into()),
            ssl_cert_pem: Some(
                "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----".into(),
            ),
            ssl_key_pem: Some(fake_key.into()),
            secret_payload: Some("db-secret".into()),
        })
        .unwrap();
    }

    let mut session = McpSession::spawn(&dir, Some(pw), false);
    let _ = session.call(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } }
    }));
    let res = session.call(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "oxihelm_list_connections", "arguments": {} }
    }));
    let text = res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("mTLS 生产库"));
    assert!(
        !text.contains(fake_key),
        "MCP list_connections 不得返回 mTLS 私钥: {text}"
    );
    assert!(
        !text.contains("sslKeyPem"),
        "ConnectionSummary 序列化应跳过 sslKeyPem 字段: {text}"
    );
    assert!(!text.contains("db-secret"), "不得返回明文密码");
    session.close();
    let _ = std::fs::remove_dir_all(&dir);
}
