//! mTLS 客户端私钥 PEM（`ssl_key_pem`）的落盘加密、历史明文迁移与主密码轮换重加密。
//!
//! 存储格式：`enc:v1:<nonce_b64>:<ciphertext_b64>`，AES-256-GCM 加密并以
//! `connection:ssl_key:<connection_id>` 作为 AAD，与连接记录强绑定。
//! 历史版本曾以明文写入 `connections.ssl_key_pem`，解锁时自动迁移为密文。

use oxihelm_types::{OxiError, OxiResult};
use rusqlite::{params, Connection, Transaction};

use crate::{decrypt_with_aad, encrypt_with_aad, MasterKey};

const TLS_KEY_PREFIX: &str = "enc:v1:";

fn tls_key_aad(connection_id: &str) -> String {
    format!("connection:ssl_key:{connection_id}")
}

/// 判断存储值是否为本模块加密后的密文格式。
pub(crate) fn is_encrypted_tls_key(stored: &str) -> bool {
    stored.starts_with(TLS_KEY_PREFIX)
}

/// 加密 mTLS 私钥明文为可落盘密文。
pub(crate) fn encrypt_tls_key(
    key: &MasterKey,
    connection_id: &str,
    plaintext: &str,
) -> OxiResult<String> {
    let aad = tls_key_aad(connection_id);
    let (nonce_b64, ct_b64) = encrypt_with_aad(key, plaintext.as_bytes(), aad.as_bytes())?;
    Ok(format!("{TLS_KEY_PREFIX}{nonce_b64}:{ct_b64}"))
}

/// 解密落盘值；兼容历史明文记录（原样返回，供解锁迁移或保存时重新加密）。
pub(crate) fn decrypt_tls_key(
    key: &MasterKey,
    connection_id: &str,
    stored: &str,
) -> OxiResult<String> {
    if !is_encrypted_tls_key(stored) {
        return Ok(stored.trim().to_string());
    }
    let rest = &stored[TLS_KEY_PREFIX.len()..];
    let (nonce_b64, ct_b64) = rest
        .split_once(':')
        .ok_or_else(|| OxiError::Crypto("mTLS 私钥密文格式非法".into()))?;
    let aad = tls_key_aad(connection_id);
    let bytes = decrypt_with_aad(key, nonce_b64, ct_b64, aad.as_bytes())?;
    String::from_utf8(bytes)
        .map_err(|e| OxiError::Crypto(format!("解密 mTLS 私钥内容非合法 UTF-8: {e}")))
}

/// 保存连接时解析 ssl_key_pem 的落盘值：
/// - `None`（未提供）→ 保留旧私钥（历史明文自动重新加密）；
/// - `Some("")` / 纯空白 → 显式清除已保存私钥；
/// - `Some(非空)` → 加密替换为新私钥。
pub(crate) fn encrypt_ssl_key_for_save(
    key: &MasterKey,
    connection_id: &str,
    input_pem: Option<&str>,
    old_stored: Option<&str>,
) -> OxiResult<Option<String>> {
    match input_pem {
        Some(raw) if raw.trim().is_empty() => Ok(None),
        Some(raw) => Ok(Some(encrypt_tls_key(key, connection_id, raw.trim())?)),
        None => match old_stored.map(str::trim).filter(|s| !s.is_empty()) {
            Some(stored) => {
                let plain = decrypt_tls_key(key, connection_id, stored)?;
                Ok(Some(encrypt_tls_key(key, connection_id, &plain)?))
            }
            None => Ok(None),
        },
    }
}

/// 内部读取连接时解密 ssl_key_pem（空值/仅空白返回 None）。
pub(crate) fn decrypt_stored_ssl_key(
    key: &MasterKey,
    connection_id: &str,
    stored: Option<&str>,
) -> OxiResult<Option<String>> {
    match stored.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => Ok(Some(decrypt_tls_key(key, connection_id, value)?)),
        None => Ok(None),
    }
}

/// 解锁流程中把历史明文 `ssl_key_pem` 迁移为密文（幂等）。
///
/// 必须在把主密钥写入 `VaultStore.master_key` 之前调用：若迁移失败，解锁整体失败且保险库保持锁定态。
pub(crate) fn migrate_legacy_tls_keys(conn: &Connection, key: &MasterKey) -> OxiResult<usize> {
    let mut stmt = conn
        .prepare("SELECT id, ssl_key_pem FROM connections WHERE ssl_key_pem IS NOT NULL")
        .map_err(|e| OxiError::Storage(format!("读取待迁移 mTLS 私钥失败: {e}")))?;
    let rows: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| OxiError::Storage(format!("扫描待迁移 mTLS 私钥失败: {e}")))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    let mut migrated = 0usize;
    for (id, stored) in rows {
        if stored.trim().is_empty() || is_encrypted_tls_key(&stored) {
            continue;
        }
        let cipher = encrypt_tls_key(key, &id, stored.trim())?;
        conn.execute(
            "UPDATE connections SET ssl_key_pem = ?1 WHERE id = ?2",
            params![cipher, id],
        )
        .map_err(|e| OxiError::Storage(format!("迁移 mTLS 私钥密文失败: {e}")))?;
        migrated += 1;
    }
    Ok(migrated)
}

/// 主密码轮换前预计算全部 mTLS 私钥的新密文（含历史明文记录）。
pub(crate) fn prepare_reencrypt_tls_keys(
    conn: &Connection,
    old_key: &MasterKey,
    new_key: &MasterKey,
) -> OxiResult<Vec<(String, String)>> {
    let mut stmt = conn
        .prepare("SELECT id, ssl_key_pem FROM connections WHERE ssl_key_pem IS NOT NULL")
        .map_err(|e| OxiError::Storage(format!("读取待重加密 mTLS 私钥失败: {e}")))?;
    let rows: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| OxiError::Storage(format!("扫描待重加密 mTLS 私钥失败: {e}")))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    let mut out = Vec::new();
    for (id, stored) in rows {
        if stored.trim().is_empty() {
            continue;
        }
        let plain = decrypt_tls_key(old_key, &id, &stored)?;
        out.push((id.clone(), encrypt_tls_key(new_key, &id, &plain)?));
    }
    Ok(out)
}

/// 在主密码轮换事务内写入新的 mTLS 私钥密文。
pub(crate) fn apply_reencrypt_tls_keys(
    tx: &Transaction<'_>,
    items: Vec<(String, String)>,
) -> OxiResult<()> {
    for (id, cipher) in items {
        tx.execute(
            "UPDATE connections SET ssl_key_pem = ?1 WHERE id = ?2",
            params![cipher, id],
        )
        .map_err(|e| OxiError::Storage(format!("更新 mTLS 私钥密文失败: {e}")))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_tls_key_roundtrip_and_tamper_detection() {
        let key = MasterKey([7u8; 32]);
        let plain = "-----BEGIN PRIVATE KEY-----\nTEST-KEY-MATERIAL\n-----END PRIVATE KEY-----";
        let cipher = encrypt_tls_key(&key, "conn-1", plain).unwrap();
        assert!(is_encrypted_tls_key(&cipher));
        assert!(!cipher.contains("TEST-KEY-MATERIAL"));
        assert_eq!(decrypt_tls_key(&key, "conn-1", &cipher).unwrap(), plain);

        // 绑定连接 ID：跨连接解密必须失败
        assert!(decrypt_tls_key(&key, "conn-2", &cipher).is_err());
        // 密文篡改必须失败
        let mut tampered = cipher.clone();
        tampered.push('A');
        assert!(decrypt_tls_key(&key, "conn-1", &tampered).is_err());
        // 历史明文兼容读取
        assert_eq!(decrypt_tls_key(&key, "conn-1", plain).unwrap(), plain);
    }

    #[test]
    fn test_save_preserves_existing_key_encrypts_legacy_and_explicit_clear() {
        let key = MasterKey([9u8; 32]);
        // 新建：加密输入
        let saved = encrypt_ssl_key_for_save(&key, "c1", Some("  KEY-PEM  "), None)
            .unwrap()
            .unwrap();
        assert!(is_encrypted_tls_key(&saved));
        assert!(!saved.contains("KEY-PEM"));
        // 更新未提供私钥（None）：保留旧密钥（重新加密）
        let preserved = encrypt_ssl_key_for_save(&key, "c1", None, Some(&saved))
            .unwrap()
            .unwrap();
        assert_eq!(decrypt_tls_key(&key, "c1", &preserved).unwrap(), "KEY-PEM");
        // 更新未提供私钥且旧值为历史明文：自动转为密文
        let upgraded = encrypt_ssl_key_for_save(&key, "c1", None, Some("LEGACY-PLAIN"))
            .unwrap()
            .unwrap();
        assert!(is_encrypted_tls_key(&upgraded));
        assert!(!upgraded.contains("LEGACY-PLAIN"));
        assert_eq!(
            decrypt_tls_key(&key, "c1", &upgraded).unwrap(),
            "LEGACY-PLAIN"
        );
        // 显式空字符串：清除已保存私钥
        assert!(encrypt_ssl_key_for_save(&key, "c1", Some(""), Some(&saved))
            .unwrap()
            .is_none());
        assert!(
            encrypt_ssl_key_for_save(&key, "c1", Some("   "), Some(&saved))
                .unwrap()
                .is_none()
        );
        // 无旧值且未提供则保持 None
        assert!(encrypt_ssl_key_for_save(&key, "c1", None, None)
            .unwrap()
            .is_none());
    }
}
