//! 保险库主密钥密封本地配置数据（AES-256-GCM + AAD），供核心模块加密落盘非凭证配置（如备份任务清单）。

use oxihelm_types::{OxiError, OxiResult};

use crate::{decrypt_with_aad, encrypt_with_aad, VaultStore};

impl VaultStore {
    /// 使用保险库主密钥加密任意本地配置字节（AES-256-GCM + AAD），返回 `nonce_b64:ciphertext_b64`。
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
            .ok_or_else(|| OxiError::Crypto("加密配置格式非法".to_string()))?;
        decrypt_with_aad(key, nonce, ciphertext, aad.as_bytes())
    }
}
