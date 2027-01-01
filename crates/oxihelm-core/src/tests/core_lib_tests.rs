//! OxiHelm 核心入口（便携目录解析 / 模块能力清单 / 保险库与概览）单元测试。

use super::*;
use oxihelm_types::{ActionDomain, ConnectionKind, EnvironmentTag, RiskLevel};

#[test]
fn test_core_end_to_end_flow() {
    let dir = std::env::temp_dir().join(format!("oxihelm_core_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let core = OxiHelmCore::open_at(&dir).unwrap();
    let overview = core.overview().unwrap();
    assert!(!overview.vault.initialized);

    core.vault_initialize("CorePass#2026").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "本地开发 Redis".to_string(),
            kind: ConnectionKind::Redis,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".to_string(),
            port: 6379,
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
            secret_payload: Some("redis-pass".to_string()),
        })
        .unwrap();
    assert_eq!(core.list_connections().unwrap().len(), 1);

    let risk = core.assess_risk(RiskAssessInput::new(
        ActionDomain::Sql,
        "DROP TABLE users",
        EnvironmentTag::Dev,
        conn.name.clone(),
    ));
    assert_eq!(risk.level, RiskLevel::L2Destructive);

    core.vault_lock().unwrap();
    assert!(!core.vault_status().unwrap().unlocked);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_core_sqlite_and_risk_guard_enforcement() {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_core_guard_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let target_db = dir.join("demo.sqlite");

    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("GuardPass#2026").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "本地演示 SQLite".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: target_db.to_string_lossy().to_string(),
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

    // 建表与插入（L1：未确认必须被服务端拦截）
    let blocked_create = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(matches!(blocked_create, Err(OxiError::RiskBlocked(_))));

    // 确认后成功建表与插入
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('rust'), ('helm');"
            .to_string(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    // L0 只读查询无需确认即可直出
    let rows = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "SELECT name FROM items ORDER BY id ASC".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
    assert_eq!(rows.rows.len(), 2);

    // L2 无 WHERE DELETE：即使 confirmed=true，未输入准确确认词也必须被拦
    let blocked_del = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "DELETE FROM items".to_string(),
            confirmed: true,
            confirm_phrase: Some("WRONG_PHRASE".to_string()),
        })
        .await;
    assert!(matches!(blocked_del, Err(OxiError::RiskBlocked(_))));

    // 输入正确连接名口令后放行执行
    let deleted = core
        .db_execute_query(DbQueryInput {
            connection_id: conn.id.clone(),
            database: None,
            sql: "DELETE FROM items".to_string(),
            confirmed: true,
            confirm_phrase: Some("本地演示 SQLite".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(deleted.affected_rows, 2);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_core_ssh_exec_risk_guard_blocks_rm_rf() {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_core_ssh_guard_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("SshGuard#2026").unwrap();

    let ssh_conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "测试跳板机".to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Prod,
            host: "127.0.0.1".to_string(),
            port: 22,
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
            secret_payload: Some("dummy-pass".to_string()),
        })
        .unwrap();

    // 未确认高危 rm -rf 必须在建立 SSH 连接之前就被服务端强行拦截
    let res = core
        .ssh_exec_command(SshExecInput {
            connection_id: ssh_conn.id.clone(),
            command: "rm -rf /var/www".to_string(),
            confirmed: false,
            confirm_phrase: None,
        })
        .await;
    assert!(matches!(res, Err(OxiError::RiskBlocked(_))));

    // 口令不匹配同样必须拦截
    let res2 = core
        .ssh_exec_command(SshExecInput {
            connection_id: ssh_conn.id,
            command: "rm -rf /var/www".to_string(),
            confirmed: true,
            confirm_phrase: Some("WRONG".to_string()),
        })
        .await;
    assert!(matches!(res2, Err(OxiError::RiskBlocked(_))));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_resolve_data_dir_portable_precedence() {
    let root = std::env::temp_dir().join(format!(
        "oxihelm_portable_test_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let exe_dir = root.join("exe_dir");
    let cwd_dir = root.join("cwd_dir");
    std::fs::create_dir_all(exe_dir.join("oxihelm-data")).unwrap();
    std::fs::create_dir_all(cwd_dir.join("oxihelm-data")).unwrap();

    // 1. exe 同级与 cwd 同时存在时，优先 exe 同级
    assert_eq!(
        resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir)),
        exe_dir.join("oxihelm-data")
    );

    // 2. 仅 cwd 存在时使用 cwd
    std::fs::remove_dir_all(exe_dir.join("oxihelm-data")).unwrap();
    assert_eq!(
        resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir)),
        cwd_dir.join("oxihelm-data")
    );

    // 3. 都不存在时回退系统标准应用数据目录
    std::fs::remove_dir_all(cwd_dir.join("oxihelm-data")).unwrap();
    let fallback = resolve_data_dir_with(Some(&exe_dir), Some(&cwd_dir));
    assert!(fallback.ends_with("OxiHelm"));
    let _ = std::fs::remove_dir_all(&root);
}
