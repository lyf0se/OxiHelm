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

fn save_conn_typed(
    core: &OxiHelmCore,
    name: &str,
    kind: ConnectionKind,
    env: EnvironmentTag,
    read_only: bool,
) -> String {
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.into(),
        kind,
        env,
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
async fn redis_transfer_rejects_readonly_target_and_wrong_connection_kind() {
    use oxihelm_types::{RedisBackupInput, RedisTransferInput};
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_redis_admin_review_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("RedisAdmin#Review2026").unwrap();
    let source_prod = save_conn_typed(
        &core,
        "redis-prod-source",
        ConnectionKind::Redis,
        EnvironmentTag::Prod,
        false,
    );
    let target_ro = save_conn_typed(
        &core,
        "redis-ro-target",
        ConnectionKind::Redis,
        EnvironmentTag::Dev,
        true,
    );
    let source_ro = save_conn_typed(
        &core,
        "redis-ro-source",
        ConnectionKind::Redis,
        EnvironmentTag::Dev,
        true,
    );
    let target_rw = save_conn_typed(
        &core,
        "redis-rw-target",
        ConnectionKind::Redis,
        EnvironmentTag::Dev,
        false,
    );
    let mysql_conn = save_conn_typed(
        &core,
        "mysql-not-redis",
        ConnectionKind::Mysql,
        EnvironmentTag::Dev,
        false,
    );

    // P1 回归：PROD 源 + delete_source=true 时风控语境落在源端，但只读目标仍必须被拒绝（不得穿透写入/REPLACE）
    let err = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: source_prod.clone(),
                source_db: Some(0),
                pattern: "*".into(),
                target_connection_id: target_ro.clone(),
                target_db: Some(1),
                replace: true,
                delete_source: true,
                confirmed: true,
                confirm_phrase: Some("redis-prod-source".into()),
            },
            "review-transfer-1".into(),
            |_| {},
        )
        .await
        .expect_err("只读目标必须被拒绝");
    assert!(format!("{err}").contains("只读"), "{err}");

    // 非 PROD 源、delete_source=false：只读目标同样被拒绝
    let err = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: target_rw.clone(),
                source_db: Some(0),
                pattern: "*".into(),
                target_connection_id: target_ro.clone(),
                target_db: Some(1),
                replace: false,
                delete_source: false,
                confirmed: true,
                confirm_phrase: Some("redis-rw-target".into()),
            },
            "review-transfer-2".into(),
            |_| {},
        )
        .await
        .expect_err("只读目标必须被拒绝");
    assert!(format!("{err}").contains("只读"), "{err}");

    // delete_source=true 时只读源连接也必须被拒绝
    let err = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: source_ro.clone(),
                source_db: Some(0),
                pattern: "*".into(),
                target_connection_id: target_rw.clone(),
                target_db: Some(1),
                replace: false,
                delete_source: true,
                confirmed: true,
                confirm_phrase: Some("redis-rw-target".into()),
            },
            "review-transfer-3".into(),
            |_| {},
        )
        .await
        .expect_err("只读源连接不得删除源键");
    assert!(format!("{err}").contains("只读"), "{err}");

    // P3 回归：非 Redis 连接不得调用 Redis 备份/迁移能力
    let err = core
        .redis_transfer_keys(
            RedisTransferInput {
                source_connection_id: mysql_conn.clone(),
                source_db: Some(0),
                pattern: "*".into(),
                target_connection_id: target_rw.clone(),
                target_db: Some(1),
                replace: false,
                delete_source: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "review-transfer-4".into(),
            |_| {},
        )
        .await
        .expect_err("MySQL 连接不得用于 Redis 迁移");
    assert!(format!("{err}").contains("必须选择 Redis 连接"), "{err}");

    let err = core
        .redis_backup_to_file(
            RedisBackupInput {
                connection_id: mysql_conn,
                db: Some(0),
                pattern: "*".into(),
                output_path: dir
                    .join("should-not-exist.jsonl")
                    .to_string_lossy()
                    .into_owned(),
            },
            "review-backup-1".into(),
            |_| {},
        )
        .await
        .expect_err("MySQL 连接不得用于 Redis 备份");
    assert!(format!("{err}").contains("必须选择 Redis 连接"), "{err}");
    let _ = std::fs::remove_dir_all(&dir);
}
