//! `oxihelm-mcp` 真实 stdio JSON-RPC 2.0 端到端集成测试。

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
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
        Self::spawn_with(data_dir, password, allow_write, &[])
    }

    fn spawn_with(
        data_dir: &PathBuf,
        password: Option<&str>,
        allow_write: bool,
        extra_args: &[&str],
    ) -> Self {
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
        for arg in extra_args {
            cmd.arg(arg);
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

    // 4. tools/list（19 个工具：12 非数据库 + 7 数据库）
    let tools = sess.call(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }));
    let tool_arr = tools["result"]["tools"].as_array().unwrap();
    assert_eq!(tool_arr.len(), 19);
    let tool_names: Vec<&str> = tool_arr.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in [
        "oxihelm_db_table_structure",
        "oxihelm_db_objects",
        "oxihelm_db_explain",
        "oxihelm_db_docs",
        "oxihelm_field_lineage",
    ] {
        assert!(
            tool_names.contains(&expected),
            "缺少新只读工具 {expected}: {tool_names:?}"
        );
    }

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

fn parse_tool_text(resp: &Value) -> String {
    resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

fn init_session(sess: &mut McpSession) {
    let _ = sess.call(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } }
    }));
}

fn save_sqlite_conn(
    core: &OxiHelmCore,
    name: &str,
    db_path: &Path,
    database: Option<&str>,
) -> String {
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.to_string(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: db_path.to_string_lossy().to_string(),
        port: 0,
        username: None,
        database: database.map(str::to_string),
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
    .id
}

#[test]
fn mcp_new_readonly_tools_table_structure_objects_explain_docs_and_lineage() {
    let dir = make_temp_dir("readonly_tools");
    let db_path = dir.join("analysis.sqlite");
    let pw = "McpVaultPass#2026";
    {
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize(pw).unwrap();
        let conn_id = save_sqlite_conn(&core, "分析测试库", &db_path, Some("main"));
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(
            core.db_execute_query(oxihelm_types::DbQueryInput {
                connection_id: conn_id,
                database: None,
                sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
                  CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT, price REAL);
                  CREATE TABLE orders (
                      id INTEGER PRIMARY KEY,
                      user_id INTEGER NOT NULL REFERENCES users(id),
                      product_id INTEGER,
                      total REAL
                  );
                  CREATE VIEW v_order_summary AS
                      SELECT o.id AS order_id, u.email AS customer_email
                      FROM orders o JOIN users u ON o.user_id = u.id;
                  CREATE TRIGGER trg_users_audit AFTER INSERT ON users
                  BEGIN UPDATE users SET email = NEW.email WHERE id = NEW.id; END;"
                    .into(),
                confirmed: true,
                confirm_phrase: None,
            }),
        )
        .unwrap();
    }

    let mut sess = McpSession::spawn(&dir, Some(pw), false);
    init_session(&mut sess);

    // 1) 表结构只读工具
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_db_table_structure", "arguments": { "target": "分析测试库", "table": "orders" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    let text = parse_tool_text(&res);
    assert!(
        text.contains("user_id") && text.contains("product_id"),
        "{text}"
    );
    assert!(
        text.contains("CREATE TABLE orders"),
        "应返回建表 DDL: {text}"
    );

    // 2) 对象元数据只读工具（表/视图 + 触发器）
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_objects", "arguments": { "target": "分析测试库" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    let obj: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    let table_names: Vec<&str> = obj["tables"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(
        table_names.contains(&"orders") && table_names.contains(&"v_order_summary"),
        "{table_names:?}"
    );
    assert!(obj["objects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["name"] == "trg_users_audit" && o["objectType"] == "TRIGGER"));

    // 3) EXPLAIN 只读分析
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "oxihelm_db_explain", "arguments": { "target": "分析测试库", "sql": "SELECT * FROM orders WHERE user_id = 1" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    let explain: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    assert_eq!(explain["engine"], "sqlite");
    assert!(!explain["executedSql"].as_str().unwrap_or("").is_empty());

    // 4) 结构化数据库文档工具（含视图与触发器）
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": { "name": "oxihelm_db_docs", "arguments": { "target": "分析测试库" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    let docs: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    assert_eq!(docs["database"], "main");
    let docs_tables: Vec<&str> = docs["tables"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["table"].as_str())
        .collect();
    assert!(
        docs_tables.contains(&"v_order_summary") && docs_tables.contains(&"orders"),
        "{docs_tables:?}"
    );
    assert!(docs["objects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["name"] == "trg_users_audit"));
    assert!(docs["failed"].as_array().unwrap().is_empty());

    // 5) 字段血缘只读工具（四档证据）
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 6, "method": "tools/call",
        "params": {
            "name": "oxihelm_field_lineage",
            "arguments": {
                "target": "分析测试库",
                "historySql": ["SELECT o.id FROM orders o JOIN products p ON o.product_id = p.id"]
            }
        }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    let lineage: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    let relations = lineage["relations"].as_array().unwrap();
    for confidence in ["foreignKey", "viewAst", "historyHint"] {
        assert!(
            relations.iter().any(|r| r["confidence"] == confidence),
            "缺少 {confidence} 证据: {relations:?}"
        );
    }
    assert_eq!(lineage["viewAstParsed"], 1);
    assert_eq!(lineage["historyQueriesParsed"], 1);

    sess.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_scope_limits_connections_and_database_paths() {
    let dir = make_temp_dir("scope");
    let db_a = dir.join("allowed.sqlite");
    let db_b = dir.join("denied.sqlite");
    let pw = "McpVaultPass#2026";
    {
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize(pw).unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        for (name, path) in [("允许库", &db_a), ("禁止库", &db_b)] {
            let id = save_sqlite_conn(&core, name, path, Some("main"));
            rt.block_on(core.db_execute_query(oxihelm_types::DbQueryInput {
                connection_id: id,
                database: None,
                sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('ok');".into(),
                confirmed: true,
                confirm_phrase: None,
            }))
            .unwrap();
        }
        // 同库 MySQL 占位连接（不实际建连），用于验证 group:embedded 作用域分组过滤
        core.save_connection(SaveConnectionInput {
            id: None,
            name: "远端MySQL".into(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 3306,
            username: Some("root".into()),
            database: Some("shop".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some("secret".into()),
        })
        .unwrap();
    }

    // 场景 A：group:embedded/main 只放行嵌入式（SQLite）连接
    let mut sess =
        McpSession::spawn_with(&dir, Some(pw), false, &["--scope", "group:embedded/main"]);
    init_session(&mut sess);
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_list_connections", "arguments": {} }
    }));
    let listed: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    let names: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(
        names.len(),
        2,
        "group:embedded 应排除 MySQL 连接: {names:?}"
    );
    assert!(!names.contains(&"远端MySQL"));
    sess.close();

    // 场景 B：name:允许*/main 仅放行允许库的 main 库
    let mut sess = McpSession::spawn_with(&dir, Some(pw), false, &["--scope", "name:允许*/main"]);
    init_session(&mut sess);
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_list_connections", "arguments": {} }
    }));
    let listed: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    let names: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(names, vec!["允许库"]);

    // 作用域内只读查询放行
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "sql": "SELECT v FROM t;" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));

    // 超出作用域的连接被拒绝
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "禁止库", "sql": "SELECT v FROM t;" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    assert!(
        parse_tool_text(&res).contains("超出 MCP 作用域限权"),
        "{}",
        parse_tool_text(&res)
    );

    // 作用域内连接但库路径不匹配同样被拒绝
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "database": "other", "sql": "SELECT v FROM t;" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    assert!(
        parse_tool_text(&res).contains("超出 MCP 作用域限权"),
        "{}",
        parse_tool_text(&res)
    );

    // 表结构 / 文档 / 血缘等只读工具同样受作用域限制
    let res = sess.call(&json!({
        "jsonrpc": "2.0", "id": 6, "method": "tools/call",
        "params": { "name": "oxihelm_db_docs", "arguments": { "target": "禁止库" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    assert!(
        parse_tool_text(&res).contains("超出 MCP 作用域限权"),
        "{}",
        parse_tool_text(&res)
    );
    sess.close();

    // 场景 B1：Resource 读取同样受作用域过滤（oxihelm://connections 不泄露域外连接）
    let mut res_scoped =
        McpSession::spawn_with(&dir, Some(pw), false, &["--scope", "name:允许*/main"]);
    init_session(&mut res_scoped);
    let res = res_scoped.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "resources/read",
        "params": { "uri": "oxihelm://connections" }
    }));
    let text = res["result"]["contents"][0]["text"]
        .as_str()
        .unwrap_or_default();
    let listed: Value = serde_json::from_str(text).unwrap();
    let names: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(
        names,
        vec!["允许库"],
        "connections 资源必须按 --scope 过滤: {names:?}"
    );
    assert!(!text.contains("禁止库") && !text.contains("远端MySQL"));

    // 场景 B1b：库路径作用域下 ATTACH 跨库写入与跨库限定名必须被拦截（即使 --allow-write + off 策略）
    res_scoped.close();
    let mut attach_sess = McpSession::spawn_with(
        &dir,
        Some(pw),
        true,
        &["--confirm-policy", "off", "--scope", "name:允许*/main"],
    );
    init_session(&mut attach_sess);
    let denied_path = db_b.to_string_lossy().to_string().replace('\\', "/");
    let attach_sql =
        format!("ATTACH DATABASE '{denied_path}' AS x; INSERT INTO x.t (v) VALUES ('bypass');");
    let res = attach_sess.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "sql": attach_sql } }
    }));
    assert_eq!(res["result"]["isError"], true);
    let text = parse_tool_text(&res);
    assert!(
        text.contains("超出 MCP 作用域限权"),
        "ATTACH 跨库绕过应被作用域守卫拦截: {text}"
    );
    assert!(text.contains("ATTACH"), "错误应说明拦截原因: {text}");
    // 跨库限定名同样被拒绝
    let res = attach_sess.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "sql": "SELECT * FROM other.t;" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    assert!(
        parse_tool_text(&res).contains("超出 MCP 作用域限权"),
        "{}",
        parse_tool_text(&res)
    );
    // 作用域内的显式 main 限定查询正常放行
    let res = attach_sess.call(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "sql": "SELECT v FROM main.t;" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    // 禁止库文件未被 ATTACH 写入：重新扫描允许库仍可读，且禁止库连接仍被作用域拒绝
    let res = attach_sess.call(&json!({
        "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "禁止库", "sql": "SELECT count(*) FROM t;" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    attach_sess.close();

    // 场景 B2：逗号列表属于同一条 --scope 规则，不得被拆成多条规则
    let mut grouped = McpSession::spawn_with(
        &dir,
        Some(pw),
        false,
        &["--scope", "kind:sqlite,postgres/main"],
    );
    init_session(&mut grouped);
    let res = grouped.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_list_connections", "arguments": {} }
    }));
    let listed: Value = serde_json::from_str(&parse_tool_text(&res)).unwrap();
    let names: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(
        names.len(),
        2,
        "kind:sqlite,postgres/main 应作为单条规则放行两个 SQLite 连接: {names:?}"
    );
    assert!(!names.contains(&"远端MySQL"));
    let res = grouped.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "允许库", "sql": "SELECT v FROM t;" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    grouped.close();

    // 场景 C：非法作用域在启动阶段 fail-closed（非零退出码）
    let mut bad = Command::new(MCP_BIN);
    bad.arg("--data-dir")
        .arg(&dir)
        .arg("--scope")
        .arg("kind:bogus")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        bad.creation_flags(0x0800_0000);
    }
    let output = bad.output().unwrap();
    assert!(!output.status.success(), "非法 --scope 必须启动失败");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("作用域") && stderr.contains("未知连接类型"),
        "{stderr}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_confirm_policies_off_and_full_and_oracle_gate() {
    let dir = make_temp_dir("confirm_policies");
    let db_path = dir.join("policies.sqlite");
    let pw = "McpVaultPass#2026";
    {
        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize(pw).unwrap();
        let conn_id = save_sqlite_conn(&core, "策略测试库", &db_path, Some("main"));
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(
            core.db_execute_query(oxihelm_types::DbQueryInput {
                connection_id: conn_id,
                database: None,
                sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
                  CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);"
                    .into(),
                confirmed: true,
                confirm_phrase: None,
            }),
        )
        .unwrap();
        // Oracle 占位连接（端口 1 无服务）：用于验证 MCP db_query 已放开 Oracle 引擎门槛
        core.save_connection(SaveConnectionInput {
            id: None,
            name: "Oracle占位".into(),
            kind: ConnectionKind::Oracle,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 1,
            username: Some("system".into()),
            database: Some("ORCL".into()),
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            secret_payload: Some("secret".into()),
        })
        .unwrap();
    }

    // --- off 策略：L1 自动确认（无需 confirmed），L2 仍需 confirmed + confirmPhrase ---
    let mut off = McpSession::spawn_with(&dir, Some(pw), true, &["--confirm-policy", "off"]);
    init_session(&mut off);
    let res = off.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "策略测试库", "sql": "INSERT INTO notes (body) VALUES ('off-auto');" } }
    }));
    assert_eq!(
        res["result"]["isError"],
        false,
        "off 策略下 L1 应自动确认: {}",
        parse_tool_text(&res)
    );
    let res = off.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "策略测试库", "sql": "DROP TABLE notes;", "confirmed": true } }
    }));
    assert_eq!(
        res["result"]["isError"], true,
        "off 策略下 L2 无口令仍须拦截"
    );
    assert!(
        parse_tool_text(&res).contains("L2 高危操作仍必须"),
        "{}",
        parse_tool_text(&res)
    );
    let res = off.call(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "策略测试库", "sql": "DROP TABLE notes;", "confirmed": true, "confirmPhrase": "策略测试库" } }
    }));
    assert_eq!(res["result"]["isError"], false, "{}", parse_tool_text(&res));
    off.close();

    // --- full 策略：所有写操作（含 L1）均须 confirmed + 非空 confirmPhrase ---
    let mut full = McpSession::spawn_with(&dir, Some(pw), true, &["--confirm-policy", "full"]);
    init_session(&mut full);
    let res = full.call(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "策略测试库", "sql": "INSERT INTO items (body) VALUES ('no-phrase');", "confirmed": true } }
    }));
    assert_eq!(
        res["result"]["isError"], true,
        "full 策略下 L1 缺口令应拦截"
    );
    assert!(
        parse_tool_text(&res).contains("当前确认策略为 full"),
        "{}",
        parse_tool_text(&res)
    );
    let res = full.call(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "策略测试库", "sql": "INSERT INTO items (body) VALUES ('full-ok');", "confirmed": true, "confirmPhrase": "策略测试库" } }
    }));
    assert_eq!(
        res["result"]["isError"],
        false,
        "full 策略带确认口令应放行: {}",
        parse_tool_text(&res)
    );

    // --- Oracle 已放开：db_query 不再返回「不支持 SQL 查询接口」，而是进入真实驱动连接阶段 ---
    let res = full.call(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "oxihelm_db_query", "arguments": { "target": "Oracle占位", "sql": "SELECT 1 FROM dual" } }
    }));
    assert_eq!(res["result"]["isError"], true);
    let text = parse_tool_text(&res);
    assert!(
        !text.contains("不支持 SQL 查询接口"),
        "Oracle 不应再被引擎门槛拒绝: {text}"
    );
    assert!(
        text.contains("Oracle"),
        "应进入 Oracle 驱动连接阶段: {text}"
    );
    full.close();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_timeout_args_accept_valid_values_and_reject_out_of_range() {
    let dir = make_temp_dir("timeout_flags");

    // 越界超时启动即失败（退出码 2），不进入 stdio 服务循环
    let out = Command::new(MCP_BIN)
        .arg("--data-dir")
        .arg(&dir)
        .args(["--read-timeout-ms", "86400001"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "越界读超时应返回退出码 2");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("读超时"),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 合法超时参数正常启动并响应握手
    let mut sess = McpSession::spawn_with(
        &dir,
        None,
        false,
        &["--read-timeout-ms", "1500", "--write-timeout-ms", "2500"],
    );
    init_session(&mut sess);
    let ping = sess.call(&json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }));
    assert!(ping["result"].is_object(), "合法超时参数下 MCP 应正常工作");
    sess.close();

    let _ = std::fs::remove_dir_all(&dir);
}
