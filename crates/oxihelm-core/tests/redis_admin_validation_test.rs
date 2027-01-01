//! Redis 管理能力（P1-7）服务端校验与只读/风控拦截回归（无需真实 Redis 服务）。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, EnvironmentTag, RedisBatchDeleteInput, RedisSetTtlInput, SaveConnectionInput,
};

fn save_redis_conn(core: &OxiHelmCore, name: &str, read_only: bool) -> String {
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.into(),
        kind: ConnectionKind::Redis,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".into(),
        port: 1,
        username: None,
        database: Some("0".into()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: None,
    })
    .unwrap()
    .id
}

#[tokio::test]
async fn redis_admin_methods_validate_before_network_and_enforce_risk_and_read_only() {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_redis_admin_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("RedisAdmin#2026").unwrap();
    let writable = save_redis_conn(&core, "redis-writable", false);
    let read_only = save_redis_conn(&core, "redis-readonly", true);

    // 输入校验先于网络访问
    let empty_keys = core
        .redis_delete_keys(RedisBatchDeleteInput {
            connection_id: writable.clone(),
            db: Some(0),
            keys: vec!["  ".into()],
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect_err("空键列表应被校验拒绝");
    assert!(empty_keys.to_string().contains("不能为空"));

    let bad_ttl = core
        .redis_set_key_ttl(RedisSetTtlInput {
            connection_id: writable.clone(),
            db: Some(0),
            key: "session:1".into(),
            expire_secs: Some(0),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect_err("0 秒 TTL 应被校验拒绝");
    assert!(bad_ttl.to_string().contains("TTL"));

    let empty_key = core
        .redis_set_key_ttl(RedisSetTtlInput {
            connection_id: writable.clone(),
            db: Some(0),
            key: "   ".into(),
            expire_secs: Some(30),
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect_err("空键名应被校验拒绝");
    assert!(empty_key.to_string().contains("键名不能为空"));

    // 写操作未确认 → 风控拦截（网络不可达也不会走到连接错误）
    let unconfirmed_delete = core
        .redis_delete_keys(RedisBatchDeleteInput {
            connection_id: writable.clone(),
            db: Some(0),
            keys: vec!["session:1".into()],
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .expect_err("未确认的批量删除应被风控拦截");
    let msg = unconfirmed_delete.to_string();
    assert!(
        msg.contains("确认") || msg.contains("拦截"),
        "unexpected: {msg}"
    );

    let unconfirmed_ttl = core
        .redis_set_key_ttl(RedisSetTtlInput {
            connection_id: writable.clone(),
            db: Some(0),
            key: "session:1".into(),
            expire_secs: Some(30),
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .expect_err("未确认的 TTL 修改应被风控拦截");
    let msg = unconfirmed_ttl.to_string();
    assert!(
        msg.contains("确认") || msg.contains("拦截"),
        "unexpected: {msg}"
    );

    // 只读连接一律拒绝写入
    let ro_delete = core
        .redis_delete_keys(RedisBatchDeleteInput {
            connection_id: read_only.clone(),
            db: Some(0),
            keys: vec!["session:1".into()],
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect_err("只读连接应拒绝批量删除");
    assert!(ro_delete.to_string().contains("只读"), "{ro_delete:?}");
    let ro_ttl = core
        .redis_set_key_ttl(RedisSetTtlInput {
            connection_id: read_only,
            db: Some(0),
            key: "session:1".into(),
            expire_secs: None,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .expect_err("只读连接应拒绝 TTL 修改");
    assert!(ro_ttl.to_string().contains("只读"), "{ro_ttl:?}");

    let _ = std::fs::remove_dir_all(&dir);
}
