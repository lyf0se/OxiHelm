//! mTLS 私钥落盘加密回归测试：禁止明文落盘、禁止摘要/MCP 序列化泄漏、解锁迁移与改密重加密。

use std::path::PathBuf;

use oxihelm_types::{ConnectionKind, EnvironmentTag, SaveConnectionInput, VaultImportMode};
use oxihelm_vault::VaultStore;
use rusqlite::Connection;

const MASTER_PW: &str = "VaultTlsKey#2026";
const LEGACY_KEY_PEM: &str =
    "-----BEGIN PRIVATE KEY-----\nMIILEGACYPLAINTEXTKEYMATERIAL1234567890\n-----END PRIVATE KEY-----";
const NEW_KEY_PEM: &str =
    "-----BEGIN PRIVATE KEY-----\nMIINEWPKCS8KEYMATERIAL0987654321ABCDEF\n-----END PRIVATE KEY-----";

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_vault_tls_key_{label}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn save_input(id: Option<String>, key_pem: Option<&str>) -> SaveConnectionInput {
    SaveConnectionInput {
        id,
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
        ssl_cert_pem: Some("-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----".into()),
        ssl_key_pem: key_pem.map(str::to_string),
        secret_payload: Some("db-password-secret".into()),
    }
}

fn stored_ssl_key(db_path: &std::path::Path, conn_id: &str) -> String {
    let conn = Connection::open(db_path).unwrap();
    conn.query_row(
        "SELECT ssl_key_pem FROM connections WHERE id = ?1",
        [conn_id],
        |r| r.get::<_, String>(0),
    )
    .unwrap()
}

#[test]
fn test_ssl_key_pem_encrypted_at_rest_and_never_serialized() {
    let dir = temp_dir("at_rest");
    let db_path = dir.join("oxihelm_vault.db");
    let mut store = VaultStore::open(&dir).unwrap();
    store.initialize(MASTER_PW).unwrap();

    let saved = store
        .save_connection(save_input(None, Some(LEGACY_KEY_PEM)))
        .unwrap();
    // save_connection 返回的摘要不回显私钥
    assert!(saved.ssl_key_pem.is_none());
    let saved_json = serde_json::to_string(&saved).unwrap();
    assert!(!saved_json.contains("PRIVATE KEY"));
    assert!(!saved_json.contains("LEGACYPLAINTEXT"));

    // 数据库列为密文，磁盘文件与 WAL 中不得出现明文私钥
    let stored = stored_ssl_key(&db_path, &saved.id);
    assert!(stored.starts_with("enc:v1:"), "应为密文格式: {stored}");
    assert!(!stored.contains("PRIVATE KEY"));
    for suffix in ["", "-wal", "-shm"] {
        let p = dir.join(format!("oxihelm_vault.db{suffix}"));
        if let Ok(bytes) = std::fs::read(&p) {
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("LEGACYPLAINTEXTKEYMATERIAL"),
                "磁盘文件 {} 泄漏明文 mTLS 私钥",
                p.display()
            );
        }
    }

    // 摘要列表与 JSON 序列化不返回私钥
    let list = store.list_connections().unwrap();
    assert!(list[0].ssl_key_pem.is_none());
    let list_json = serde_json::to_string(&list).unwrap();
    assert!(!list_json.contains("PRIVATE KEY"));
    assert!(!list_json.contains("LEGACYPLAINTEXT"));
    assert!(!list_json.contains("enc:v1:"));

    // 内部建连路径可解密出私钥；即便该摘要被序列化也不泄漏
    let (full, secret) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full.ssl_key_pem.as_deref(), Some(LEGACY_KEY_PEM));
    assert_eq!(secret.as_deref(), Some("db-password-secret"));
    let full_json = serde_json::to_string(&full).unwrap();
    assert!(!full_json.contains("PRIVATE KEY"));
    assert!(!full_json.contains("LEGACYPLAINTEXT"));

    // 编辑留空 sslKeyPem 必须保留旧私钥；显式提供新私钥则替换
    store
        .save_connection(save_input(Some(saved.id.clone()), None))
        .unwrap();
    let (full2, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full2.ssl_key_pem.as_deref(), Some(LEGACY_KEY_PEM));
    store
        .save_connection(save_input(Some(saved.id.clone()), Some(NEW_KEY_PEM)))
        .unwrap();
    let (full3, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full3.ssl_key_pem.as_deref(), Some(NEW_KEY_PEM));

    // 锁定后重新解锁仍可解密
    store.lock().unwrap();
    store.unlock(MASTER_PW).unwrap();
    let (full4, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full4.ssl_key_pem.as_deref(), Some(NEW_KEY_PEM));

    // 主密码轮换后密文正确重加密：旧密码失效、新密码可解密出原私钥
    store
        .change_master_password(MASTER_PW, "VaultTlsKey#New2026")
        .unwrap();
    let (full5, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full5.ssl_key_pem.as_deref(), Some(NEW_KEY_PEM));
    store.lock().unwrap();
    assert!(store.unlock(MASTER_PW).is_err());
    store.unlock("VaultTlsKey#New2026").unwrap();
    let stored_after = stored_ssl_key(&db_path, &saved.id);
    assert!(stored_after.starts_with("enc:v1:"));
    assert!(!stored_after.contains("PRIVATE KEY"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_unlock_migrates_legacy_plaintext_ssl_key() {
    let dir = temp_dir("legacy_migration");
    let db_path = dir.join("oxihelm_vault.db");
    let mut store = VaultStore::open(&dir).unwrap();
    store.initialize(MASTER_PW).unwrap();
    let saved = store.save_connection(save_input(None, None)).unwrap();
    // 模拟历史版本直接以明文写入 ssl_key_pem
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE connections SET ssl_key_pem = ?1 WHERE id = ?2",
            rusqlite::params![LEGACY_KEY_PEM, saved.id],
        )
        .unwrap();
    }
    store.lock().unwrap();
    store.unlock(MASTER_PW).unwrap();

    let stored = stored_ssl_key(&db_path, &saved.id);
    assert!(
        stored.starts_with("enc:v1:"),
        "解锁后历史明文私钥应自动迁移为密文: {stored}"
    );
    assert!(!stored.contains("PRIVATE KEY"));
    let (full, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(full.ssl_key_pem.as_deref(), Some(LEGACY_KEY_PEM));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_vault_restore_encrypts_ssl_key_without_plaintext_on_disk() {
    let src_dir = temp_dir("restore_src");
    let mut src = VaultStore::open(&src_dir).unwrap();
    src.initialize(MASTER_PW).unwrap();
    src.save_connection(save_input(None, Some(LEGACY_KEY_PEM)))
        .unwrap();
    let backup_pw = "BackupPass#2026";
    let bundle = src.export_encrypted_bundle(backup_pw).unwrap();

    let dst_dir = temp_dir("restore_dst");
    let dst_db = dst_dir.join("oxihelm_vault.db");
    let mut dst = VaultStore::open(&dst_dir).unwrap();
    dst.initialize(MASTER_PW).unwrap();
    let res = dst
        .import_encrypted_bundle(&bundle.bundle_json, backup_pw, VaultImportMode::Replace)
        .unwrap();
    assert_eq!(res.connections_imported, 1);
    let conns = dst.list_connections().unwrap();
    assert_eq!(conns.len(), 1);
    let stored = stored_ssl_key(&dst_db, &conns[0].id);
    assert!(stored.starts_with("enc:v1:"));
    assert!(!stored.contains("PRIVATE KEY"));
    let (full, _) = dst.get_connection_with_secret(&conns[0].id).unwrap();
    assert_eq!(full.ssl_key_pem.as_deref(), Some(LEGACY_KEY_PEM));

    let _ = std::fs::remove_dir_all(&src_dir);
    let _ = std::fs::remove_dir_all(&dst_dir);
}

#[test]
fn test_unlock_migration_failure_leaves_vault_locked() {
    let dir = temp_dir("unlock_fail");
    let db_path = dir.join("oxihelm_vault.db");
    let mut store = VaultStore::open(&dir).unwrap();
    store.initialize(MASTER_PW).unwrap();
    let saved = store.save_connection(save_input(None, None)).unwrap();
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE connections SET ssl_key_pem = ?1 WHERE id = ?2",
            rusqlite::params![LEGACY_KEY_PEM, saved.id],
        )
        .unwrap();
        // 注入触发器令解锁迁移写库失败
        conn.execute_batch(
            "CREATE TRIGGER block_tls_migration BEFORE UPDATE ON connections
             BEGIN SELECT RAISE(ABORT, 'migration blocked'); END;",
        )
        .unwrap();
    }
    store.lock().unwrap();
    let err = store
        .unlock(MASTER_PW)
        .expect_err("迁移失败时解锁必须返回错误");
    assert!(err.to_string().contains("迁移 mTLS 私钥密文失败"), "{err}");
    // 关键：解锁失败后保险库必须保持锁定，列表/读取/内部解密均不可用
    assert!(!store.status().unwrap().unlocked);
    assert!(store.list_connections().is_err());
    let list_err = store.list_connections().unwrap_err();
    assert!(
        list_err.to_string().contains("锁定"),
        "解锁失败后应返回保险库已锁定: {list_err}"
    );
    assert!(store.get_connection_with_secret(&saved.id).is_err());

    // 解除阻塞后再次解锁成功并完成迁移
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("DROP TRIGGER block_tls_migration;")
            .unwrap();
    }
    store.unlock(MASTER_PW).unwrap();
    assert!(store.status().unwrap().unlocked);
    let stored = stored_ssl_key(&db_path, &saved.id);
    assert!(stored.starts_with("enc:v1:"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_update_with_explicit_empty_key_clears_saved_mtls_key() {
    let dir = temp_dir("clear_key");
    let db_path = dir.join("oxihelm_vault.db");
    let mut store = VaultStore::open(&dir).unwrap();
    store.initialize(MASTER_PW).unwrap();
    let saved = store
        .save_connection(save_input(None, Some(LEGACY_KEY_PEM)))
        .unwrap();
    let (before, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert_eq!(before.ssl_key_pem.as_deref(), Some(LEGACY_KEY_PEM));

    // 前端显式清除（提交 sslKeyPem: ""）必须清掉库内密文，而不是被当作“保留旧值”
    store
        .save_connection(save_input(Some(saved.id.clone()), Some("")))
        .unwrap();
    let (after, _) = store.get_connection_with_secret(&saved.id).unwrap();
    assert!(after.ssl_key_pem.is_none(), "显式空串必须清除已保存私钥");
    let conn = Connection::open(&db_path).unwrap();
    let stored: Option<String> = conn
        .query_row(
            "SELECT ssl_key_pem FROM connections WHERE id = ?1",
            [&saved.id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(stored.is_none(), "数据库列应为 NULL: {stored:?}");
    let _ = std::fs::remove_dir_all(&dir);
}
