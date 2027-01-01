//! `oxh` CLI 端到端集成测试：通过真实子进程调用验证内核复用、风控门禁、压测与用例套件。

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

const OXH_BIN: &str = env!("CARGO_BIN_EXE_oxh");

/// 生成隔离的临时测试数据目录。
fn make_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_cli_e2e_{label}_{}_{nanos}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// 构造指向隔离数据目录的 `oxh` 子进程命令（Windows 上禁用弹窗）。
fn oxh_cmd(data_dir: &PathBuf) -> Command {
    let mut cmd = Command::new(OXH_BIN);
    cmd.arg("--data-dir").arg(data_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// 运行命令并将 stdout 解析为 JSON。
fn parse_stdout_json(output: &Output) -> Value {
    let text = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(&text).unwrap_or_else(|e| {
        panic!(
            "stdout 不是合法 JSON: {e}\nexit={:?}\nstdout={text}\nstderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

#[test]
fn cli_overview_risk_and_offline_toolbox() {
    let dir = make_temp_dir("offline");

    // 1. overview --json（校验 cli 与 mcp 均已就绪）
    let out = oxh_cmd(&dir).args(["overview", "--json"]).output().unwrap();
    assert!(
        out.status.success(),
        "overview 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ov = parse_stdout_json(&out);
    let modules = ov["modules"].as_array().expect("modules 应为数组");
    assert!(modules
        .iter()
        .any(|m| m["id"] == "cli" && m["ready"] == true));
    assert!(modules
        .iter()
        .any(|m| m["id"] == "mcp" && m["ready"] == true));

    // 2. risk --fail-on-l2 拦截 L2 高危 SQL 并返回退出码 2
    let out = oxh_cmd(&dir)
        .args(["risk", "sql", "DROP TABLE users;", "--fail-on-l2", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "L2 门禁应返回退出码 2");
    let risk = parse_stdout_json(&out);
    assert_eq!(risk["level"], "l2_destructive");

    // 3. toolbox hash hello --json
    let out = oxh_cmd(&dir)
        .args(["toolbox", "hash", "hello", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let hash = parse_stdout_json(&out);
    assert_eq!(
        hash["sha256"],
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );

    // 4. toolbox uuid --count 2 --json
    let out = oxh_cmd(&dir)
        .args(["toolbox", "uuid", "--count", "2", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let uuids = parse_stdout_json(&out);
    assert_eq!(uuids.as_array().unwrap().len(), 2);

    // 5. runtime env --json（至少包含已安装的 rustc）
    let out = oxh_cmd(&dir)
        .args(["runtime", "env", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "runtime env 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let envs = parse_stdout_json(&out);
    assert!(envs
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["id"] == "rustc" && e["installed"] == true));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_vault_sqlite_sql_and_risk_guard_flow() {
    let dir = make_temp_dir("sqlite");
    let db_path = dir.join("cli_test.sqlite");
    let pw = "CliVaultPass#2026";

    // 初始化保险库
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["vault", "init", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "vault init 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let status = parse_stdout_json(&out);
    assert_eq!(status["initialized"], true);
    assert_eq!(status["unlocked"], true);

    // 添加 SQLite 连接
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "测试库",
            "--kind",
            "sqlite",
            "--host",
            &db_path.to_string_lossy(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "conn add 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 列表与连通性测试
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["conn", "list", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let list = parse_stdout_json(&out);
    assert_eq!(list.as_array().unwrap().len(), 1);

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["conn", "test", "测试库", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "conn test 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(parse_stdout_json(&out)["ok"], true);

    // 建表、插入与只读查询
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "sql",
            "测试库",
            "CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t (val) VALUES ('oxh');",
            "--yes",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "sql create/insert 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["sql", "测试库", "SELECT id, val FROM t;", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let query = parse_stdout_json(&out);
    assert_eq!(query["rows"].as_array().unwrap().len(), 1);
    assert_eq!(query["rows"][0][1], "oxh");

    // 未确认 DROP TABLE 必须被风控拦截（退出码 2）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["sql", "测试库", "DROP TABLE t;", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "未确认 DROP TABLE 应被拦截");

    // 口令错误同样必须被拦截（退出码 2）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "sql",
            "测试库",
            "DROP TABLE t;",
            "--yes",
            "--confirm-phrase",
            "WRONG",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "错误口令 DROP TABLE 应被拦截");

    // 正确口令放行执行
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "sql",
            "测试库",
            "DROP TABLE t;",
            "--yes",
            "--confirm-phrase",
            "测试库",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "合法口令 DROP TABLE 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 导出 E2EE .oxhvault 加密备份并校验零明文
    let backup_path = dir.join("backup.oxhvault");
    let backup_pw = "CliBackupPass#2026";
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .env("OXIHELM_BACKUP_PASSWORD", backup_pw)
        .args(["vault", "export", &backup_path.to_string_lossy(), "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "vault export 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let exp_json = parse_stdout_json(&out);
    assert_eq!(exp_json["connectionsCount"], 1);
    let raw_backup = std::fs::read_to_string(&backup_path).unwrap();
    assert!(
        !raw_backup.contains("测试库"),
        ".oxhvault 不得泄露明文连接名"
    );

    // 在第二个隔离目录初始化新保险库并验证 replace 风控门禁与恢复
    let dst_dir = make_temp_dir("sqlite_restore");
    let dst_pw = "CliDstVault#2026";
    let out = oxh_cmd(&dst_dir)
        .env("OXIHELM_VAULT_PASSWORD", dst_pw)
        .args(["vault", "init", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());

    // 无口令 replace 必须返回退出码 2
    let out = oxh_cmd(&dst_dir)
        .env("OXIHELM_VAULT_PASSWORD", dst_pw)
        .env("OXIHELM_BACKUP_PASSWORD", backup_pw)
        .args([
            "vault",
            "import",
            &backup_path.to_string_lossy(),
            "--mode",
            "replace",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "未确认 replace 应被风控拦截");

    // 带 --yes 与 REPLACE_VAULT 放行并可查回连接
    let out = oxh_cmd(&dst_dir)
        .env("OXIHELM_VAULT_PASSWORD", dst_pw)
        .env("OXIHELM_BACKUP_PASSWORD", backup_pw)
        .args([
            "vault",
            "import",
            &backup_path.to_string_lossy(),
            "--mode",
            "replace",
            "--yes",
            "--confirm-phrase",
            "REPLACE_VAULT",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "vault import replace 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let out = oxh_cmd(&dst_dir)
        .env("OXIHELM_VAULT_PASSWORD", dst_pw)
        .args(["conn", "list", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let restored = parse_stdout_json(&out);
    assert_eq!(restored.as_array().unwrap().len(), 1);
    assert_eq!(restored[0]["name"], "测试库");

    // 验证源目录审计日志记录了此前 DROP TABLE 的拦截与放行事件
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["audit", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "audit 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let audit_logs = parse_stdout_json(&out);
    let arr = audit_logs.as_array().expect("audit 应返回数组");
    assert!(arr.iter().any(|e| e["domain"] == "sql"
        && e["riskLevel"] == "l2_destructive"
        && e["allowed"] == false));
    assert!(arr.iter().any(|e| e["domain"] == "sql"
        && e["riskLevel"] == "l2_destructive"
        && e["allowed"] == true));

    let _ = std::fs::remove_dir_all(&dst_dir);
    let _ = std::fs::remove_dir_all(&dir);
}

/// 启动支持并发连接的本地环回 HTTP 测试服务。
fn start_loopback_server() -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);

    let handle = thread::spawn(move || {
        while !stop_flag.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    thread::spawn(move || {
                        // Windows 上 accept 得到的 socket 会继承监听器的非阻塞属性，必须显式切回阻塞模式。
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        let mut buf = [0u8; 4096];
                        let mut total = 0usize;
                        loop {
                            match stream.read(&mut buf[total..]) {
                                Ok(0) => break,
                                Ok(n) => {
                                    total += n;
                                    if buf[..total].windows(4).any(|w| w == b"\r\n\r\n")
                                        || total >= buf.len()
                                    {
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        let body = r#"{"ok":true,"service":"oxh"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                        let _ = stream.shutdown(std::net::Shutdown::Write);
                    });
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });

    (format!("http://{addr}/ping"), stop, handle)
}

#[test]
fn cli_http_bench_and_suite_loopback_flow() {
    let dir = make_temp_dir("http");
    let (url, stop, handle) = start_loopback_server();

    // 1. 单次 HTTP GET 请求
    let out = oxh_cmd(&dir)
        .args(["http", &url, "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "http 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let http_res = parse_stdout_json(&out);
    assert_eq!(http_res["status"], 200);
    assert_eq!(http_res["isJson"], true);

    // 2. 未确认压测必须被拦截（退出码 2）
    let out = oxh_cmd(&dir)
        .args(["bench", &url, "-c", "4", "-n", "12", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "未确认压测应被风控拦截");

    // 3. 确认后压测成功
    let out = oxh_cmd(&dir)
        .args(["bench", &url, "-c", "4", "-n", "12", "--yes", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "bench 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let bench_res = parse_stdout_json(&out);
    assert_eq!(bench_res["totalRequests"], 12);
    assert_eq!(bench_res["successCount"], 12);
    assert!(!bench_res["markdownReport"]
        .as_str()
        .unwrap_or("")
        .is_empty());

    // 4. 离线自动化测试套件生成并执行（断言 totalCases == 4 且含 Markdown 报告）
    let out = oxh_cmd(&dir)
        .args(["suite", &url, "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "suite 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let suite_res = parse_stdout_json(&out);
    assert_eq!(suite_res["totalCases"], 4);
    assert!(!suite_res["markdownReport"]
        .as_str()
        .unwrap_or("")
        .is_empty());

    stop.store(true, Ordering::Relaxed);
    let _ = handle.join();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_conn_add_readonly_ssl_tunnel_flags_and_capability_validation() {
    let dir = make_temp_dir("connadd");
    let pw = "CliVaultPass#2026";
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["vault", "init", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "vault init 失败: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 准备跳板机 SSH 连接与 CA PEM 文件
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "跳板机",
            "--kind",
            "ssh",
            "--host",
            "127.0.0.1",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ssh = parse_stdout_json(&out);
    let ssh_id = ssh["id"].as_str().unwrap().to_string();

    let pem_path = dir.join("ca.pem");
    std::fs::write(
        &pem_path,
        "-----BEGIN CERTIFICATE-----\nMIIBdemo\n-----END CERTIFICATE-----\n",
    )
    .unwrap();

    // SQLite + --read-only
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "本地只读",
            "--kind",
            "sqlite",
            "--host",
            "local.db",
            "--read-only",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let sqlite = parse_stdout_json(&out);
    assert_eq!(sqlite["readOnly"], true);

    // MySQL + 全部安全参数（只读 / verify-ca / 自定义 CA 文件 / SSH 隧道）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "加密MySQL",
            "--kind",
            "mysql",
            "--host",
            "10.0.0.8",
            "--port",
            "3306",
            "--user",
            "app",
            "--db",
            "shop",
            "--read-only",
            "--ssl-mode",
            "verify-ca",
            "--ssl-ca",
            &pem_path.to_string_lossy(),
            "--ssh-tunnel",
            "跳板机",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let mysql = parse_stdout_json(&out);
    assert_eq!(mysql["readOnly"], true);
    assert_eq!(mysql["sslMode"], "verify_ca");
    assert_eq!(mysql["sshTunnelConnectionId"], ssh_id.as_str());
    let ca = mysql["sslCaPem"].as_str().unwrap_or("");
    assert!(
        ca.contains("BEGIN CERTIFICATE"),
        "sslCaPem 应保存 PEM 文本: {ca}"
    );
    assert_eq!(mysql["port"], 3306);

    // 内联 PEM + mTLS（PostgreSQL 支持 --ssl-cert / --ssl-key）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "mTLS-PG",
            "--kind",
            "postgres",
            "--host",
            "10.0.0.9",
            "--ssl-mode",
            "required",
            "--ssl-cert",
            "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----",
            "--ssl-key",
            "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let pg = parse_stdout_json(&out);
    assert_eq!(pg["sslMode"], "required");
    assert!(pg["sslCertPem"]
        .as_str()
        .unwrap_or("")
        .contains("BEGIN CERTIFICATE"));
    assert!(
        pg.get("sslKeyPem").is_none(),
        "ConnectionSummary 序列化必须跳过 mTLS 私钥: {pg}"
    );

    // 校验不支持的引擎参数必须显式拒绝（不静默忽略）
    let cases: Vec<(Vec<&str>, &str)> = vec![
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad1",
                "--kind",
                "sqlite",
                "--host",
                "x.db",
                "--ssl-mode",
                "required",
            ],
            "不支持 --ssl-mode",
        ),
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad2",
                "--kind",
                "mysql",
                "--host",
                "1.2.3.4",
                "--ssl-cert",
                "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----",
                "--ssl-key",
                "-----BEGIN PRIVATE KEY-----\nK\n-----END PRIVATE KEY-----",
            ],
            "不支持 mTLS 客户端证书/私钥",
        ),
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad3",
                "--kind",
                "postgres",
                "--host",
                "1.2.3.4",
                "--ssl-cert",
                "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----",
            ],
            "必须同时提供 --ssl-cert 与 --ssl-key",
        ),
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad4",
                "--kind",
                "sqlite",
                "--host",
                "x.db",
                "--ssh-tunnel",
                "跳板机",
            ],
            "不支持 --ssh-tunnel",
        ),
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad5",
                "--kind",
                "mysql",
                "--host",
                "1.2.3.4",
                "--ssh-tunnel",
                "本地只读",
            ],
            "不是 SSH",
        ),
        (
            vec![
                "conn",
                "add",
                "--name",
                "bad6",
                "--kind",
                "mysql",
                "--host",
                "1.2.3.4",
                "--ssl-ca",
                "no-such-file.pem",
            ],
            "读取 --ssl-ca 指定的 PEM 文件",
        ),
    ];
    for (args, expected) in cases {
        let out = oxh_cmd(&dir)
            .env("OXIHELM_VAULT_PASSWORD", pw)
            .args(args)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1), "应拒绝非法参数组合: {expected}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains(expected),
            "期望错误含 `{expected}`，实际: {stderr}"
        );
    }

    // 数据导入能力校验：无效 PEM 文件内容应拒绝
    let bad_pem = dir.join("bad.pem");
    std::fs::write(&bad_pem, "not a pem file").unwrap();
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "bad7",
            "--kind",
            "mysql",
            "--host",
            "1.2.3.4",
            "--ssl-ca",
            &bad_pem.to_string_lossy(),
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("不是有效 PEM"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_explain_lineage_docs_subcommands_on_sqlite() {
    let dir = make_temp_dir("analysis_cmds");
    let db_path = dir.join("analysis.sqlite");
    let pw = "CliVaultPass#2026";
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["vault", "init", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "分析库",
            "--kind",
            "sqlite",
            "--host",
            &db_path.to_string_lossy(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let setup_sql = "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
        CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT, price REAL);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), product_id INTEGER, total REAL);
        CREATE VIEW v_order_summary AS SELECT o.id AS order_id, u.email AS customer_email FROM orders o JOIN users u ON o.user_id = u.id;
        CREATE TRIGGER trg_users_audit AFTER INSERT ON users BEGIN UPDATE users SET email = NEW.email WHERE id = NEW.id; END;";
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["sql", "分析库", setup_sql, "--yes", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    // explain（JSON 与文本摘要）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "explain",
            "分析库",
            "SELECT * FROM orders WHERE user_id = 1",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let explain = parse_stdout_json(&out);
    assert_eq!(explain["engine"], "sqlite");
    assert!(!explain["executedSql"].as_str().unwrap_or("").is_empty());

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["explain", "分析库", "SELECT * FROM orders"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("引擎：sqlite") && stdout.contains("执行语句："),
        "{stdout}"
    );

    // lineage（JSON 四档证据 + 历史文件推测）
    let history_file = dir.join("history.sql");
    std::fs::write(
        &history_file,
        "SELECT o.id, p.sku FROM orders o JOIN products p ON o.product_id = p.id\n",
    )
    .unwrap();
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "lineage",
            "分析库",
            "--history-file",
            &history_file.to_string_lossy(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let lineage = parse_stdout_json(&out);
    let relations = lineage["relations"].as_array().unwrap();
    for confidence in ["foreignKey", "viewAst", "historyHint"] {
        assert!(
            relations.iter().any(|r| r["confidence"] == confidence),
            "缺少 {confidence}: {relations:?}"
        );
    }
    assert_eq!(lineage["viewAstParsed"], 1);
    assert_eq!(lineage["historyQueriesParsed"], 1);
    assert_eq!(
        lineage["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["kind"] == "view")
            .count(),
        1
    );

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["lineage", "分析库"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("视图 AST") && stdout.contains("v_order_summary.customer_email"),
        "{stdout}"
    );

    // docs（结构化表/视图/对象；--no-objects 过滤对象）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["docs", "分析库", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let docs = parse_stdout_json(&out);
    assert_eq!(docs["database"], "main");
    let table_names: Vec<&str> = docs["tables"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["table"].as_str())
        .collect();
    assert!(
        table_names.contains(&"orders") && table_names.contains(&"v_order_summary"),
        "{table_names:?}"
    );
    assert!(docs["objects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["name"] == "trg_users_audit"));
    assert!(docs["failed"].as_array().unwrap().is_empty());

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["docs", "分析库", "--no-objects", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(parse_stdout_json(&out)["objects"]
        .as_array()
        .unwrap()
        .is_empty());

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["docs", "分析库"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("数据库：main") && stdout.contains("TRIGGER"),
        "{stdout}"
    );

    // 不支持 EXPLAIN 的引擎明确报错（不需要真实连接；SQL Server / Oracle 现已支持）
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "mongo占位",
            "--kind",
            "mongodb",
            "--host",
            "127.0.0.1",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["explain", "mongo占位", "SELECT 1"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("不支持 EXPLAIN"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_read_write_timeout_flags_apply_and_reject_out_of_range() {
    let dir = make_temp_dir("timeout");
    let db_path = dir.join("timeout.sqlite");
    let pw = "TimeoutFlag#2027";

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args(["vault", "init", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "conn",
            "add",
            "--name",
            "超时库",
            "--kind",
            "sqlite",
            "--host",
            &db_path.to_string_lossy(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 越界超时在命令执行前被拒绝（退出码 2），且给出字段级原因
    let out = oxh_cmd(&dir)
        .args(["overview", "--read-timeout-ms", "86400001", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2), "越界读超时应返回退出码 2");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("读超时"),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 合法参数：60ms 读超时让慢查询超时取消，错误信息包含「只读查询超过」
    let slow_sql = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT sum(x) FROM c";
    let out = oxh_cmd(&dir)
        .env("OXIHELM_VAULT_PASSWORD", pw)
        .args([
            "sql",
            "超时库",
            slow_sql,
            "--read-timeout-ms",
            "60",
            "--write-timeout-ms",
            "0",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1), "超时查询应失败退出");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("只读查询超过"), "stderr={stderr}");
    assert!(stderr.contains("60 毫秒"), "stderr={stderr}");

    let _ = std::fs::remove_dir_all(&dir);
}
