//! 保险库主密钥密封配置存储（加密保存于保险库 SQLite `sealed_configs` 表）。
//!
//! 与独立密封文件不同，`sealed_configs` 的密文在主密码轮换的**同一个 SQLite 事务**内完成重加密：
//! 任一步失败都会整事务回滚，不存在「密码已换但配置仍用旧密钥」的半成功状态。

use oxihelm_types::{OxiError, OxiResult};
use rusqlite::{params, Connection, OptionalExtension};
use zeroize::Zeroizing;

use crate::{decrypt_with_aad, encrypt_with_aad, MasterKey, VaultStore};

const SEALED_CONFIGS_DDL: &str = "CREATE TABLE IF NOT EXISTS sealed_configs (
    config_key TEXT PRIMARY KEY,
    nonce_b64 TEXT NOT NULL,
    ct_b64 TEXT NOT NULL,
    updated_at TEXT NOT NULL
)";

fn config_aad(config_key: &str) -> String {
    format!("oxihelm:sealed-config:v1:{config_key}")
}

fn ensure_table(conn: &Connection) -> OxiResult<()> {
    conn.execute_batch(SEALED_CONFIGS_DDL)
        .map_err(|e| OxiError::Storage(format!("初始化密封配置表失败: {e}")))
}

impl VaultStore {
    /// 使用保险库主密钥加密任意字节（AES-256-GCM + AAD），返回 `nonce_b64:ciphertext_b64`。
    /// 用于兼容读取旧版本独立密封文件。
    pub fn seal_config_bytes(&self, aad: &str, plaintext: &[u8]) -> OxiResult<String> {
        let key = self.require_master_key()?;
        let (nonce, ciphertext) = encrypt_with_aad(key, plaintext, aad.as_bytes())?;
        Ok(format!("{nonce}:{ciphertext}"))
    }

    /// 校验 AAD 并解密由 `seal_config_bytes` 生成的密封文本。
    pub fn open_config_bytes(&self, aad: &str, sealed: &str) -> OxiResult<Vec<u8>> {
        let key = self.require_master_key()?;
        let (nonce, ciphertext) = sealed
            .split_once(':')
            .ok_or_else(|| OxiError::Crypto("加密配置格式非法".into()))?;
        decrypt_with_aad(key, nonce, ciphertext, aad.as_bytes())
    }

    /// 将配置加密写入保险库 SQLite `sealed_configs` 表（随主密码轮换事务原子重加密）。
    pub fn put_sealed_config(&self, config_key: &str, plaintext: &[u8]) -> OxiResult<()> {
        let key = self.require_master_key()?;
        ensure_table(&self.conn)?;
        let aad = config_aad(config_key);
        let (nonce, ct) = encrypt_with_aad(key, plaintext, aad.as_bytes())?;
        self.conn
            .execute(
                "INSERT INTO sealed_configs (config_key, nonce_b64, ct_b64, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(config_key) DO UPDATE SET
                    nonce_b64 = excluded.nonce_b64,
                    ct_b64 = excluded.ct_b64,
                    updated_at = excluded.updated_at",
                params![config_key, nonce, ct, chrono::Utc::now().to_rfc3339()],
            )
            .map_err(|e| OxiError::Storage(format!("保存密封配置失败: {e}")))?;
        Ok(())
    }

    /// 读取并解密 `sealed_configs` 中指定 key 的配置（不存在返回 None；锁库返回 VaultLocked）。
    pub fn get_sealed_config(&self, config_key: &str) -> OxiResult<Option<Vec<u8>>> {
        let key = self.require_master_key()?;
        ensure_table(&self.conn)?;
        let row: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT nonce_b64, ct_b64 FROM sealed_configs WHERE config_key = ?1",
                params![config_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取密封配置失败: {e}")))?;
        match row {
            Some((nonce, ct)) => Ok(Some(decrypt_with_aad(
                key,
                &nonce,
                &ct,
                config_aad(config_key).as_bytes(),
            )?)),
            None => Ok(None),
        }
    }
}

/// 在主密码轮换事务提交前，计算 `sealed_configs` 全部记录的新密文（旧密钥解密 → 新密钥加密）。
pub(crate) fn prepare_reencrypt_sealed_configs(
    conn: &Connection,
    current_key: &MasterKey,
    new_key: &MasterKey,
) -> OxiResult<Vec<(String, String, String)>> {
    ensure_table(conn)?;
    let mut stmt = conn
        .prepare("SELECT config_key, nonce_b64, ct_b64 FROM sealed_configs")
        .map_err(|e| OxiError::Storage(format!("读取密封配置密文失败: {e}")))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| OxiError::Storage(format!("扫描密封配置密文失败: {e}")))?;
    let mut out = Vec::new();
    for item in rows {
        let (key, nonce, ct) =
            item.map_err(|e| OxiError::Storage(format!("解析密封配置密文失败: {e}")))?;
        let aad = config_aad(&key);
        let plain = Zeroizing::new(decrypt_with_aad(current_key, &nonce, &ct, aad.as_bytes())?);
        let (nn, nct) = encrypt_with_aad(new_key, &plain, aad.as_bytes())?;
        out.push((key, nn, nct));
    }
    Ok(out)
}

/// 在主密码轮换事务内写回 `sealed_configs` 的新密文。
pub(crate) fn apply_reencrypt_sealed_configs(
    tx: &rusqlite::Transaction<'_>,
    re: Vec<(String, String, String)>,
) -> OxiResult<()> {
    for (key, nn, nct) in re {
        tx.execute(
            "UPDATE sealed_configs SET nonce_b64 = ?1, ct_b64 = ?2 WHERE config_key = ?3",
            params![nn, nct, key],
        )
        .map_err(|e| OxiError::Storage(format!("更新密封配置密文失败: {e}")))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("oxihelm_sealed_cfg_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rotation_reencrypts_sealed_configs_in_same_transaction_and_rolls_back_on_error() {
        let dir = temp_dir("rotate");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("OldPass#1").unwrap();
        vault
            .put_sealed_config("db_backup_jobs", br#"{"jobs":["keep-me"]}"#)
            .unwrap();
        assert_eq!(
            vault.get_sealed_config("db_backup_jobs").unwrap(),
            Some(br#"{"jobs":["keep-me"]}"#.to_vec())
        );
        // 数据库中不出现明文
        drop(vault);
        let db_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        assert!(!db_bytes.windows(9).any(|w| w == b"keep-me\""));

        let mut vault = VaultStore::open(&dir).unwrap();
        vault.unlock("OldPass#1").unwrap();
        // 注入一条损坏密文记录，使轮换时“重加密配置”步骤失败
        vault
            .conn
            .execute(
                "INSERT INTO sealed_configs (config_key, nonce_b64, ct_b64, updated_at)
                 VALUES ('corrupted', 'not-a-nonce', 'not-a-ciphertext', 'now')",
                [],
            )
            .unwrap();
        let failed = vault.change_master_password("OldPass#1", "NewPass#2");
        assert!(failed.is_err(), "损坏配置必须使整个轮换事务失败回滚");
        // 回滚后旧主密钥仍有效、配置仍可解密、新密码未生效
        assert_eq!(
            vault.get_sealed_config("db_backup_jobs").unwrap(),
            Some(br#"{"jobs":["keep-me"]}"#.to_vec())
        );
        vault.lock().unwrap();
        assert!(vault.unlock("NewPass#2").is_err());
        vault.unlock("OldPass#1").unwrap();

        // 清理损坏记录后轮换成功，配置随事务一并重加密且新密码可正常解密
        vault
            .conn
            .execute(
                "DELETE FROM sealed_configs WHERE config_key = 'corrupted'",
                [],
            )
            .unwrap();
        vault
            .change_master_password("OldPass#1", "NewPass#2")
            .unwrap();
        assert_eq!(
            vault.get_sealed_config("db_backup_jobs").unwrap(),
            Some(br#"{"jobs":["keep-me"]}"#.to_vec())
        );
        vault.lock().unwrap();
        assert!(vault.unlock("OldPass#1").is_err());
        vault.unlock("NewPass#2").unwrap();
        assert_eq!(
            vault.get_sealed_config("db_backup_jobs").unwrap(),
            Some(br#"{"jobs":["keep-me"]}"#.to_vec())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
