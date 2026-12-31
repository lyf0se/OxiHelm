//! OxiHelm 本地零知识加密保险库。
//!
//! 安全模型：
//! 1. 用户设置主密码后，生成 16 字节高熵随机盐，使用 Argon2id 派生 256-bit 主密钥。
//! 2. 所有敏感凭证（数据库密码、SSH 私钥、API Token）均采用 AES-256-GCM 独立 96-bit 随机 Nonce 加密，
//!    并绑定资源 ID 作为 AAD（附加认证数据），防止密文被跨记录移植或篡改。
//! 3. 内存中的主密钥使用 `zeroize` 包装，在锁定或销毁时自动清零。

use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::{DateTime, Utc};
use oxihelm_types::{
    AiConfigView, AiProviderKind, AuditLogEntry, ConnectionKind, ConnectionSummary, DbSslMode,
    EnvironmentTag, HttpHeader, OxiError, OxiResult, RiskLevel, SaveAiConfigInput,
    SaveConnectionInput, SaveHttpRequestInput, SaveTotpInput, SavedHttpRequest, TotpAccountView,
    TotpAlgorithm, VaultExportResult, VaultImportMode, VaultImportResult, VaultStatus,
};
use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;
use zeroize::{Zeroize, ZeroizeOnDrop};

mod config_seal;
mod tls_key;
/// 保险库主密码校验魔术字（经主密钥加密后存入元数据表，不存密码原文）。
const VAULT_VERIFIER_MAGIC: &[u8] = b"OXIHELM_VAULT_VERIFIER_V1";
const VERIFIER_AAD: &[u8] = b"oxihelm:vault:verifier:v1";
/// E2EE 加密备份文件格式标识、版本与 AAD。
const VAULT_BACKUP_FORMAT: &str = "oxihelm-vault-backup";
const VAULT_BACKUP_VERSION: u32 = 1;
const VAULT_BACKUP_AAD: &[u8] = b"oxihelm:vault:backup:v1";
const BACKUP_KDF_MEMORY_KIB: u32 = 32 * 1024;
const BACKUP_KDF_ITERATIONS: u32 = 2;
const BACKUP_KDF_PARALLELISM: u32 = 1;
/// 内存中受保护的 256-bit 主密钥，释放时自动擦除内存。
#[derive(Zeroize, ZeroizeOnDrop)]
struct MasterKey([u8; 32]);
type UpdateConnectionRow = (String, Option<String>, Option<String>, Option<String>);
/// 本地加密配置与凭证保险库。
pub struct VaultStore {
    data_dir: PathBuf,
    conn: Connection,
    master_key: Option<MasterKey>,
}

impl VaultStore {
    /// 打开或创建位于 `data_dir` 下的本地 SQLite 保险库文件。
    pub fn open(data_dir: impl AsRef<Path>) -> OxiResult<Self> {
        let dir = data_dir.as_ref().to_path_buf();
        std::fs::create_dir_all(&dir)
            .map_err(|e| OxiError::Storage(format!("无法创建数据目录 {}: {e}", dir.display())))?;

        let db_path = dir.join("oxihelm_vault.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| OxiError::Storage(format!("打开保险库数据库失败: {e}")))?;

        // 开启 WAL 日志与外键约束，提高并发读取与写入安全性
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS vault_meta (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                salt_b64 TEXT NOT NULL,
                verifier_nonce_b64 TEXT NOT NULL,
                verifier_ct_b64 TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS connections (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                env TEXT NOT NULL,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                username TEXT,
                database_name TEXT,
                color TEXT,
                notes TEXT,
                ssh_tunnel_connection_id TEXT,
                ssl_mode TEXT,
                read_only INTEGER NOT NULL DEFAULT 0,
                ssl_ca_pem TEXT,
                ssl_cert_pem TEXT,
                ssl_key_pem TEXT,
                secret_nonce_b64 TEXT,
                secret_ct_b64 TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS http_requests (
                id TEXT PRIMARY KEY,
                folder TEXT NOT NULL,
                name TEXT NOT NULL,
                method TEXT NOT NULL,
                url TEXT NOT NULL,
                payload_nonce_b64 TEXT NOT NULL,
                payload_ct_b64 TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ai_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                provider TEXT NOT NULL,
                base_url TEXT NOT NULL,
                model TEXT NOT NULL,
                temperature REAL NOT NULL,
                key_nonce_b64 TEXT,
                key_ct_b64 TEXT,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS totp_entries (
                id TEXT PRIMARY KEY,
                issuer TEXT NOT NULL,
                account TEXT NOT NULL,
                algorithm TEXT NOT NULL,
                digits INTEGER NOT NULL,
                period INTEGER NOT NULL,
                secret_nonce_b64 TEXT NOT NULL,
                secret_ct_b64 TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                domain TEXT NOT NULL,
                target TEXT NOT NULL,
                risk_level TEXT NOT NULL,
                command_preview TEXT NOT NULL,
                allowed INTEGER NOT NULL,
                message TEXT NOT NULL
            );
            ",
        )
        .map_err(|e| OxiError::Storage(format!("初始化保险库表结构失败: {e}")))?;

        // 增量列迁移：兼容旧版本地保险库，自动补齐 SSH 跳板机与 SSL 模式列
        let existing_cols: Vec<String> = {
            let mut pragma = conn
                .prepare("PRAGMA table_info(connections)")
                .map_err(|e| OxiError::Storage(format!("读取 connections 表结构失败: {e}")))?;
            let mapped = pragma
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| OxiError::Storage(format!("解析 connections 列信息失败: {e}")))?;
            mapped.filter_map(Result::ok).collect()
        };
        if !existing_cols
            .iter()
            .any(|c| c == "ssh_tunnel_connection_id")
        {
            conn.execute(
                "ALTER TABLE connections ADD COLUMN ssh_tunnel_connection_id TEXT",
                [],
            )
            .map_err(|e| OxiError::Storage(format!("迁移 ssh_tunnel_connection_id 列失败: {e}")))?;
        }
        if !existing_cols.iter().any(|c| c == "ssl_mode") {
            conn.execute("ALTER TABLE connections ADD COLUMN ssl_mode TEXT", [])
                .map_err(|e| OxiError::Storage(format!("迁移 ssl_mode 列失败: {e}")))?;
        }
        // P0 连接安全增强：只读开关与自定义 SSL PEM 列，兼容既有的加密保险库文件
        for (col, ddl) in [
            (
                "read_only",
                "ALTER TABLE connections ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "ssl_ca_pem",
                "ALTER TABLE connections ADD COLUMN ssl_ca_pem TEXT",
            ),
            (
                "ssl_cert_pem",
                "ALTER TABLE connections ADD COLUMN ssl_cert_pem TEXT",
            ),
            (
                "ssl_key_pem",
                "ALTER TABLE connections ADD COLUMN ssl_key_pem TEXT",
            ),
        ] {
            if !existing_cols.iter().any(|c| c == col) {
                conn.execute(ddl, [])
                    .map_err(|e| OxiError::Storage(format!("迁移 {col} 列失败: {e}")))?;
            }
        }

        Ok(Self {
            data_dir: dir,
            conn,
            master_key: None,
        })
    }
    /// 返回当前保险库运行状态（不含任何密钥材料）。
    pub fn status(&self) -> OxiResult<VaultStatus> {
        let initialized = self.is_initialized()?;
        let connection_count = self
            .conn
            .query_row("SELECT COUNT(*) FROM connections", [], |row| {
                row.get::<_, i64>(0)
            })
            .map_err(|e| OxiError::Storage(format!("统计连接数失败: {e}")))?
            .max(0) as usize;

        Ok(VaultStatus {
            initialized,
            unlocked: self.master_key.is_some(),
            data_dir: self.data_dir.display().to_string(),
            connection_count,
        })
    }
    /// 检查是否已初始化主密码。
    pub fn is_initialized(&self) -> OxiResult<bool> {
        let exists: Option<i64> = self
            .conn
            .query_row("SELECT id FROM vault_meta WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|e| OxiError::Storage(format!("查询保险库元数据失败: {e}")))?;
        Ok(exists.is_some())
    }
    /// 首次初始化主密码，并立即进入已解锁状态。
    pub fn initialize(&mut self, master_password: &str) -> OxiResult<VaultStatus> {
        if master_password.chars().count() < 6 {
            return Err(OxiError::Validation("主密码长度不能少于 6 位".to_string()));
        }
        if self.is_initialized()? {
            return Err(OxiError::Validation(
                "保险库已初始化，请使用解锁功能".to_string(),
            ));
        }

        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);

        let key = derive_master_key(master_password, &salt)?;
        let (nonce_b64, ct_b64) = encrypt_with_aad(&key, VAULT_VERIFIER_MAGIC, VERIFIER_AAD)?;

        let now = Utc::now().to_rfc3339();
        self.conn
            .execute(
                "INSERT INTO vault_meta (id, salt_b64, verifier_nonce_b64, verifier_ct_b64, created_at)
                 VALUES (1, ?1, ?2, ?3, ?4)",
                params![B64.encode(salt), nonce_b64, ct_b64, now],
            )
            .map_err(|e| OxiError::Storage(format!("写入保险库元数据失败: {e}")))?;

        self.master_key = Some(key);
        self.status()
    }
    /// 使用主密码解锁保险库。
    pub fn unlock(&mut self, master_password: &str) -> OxiResult<VaultStatus> {
        let meta: Option<(String, String, String)> = self
            .conn
            .query_row(
                "SELECT salt_b64, verifier_nonce_b64, verifier_ct_b64 FROM vault_meta WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取保险库元数据失败: {e}")))?;

        let Some((salt_b64, nonce_b64, ct_b64)) = meta else {
            return Err(OxiError::VaultNotInitialized);
        };

        let salt = B64
            .decode(salt_b64)
            .map_err(|e| OxiError::Crypto(format!("盐值解码失败: {e}")))?;
        let key = derive_master_key(master_password, &salt)?;

        let plain = decrypt_with_aad(&key, &nonce_b64, &ct_b64, VERIFIER_AAD)
            .map_err(|_| OxiError::InvalidMasterPassword)?;
        if plain.as_slice() != VAULT_VERIFIER_MAGIC {
            return Err(OxiError::InvalidMasterPassword);
        }

        // 先完成历史明文私钥迁移再写入内存主密钥：迁移失败时解锁整体失败且保持锁定态
        tls_key::migrate_legacy_tls_keys(&self.conn, &key)?;
        self.master_key = Some(key);
        self.status()
    }
    /// 锁定保险库：立即丢弃并擦除内存中的主密钥。
    pub fn lock(&mut self) -> OxiResult<VaultStatus> {
        self.master_key = None;
        self.status()
    }
    /// 列出所有连接摘要（不返回任何明文敏感凭证）。
    pub fn list_connections(&self) -> OxiResult<Vec<ConnectionSummary>> {
        self.ensure_unlocked()?;

        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, name, kind, env, host, port, username, database_name, color, notes,
                        ssh_tunnel_connection_id, ssl_mode, read_only, ssl_ca_pem, ssl_cert_pem,
                        ssl_key_pem, secret_ct_b64, created_at, updated_at
                 FROM connections
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| OxiError::Storage(format!("准备连接查询失败: {e}")))?;

        let rows = stmt
            .query_map([], |row| {
                let kind_str: String = row.get(2)?;
                let env_str: String = row.get(3)?;
                let ssh_tunnel_connection_id: Option<String> = row.get(10)?;
                let ssl_mode_str: Option<String> = row.get(11)?;
                let read_only = row.get::<_, i64>(12)? != 0;
                let ssl_ca_pem: Option<String> = row.get(13)?;
                let ssl_cert_pem: Option<String> = row.get(14)?;
                // 连接列表绝不返回 mTLS 私钥（即使库内为密文也不解密）
                let _stored_ssl_key: Option<String> = row.get(15)?;
                let secret_ct: Option<String> = row.get(16)?;
                let created_str: String = row.get(17)?;
                let updated_str: String = row.get(18)?;

                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    kind_str,
                    env_str,
                    row.get::<_, String>(4)?,
                    row.get::<_, u16>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    ssh_tunnel_connection_id,
                    ssl_mode_str,
                    read_only,
                    ssl_ca_pem,
                    ssl_cert_pem,
                    _stored_ssl_key,
                    secret_ct.is_some(),
                    created_str,
                    updated_str,
                ))
            })
            .map_err(|e| OxiError::Storage(format!("查询连接列表失败: {e}")))?;

        let mut list = Vec::new();
        for item in rows {
            let (
                id,
                name,
                kind_str,
                env_str,
                host,
                port,
                username,
                database,
                color,
                notes,
                ssh_tunnel_connection_id,
                ssl_mode_str,
                read_only,
                ssl_ca_pem,
                ssl_cert_pem,
                _stored_ssl_key,
                has_secret,
                created_str,
                updated_str,
            ) = item.map_err(|e| OxiError::Storage(format!("解析连接记录失败: {e}")))?;

            let kind: ConnectionKind = serde_json::from_str(&format!("\"{kind_str}\""))
                .map_err(|e| OxiError::Storage(format!("未知连接类型 {kind_str}: {e}")))?;
            let env: EnvironmentTag = serde_json::from_str(&format!("\"{env_str}\""))
                .map_err(|e| OxiError::Storage(format!("未知环境标签 {env_str}: {e}")))?;
            let ssl_mode = parse_opt_ssl_mode(ssl_mode_str.as_deref());
            let created_at = DateTime::parse_from_rfc3339(&created_str)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());
            let updated_at = DateTime::parse_from_rfc3339(&updated_str)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());

            list.push(ConnectionSummary {
                id,
                name,
                kind,
                env,
                host,
                port,
                username,
                database,
                color,
                notes,
                ssh_tunnel_connection_id: ssh_tunnel_connection_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                ssl_mode,
                read_only,
                ssl_ca_pem,
                ssl_cert_pem,
                ssl_key_pem: None,
                has_secret,
                created_at,
                updated_at,
            });
        }

        Ok(list)
    }
    /// 按 ID 读取单条连接摘要（不解密敏感凭证，供风控守卫快速判定只读开关）。
    pub fn get_connection_summary(&self, connection_id: &str) -> OxiResult<ConnectionSummary> {
        self.list_connections()?
            .into_iter()
            .find(|c| c.id == connection_id)
            .ok_or_else(|| OxiError::NotFound(format!("连接 {connection_id}")))
    }
    /// 新建或更新一条连接配置；敏感凭证经 AES-256-GCM 加密后持久化。
    pub fn save_connection(&self, input: SaveConnectionInput) -> OxiResult<ConnectionSummary> {
        let key = self.require_master_key()?;

        let trimmed_name = input.name.trim();
        let trimmed_host = input.host.trim();
        if trimmed_name.is_empty() {
            return Err(OxiError::Validation("连接名称不能为空".to_string()));
        }
        if trimmed_host.is_empty() {
            return Err(OxiError::Validation("主机地址或路径不能为空".to_string()));
        }

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let kind_str = enum_to_snake(&input.kind)?;
        let env_str = enum_to_snake(&input.env)?;
        let ssh_tunnel_connection_id = input
            .ssh_tunnel_connection_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let ssl_mode_str = match input.ssl_mode {
            Some(ref m) => Some(enum_to_snake(m)?),
            None => None,
        };
        let read_only_int = i64::from(input.read_only);
        let ssl_ca_pem = normalize_optional_pem(input.ssl_ca_pem.as_deref());
        let ssl_cert_pem = normalize_optional_pem(input.ssl_cert_pem.as_deref());

        if let Some(existing_id) = input.id.filter(|s| !s.trim().is_empty()) {
            // 读取旧记录以保留创建时间和未修改的密文
            let existing: Option<UpdateConnectionRow> = self
                .conn
                .query_row(
                    "SELECT created_at, secret_nonce_b64, secret_ct_b64, ssl_key_pem FROM connections WHERE id = ?1",
                    params![existing_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()
                .map_err(|e| OxiError::Storage(format!("查询待更新连接失败: {e}")))?;

            let Some((created_str, old_nonce, old_ct, old_ssl_key)) = existing else {
                return Err(OxiError::NotFound(format!("连接 {existing_id}")));
            };
            let ssl_key_pem = tls_key::encrypt_ssl_key_for_save(
                key,
                &existing_id,
                input.ssl_key_pem.as_deref(),
                old_ssl_key.as_deref(),
            )?;

            let (secret_nonce, secret_ct) = match input.secret_payload {
                Some(ref raw) if !raw.is_empty() => {
                    let aad = connection_aad(&existing_id);
                    let (n, c) = encrypt_with_aad(key, raw.as_bytes(), aad.as_bytes())?;
                    (Some(n), Some(c))
                }
                _ => (old_nonce, old_ct),
            };

            self.conn
                .execute(
                    "UPDATE connections
                     SET name = ?1, kind = ?2, env = ?3, host = ?4, port = ?5,
                         username = ?6, database_name = ?7, color = ?8, notes = ?9,
                         ssh_tunnel_connection_id = ?10, ssl_mode = ?11,
                         read_only = ?12, ssl_ca_pem = ?13, ssl_cert_pem = ?14,
                         ssl_key_pem = ?15,
                         secret_nonce_b64 = ?16, secret_ct_b64 = ?17, updated_at = ?18
                     WHERE id = ?19",
                    params![
                        trimmed_name,
                        kind_str,
                        env_str,
                        trimmed_host,
                        input.port,
                        input.username,
                        input.database,
                        input.color,
                        input.notes,
                        ssh_tunnel_connection_id,
                        ssl_mode_str,
                        read_only_int,
                        ssl_ca_pem,
                        ssl_cert_pem,
                        ssl_key_pem,
                        secret_nonce,
                        secret_ct,
                        now_str,
                        existing_id
                    ],
                )
                .map_err(|e| OxiError::Storage(format!("更新连接配置失败: {e}")))?;

            let created_at = DateTime::parse_from_rfc3339(&created_str)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or(now);

            Ok(ConnectionSummary {
                id: existing_id,
                name: trimmed_name.to_string(),
                kind: input.kind,
                env: input.env,
                host: trimmed_host.to_string(),
                port: input.port,
                username: input.username,
                database: input.database,
                color: input.color,
                notes: input.notes,
                ssh_tunnel_connection_id,
                ssl_mode: input.ssl_mode,
                read_only: input.read_only,
                ssl_ca_pem: ssl_ca_pem.clone(),
                ssl_cert_pem: ssl_cert_pem.clone(),
                ssl_key_pem: None,
                has_secret: secret_ct.is_some(),
                created_at,
                updated_at: now,
            })
        } else {
            let new_id = Uuid::new_v4().to_string();
            let ssl_key_pem = tls_key::encrypt_ssl_key_for_save(
                key,
                &new_id,
                input.ssl_key_pem.as_deref(),
                None,
            )?;
            let (secret_nonce, secret_ct) = match input.secret_payload {
                Some(ref raw) if !raw.is_empty() => {
                    let aad = connection_aad(&new_id);
                    let (n, c) = encrypt_with_aad(key, raw.as_bytes(), aad.as_bytes())?;
                    (Some(n), Some(c))
                }
                _ => (None, None),
            };

            self.conn
                .execute(
                    "INSERT INTO connections (
                        id, name, kind, env, host, port, username, database_name,
                        color, notes, ssh_tunnel_connection_id, ssl_mode,
                        read_only, ssl_ca_pem, ssl_cert_pem, ssl_key_pem,
                        secret_nonce_b64, secret_ct_b64, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                              ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
                    params![
                        new_id,
                        trimmed_name,
                        kind_str,
                        env_str,
                        trimmed_host,
                        input.port,
                        input.username,
                        input.database,
                        input.color,
                        input.notes,
                        ssh_tunnel_connection_id,
                        ssl_mode_str,
                        read_only_int,
                        ssl_ca_pem,
                        ssl_cert_pem,
                        ssl_key_pem,
                        secret_nonce,
                        secret_ct,
                        now_str,
                        now_str
                    ],
                )
                .map_err(|e| OxiError::Storage(format!("保存连接配置失败: {e}")))?;

            Ok(ConnectionSummary {
                id: new_id,
                name: trimmed_name.to_string(),
                kind: input.kind,
                env: input.env,
                host: trimmed_host.to_string(),
                port: input.port,
                username: input.username,
                database: input.database,
                color: input.color,
                notes: input.notes,
                ssh_tunnel_connection_id,
                ssl_mode: input.ssl_mode,
                read_only: input.read_only,
                ssl_ca_pem,
                ssl_cert_pem,
                ssl_key_pem: None,
                has_secret: secret_ct.is_some(),
                created_at: now,
                updated_at: now,
            })
        }
    }
    /// 读取并解密指定连接的敏感凭证（仅供内部驱动建连使用，切勿直接暴露到前端日志）。
    pub fn read_connection_secret(&self, connection_id: &str) -> OxiResult<Option<String>> {
        let key = self.require_master_key()?;

        let row: Option<(Option<String>, Option<String>)> = self
            .conn
            .query_row(
                "SELECT secret_nonce_b64, secret_ct_b64 FROM connections WHERE id = ?1",
                params![connection_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("查询连接凭证失败: {e}")))?;

        let Some((nonce_opt, ct_opt)) = row else {
            return Err(OxiError::NotFound(format!("连接 {connection_id}")));
        };

        match (nonce_opt, ct_opt) {
            (Some(nonce_b64), Some(ct_b64)) => {
                let aad = connection_aad(connection_id);
                let bytes = decrypt_with_aad(key, &nonce_b64, &ct_b64, aad.as_bytes())?;
                let secret = String::from_utf8(bytes)
                    .map_err(|e| OxiError::Crypto(format!("解密内容非合法 UTF-8: {e}")))?;
                Ok(Some(secret))
            }
            _ => Ok(None),
        }
    }
    /// 读取指定连接的公开摘要与已解密敏感凭证（仅供内核驱动建连使用，严禁直接返回前端）。
    pub fn get_connection_with_secret(
        &self,
        connection_id: &str,
    ) -> OxiResult<(ConnectionSummary, Option<String>)> {
        let key = self.require_master_key()?;

        let row: Option<RawConnectionRow> = self
            .conn
            .query_row(
                "SELECT id, name, kind, env, host, port, username, database_name, color, notes,
                        ssh_tunnel_connection_id, ssl_mode, read_only, ssl_ca_pem, ssl_cert_pem,
                        ssl_key_pem, secret_nonce_b64, secret_ct_b64, created_at, updated_at
                 FROM connections
                 WHERE id = ?1",
                params![connection_id],
                |row| {
                    Ok(RawConnectionRow {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        kind_str: row.get(2)?,
                        env_str: row.get(3)?,
                        host: row.get(4)?,
                        port: row.get(5)?,
                        username: row.get(6)?,
                        database: row.get(7)?,
                        color: row.get(8)?,
                        notes: row.get(9)?,
                        ssh_tunnel_connection_id: row.get(10)?,
                        ssl_mode_str: row.get(11)?,
                        read_only: row.get::<_, i64>(12)? != 0,
                        ssl_ca_pem: row.get(13)?,
                        ssl_cert_pem: row.get(14)?,
                        ssl_key_pem: row.get(15)?,
                        nonce_opt: row.get(16)?,
                        ct_opt: row.get(17)?,
                        created_str: row.get(18)?,
                        updated_str: row.get(19)?,
                    })
                },
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("查询连接详情失败: {e}")))?;

        let Some(RawConnectionRow {
            id,
            name,
            kind_str,
            env_str,
            host,
            port,
            username,
            database,
            color,
            notes,
            ssh_tunnel_connection_id,
            ssl_mode_str,
            read_only,
            ssl_ca_pem,
            ssl_cert_pem,
            ssl_key_pem,
            nonce_opt,
            ct_opt,
            created_str,
            updated_str,
        }) = row
        else {
            return Err(OxiError::NotFound(format!("连接 {connection_id}")));
        };

        let kind: ConnectionKind = serde_json::from_str(&format!("\"{kind_str}\""))
            .map_err(|e| OxiError::Storage(format!("未知连接类型 {kind_str}: {e}")))?;
        let env: EnvironmentTag = serde_json::from_str(&format!("\"{env_str}\""))
            .map_err(|e| OxiError::Storage(format!("未知环境标签 {env_str}: {e}")))?;
        let ssl_mode = parse_opt_ssl_mode(ssl_mode_str.as_deref());
        let created_at = DateTime::parse_from_rfc3339(&created_str)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let updated_at = DateTime::parse_from_rfc3339(&updated_str)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());

        let has_secret = ct_opt.is_some();
        let ssl_key_pem = tls_key::decrypt_stored_ssl_key(key, &id, ssl_key_pem.as_deref())?;
        let secret = match (nonce_opt, ct_opt) {
            (Some(nonce_b64), Some(ct_b64)) => {
                let aad = connection_aad(&id);
                let bytes = decrypt_with_aad(key, &nonce_b64, &ct_b64, aad.as_bytes())?;
                let text = String::from_utf8(bytes)
                    .map_err(|e| OxiError::Crypto(format!("解密内容非合法 UTF-8: {e}")))?;
                Some(text)
            }
            _ => None,
        };

        let summary = ConnectionSummary {
            id,
            name,
            kind,
            env,
            host,
            port,
            username,
            database,
            color,
            notes,
            ssh_tunnel_connection_id: ssh_tunnel_connection_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            ssl_mode,
            read_only,
            ssl_ca_pem,
            ssl_cert_pem,
            ssl_key_pem,
            has_secret,
            created_at,
            updated_at,
        };
        Ok((summary, secret))
    }
    /// 列出所有已保存且已解密的 HTTP API 请求（敏感请求头与请求体存储在密文中）。
    pub fn list_http_requests(&self) -> OxiResult<Vec<SavedHttpRequest>> {
        let key = self.require_master_key()?;

        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, folder, name, method, url, payload_nonce_b64, payload_ct_b64, updated_at
                 FROM http_requests
                 ORDER BY folder ASC, updated_at DESC",
            )
            .map_err(|e| OxiError::Storage(format!("准备 HTTP 请求集合查询失败: {e}")))?;

        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(|e| OxiError::Storage(format!("查询 HTTP 请求集合失败: {e}")))?;

        let mut list = Vec::new();
        for item in rows {
            let (id, folder, name, method, url, nonce_b64, ct_b64, updated_str) =
                item.map_err(|e| OxiError::Storage(format!("解析 HTTP 请求记录失败: {e}")))?;
            let aad = http_req_aad(&id);
            let bytes = decrypt_with_aad(key, &nonce_b64, &ct_b64, aad.as_bytes())?;
            let payload: HttpRequestSecretPayload = serde_json::from_slice(&bytes)
                .map_err(|e| OxiError::Crypto(format!("反序列化加密请求体失败: {e}")))?;
            let updated_at = DateTime::parse_from_rfc3339(&updated_str)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());

            list.push(SavedHttpRequest {
                id,
                folder,
                name,
                method,
                url,
                headers: payload.headers,
                body: payload.body,
                updated_at,
            });
        }
        Ok(list)
    }
    /// 新建或更新一条 HTTP API 请求（请求头与请求体经 AES-256-GCM 加密落盘）。
    pub fn save_http_request(&self, input: SaveHttpRequestInput) -> OxiResult<SavedHttpRequest> {
        let key = self.require_master_key()?;

        let trimmed_name = input.name.trim();
        let trimmed_url = input.url.trim();
        if trimmed_name.is_empty() {
            return Err(OxiError::Validation("请求名称不能为空".to_string()));
        }
        if trimmed_url.is_empty() {
            return Err(OxiError::Validation("请求 URL 不能为空".to_string()));
        }
        let folder = if input.folder.trim().is_empty() {
            "默认集合".to_string()
        } else {
            input.folder.trim().to_string()
        };
        let method = input.method.trim().to_uppercase();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let payload = HttpRequestSecretPayload {
            headers: input.headers.clone(),
            body: input.body.clone(),
        };
        let payload_bytes = serde_json::to_vec(&payload)
            .map_err(|e| OxiError::Crypto(format!("序列化请求敏感载荷失败: {e}")))?;
        let aad = http_req_aad(&id);
        let (nonce_b64, ct_b64) = encrypt_with_aad(key, &payload_bytes, aad.as_bytes())?;
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        self.conn
            .execute(
                "INSERT INTO http_requests (id, folder, name, method, url, payload_nonce_b64, payload_ct_b64, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                     folder = excluded.folder,
                     name = excluded.name,
                     method = excluded.method,
                     url = excluded.url,
                     payload_nonce_b64 = excluded.payload_nonce_b64,
                     payload_ct_b64 = excluded.payload_ct_b64,
                     updated_at = excluded.updated_at",
                params![id, folder, trimmed_name, method, trimmed_url, nonce_b64, ct_b64, now_str],
            )
            .map_err(|e| OxiError::Storage(format!("保存 HTTP 请求失败: {e}")))?;

        Ok(SavedHttpRequest {
            id,
            folder,
            name: trimmed_name.to_string(),
            method,
            url: trimmed_url.to_string(),
            headers: input.headers,
            body: input.body,
            updated_at: now,
        })
    }
    /// 删除指定已保存的 HTTP API 请求。
    pub fn delete_http_request(&self, id: &str) -> OxiResult<()> {
        self.ensure_unlocked()?;
        let affected = self
            .conn
            .execute("DELETE FROM http_requests WHERE id = ?1", params![id])
            .map_err(|e| OxiError::Storage(format!("删除 HTTP 请求失败: {e}")))?;
        if affected == 0 {
            return Err(OxiError::NotFound(format!("HTTP 请求 {id}")));
        }
        Ok(())
    }
    /// 删除指定连接及其加密凭证。
    pub fn delete_connection(&self, connection_id: &str) -> OxiResult<()> {
        self.ensure_unlocked()?;
        let affected = self
            .conn
            .execute(
                "DELETE FROM connections WHERE id = ?1",
                params![connection_id],
            )
            .map_err(|e| OxiError::Storage(format!("删除连接失败: {e}")))?;
        if affected == 0 {
            return Err(OxiError::NotFound(format!("连接 {connection_id}")));
        }
        Ok(())
    }
    /// 读取 BYOK AI 服务商配置脱敏视图（未配置时返回 DeepSeek 默认模板，绝不返回明文 Key）。
    pub fn get_ai_config_view(&self) -> OxiResult<AiConfigView> {
        let (view, _) = self.get_ai_config_with_secret()?;
        Ok(view)
    }
    /// 读取 BYOK AI 服务商配置及解密后的 API Key（仅供内核调用大模型使用）。
    pub fn get_ai_config_with_secret(&self) -> OxiResult<(AiConfigView, Option<String>)> {
        let key = self.require_master_key()?;
        let row: Option<RawAiSettingsRow> = self
            .conn
            .query_row(
                "SELECT provider, base_url, model, temperature, key_nonce_b64, key_ct_b64
                 FROM ai_settings WHERE id = 1",
                [],
                |r| {
                    Ok(RawAiSettingsRow {
                        provider_str: r.get(0)?,
                        base_url: r.get(1)?,
                        model: r.get(2)?,
                        temp: r.get(3)?,
                        nonce_opt: r.get(4)?,
                        ct_opt: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取 AI 配置失败: {e}")))?;

        let Some(RawAiSettingsRow {
            provider_str,
            base_url,
            model,
            temp,
            nonce_opt,
            ct_opt,
        }) = row
        else {
            return Ok((
                AiConfigView {
                    provider: AiProviderKind::Deepseek,
                    base_url: "https://api.deepseek.com/v1".to_string(),
                    model: "deepseek-chat".to_string(),
                    temperature: 0.2,
                    has_api_key: false,
                    api_key_masked: None,
                },
                None,
            ));
        };

        let provider: AiProviderKind =
            serde_json::from_str(&format!("\"{provider_str}\"")).unwrap_or(AiProviderKind::Custom);
        let api_key = match (nonce_opt, ct_opt) {
            (Some(n), Some(c)) => {
                let bytes = decrypt_with_aad(key, &n, &c, AI_SETTINGS_AAD)?;
                let text = String::from_utf8(bytes)
                    .map_err(|e| OxiError::Crypto(format!("AI API Key 解码失败: {e}")))?;
                if text.is_empty() {
                    None
                } else {
                    Some(text)
                }
            }
            _ => None,
        };
        let masked = api_key.as_deref().map(mask_api_key);
        Ok((
            AiConfigView {
                provider,
                base_url,
                model,
                temperature: temp as f32,
                has_api_key: api_key.is_some(),
                api_key_masked: masked,
            },
            api_key,
        ))
    }
    /// 保存 BYOK AI 服务商配置；API Key 使用 AES-256-GCM 加密持久化。
    pub fn save_ai_config(&self, input: SaveAiConfigInput) -> OxiResult<AiConfigView> {
        let key = self.require_master_key()?;
        let base_url = input.base_url.trim().trim_end_matches('/').to_string();
        let model = input.model.trim().to_string();
        if base_url.is_empty() {
            return Err(OxiError::Validation(
                "AI 服务 Base URL 不能为空".to_string(),
            ));
        }
        if model.is_empty() {
            return Err(OxiError::Validation("AI 模型名称不能为空".to_string()));
        }
        let temp = input.temperature.clamp(0.0, 2.0);
        let provider_str = enum_to_snake(&input.provider)?;

        let old_key_pair: Option<(Option<String>, Option<String>)> = self
            .conn
            .query_row(
                "SELECT key_nonce_b64, key_ct_b64 FROM ai_settings WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取已有 AI 密钥失败: {e}")))?;

        let (nonce_opt, ct_opt) = match input.api_key {
            Some(ref raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    // 显式传空串且为 Ollama 时允许清空密钥；否则保留原有密文避免误覆盖
                    if matches!(input.provider, AiProviderKind::Ollama) {
                        (None, None)
                    } else {
                        old_key_pair.unwrap_or((None, None))
                    }
                } else {
                    let (n, c) = encrypt_with_aad(key, trimmed.as_bytes(), AI_SETTINGS_AAD)?;
                    (Some(n), Some(c))
                }
            }
            None => old_key_pair.unwrap_or((None, None)),
        };

        let now_str = Utc::now().to_rfc3339();
        self.conn
            .execute(
                "INSERT INTO ai_settings (id, provider, base_url, model, temperature, key_nonce_b64, key_ct_b64, updated_at)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                     provider = excluded.provider,
                     base_url = excluded.base_url,
                     model = excluded.model,
                     temperature = excluded.temperature,
                     key_nonce_b64 = excluded.key_nonce_b64,
                     key_ct_b64 = excluded.key_ct_b64,
                     updated_at = excluded.updated_at",
                params![provider_str, base_url, model, temp as f64, nonce_opt, ct_opt, now_str],
            )
            .map_err(|e| OxiError::Storage(format!("保存 AI 配置失败: {e}")))?;

        self.get_ai_config_view()
    }

    // -----------------------------------------------------------------------
    // 2FA TOTP 账号与密钥零知识加密存储（Phase 2.1）
    // -----------------------------------------------------------------------
    /// 列出已保存的 2FA 账号脱敏视图（不包含密钥明文）。
    pub fn list_totp_entries(&self) -> OxiResult<Vec<TotpAccountView>> {
        self.ensure_unlocked()?;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, issuer, account, algorithm, digits, period, created_at
                 FROM totp_entries
                 ORDER BY LOWER(issuer) ASC, LOWER(account) ASC",
            )
            .map_err(|e| OxiError::Storage(format!("查询 2FA 列表失败: {e}")))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(RawTotpRow {
                    id: row.get(0)?,
                    issuer: row.get(1)?,
                    account: row.get(2)?,
                    algorithm: row.get(3)?,
                    digits: row.get::<_, i64>(4)? as u8,
                    period: row.get::<_, i64>(5)? as u64,
                    secret_nonce_b64: String::new(),
                    secret_ct_b64: String::new(),
                    created_at: row.get(6)?,
                })
            })
            .map_err(|e| OxiError::Storage(format!("读取 2FA 记录失败: {e}")))?;

        let mut list = Vec::new();
        for item in rows {
            let r = item.map_err(|e| OxiError::Storage(format!("解析 2FA 记录失败: {e}")))?;
            list.push(raw_totp_to_view(r));
        }
        Ok(list)
    }
    /// 内部读取全部 2FA 账号及已解密的 Base32 密钥，仅用于内核实时计算动态口令。
    pub fn list_totp_entries_with_secret(&self) -> OxiResult<Vec<(TotpAccountView, String)>> {
        let key = self.require_master_key()?;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, issuer, account, algorithm, digits, period, secret_nonce_b64, secret_ct_b64, created_at
                 FROM totp_entries
                 ORDER BY LOWER(issuer) ASC, LOWER(account) ASC",
            )
            .map_err(|e| OxiError::Storage(format!("查询 2FA 密文列表失败: {e}")))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(RawTotpRow {
                    id: row.get(0)?,
                    issuer: row.get(1)?,
                    account: row.get(2)?,
                    algorithm: row.get(3)?,
                    digits: row.get::<_, i64>(4)? as u8,
                    period: row.get::<_, i64>(5)? as u64,
                    secret_nonce_b64: row.get(6)?,
                    secret_ct_b64: row.get(7)?,
                    created_at: row.get(8)?,
                })
            })
            .map_err(|e| OxiError::Storage(format!("读取 2FA 密文记录失败: {e}")))?;

        let mut list = Vec::new();
        for item in rows {
            let r = item.map_err(|e| OxiError::Storage(format!("解析 2FA 密文记录失败: {e}")))?;
            let aad = totp_aad(&r.id);
            let plain =
                decrypt_with_aad(key, &r.secret_nonce_b64, &r.secret_ct_b64, aad.as_bytes())?;
            let secret = String::from_utf8(plain)
                .map_err(|e| OxiError::Crypto(format!("2FA 密钥解码失败: {e}")))?;
            list.push((raw_totp_to_view(r), secret));
        }
        Ok(list)
    }
    /// 新增或更新 2FA 账号（密钥使用 AES-256-GCM 绑定账号 ID AAD 加密落盘）。
    pub fn save_totp_entry(&self, input: SaveTotpInput) -> OxiResult<TotpAccountView> {
        let key = self.require_master_key()?;
        let issuer = input.issuer.trim().to_string();
        let account = input.account.trim().to_string();
        if issuer.is_empty() {
            return Err(OxiError::Validation("签发方名称不能为空".to_string()));
        }
        if account.is_empty() {
            return Err(OxiError::Validation("账号标识不能为空".to_string()));
        }
        if !matches!(input.digits, 6 | 8) {
            return Err(OxiError::Validation(
                "动态口令位数仅支持 6 或 8".to_string(),
            ));
        }
        if !(15..=120).contains(&input.period) {
            return Err(OxiError::Validation(
                "刷新周期需在 15 至 120 秒之间".to_string(),
            ));
        }

        let is_update = input.id.as_deref().is_some_and(|s| !s.trim().is_empty());
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let trimmed_secret = input.secret_base32.trim();
        let algo_str = enum_to_snake(&input.algorithm)?;
        let now_str = Utc::now().to_rfc3339();

        let (nonce_b64, ct_b64, created_at_str) = if is_update {
            let old: Option<(String, String, String)> = self
                .conn
                .query_row(
                    "SELECT secret_nonce_b64, secret_ct_b64, created_at FROM totp_entries WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|e| OxiError::Storage(format!("查询原 2FA 记录失败: {e}")))?;
            let Some((old_nonce, old_ct, old_created)) = old else {
                return Err(OxiError::NotFound(format!("2FA 账号 {id}")));
            };
            if trimmed_secret.is_empty() {
                (old_nonce, old_ct, old_created)
            } else {
                let (n, c) =
                    encrypt_with_aad(key, trimmed_secret.as_bytes(), totp_aad(&id).as_bytes())?;
                (n, c, old_created)
            }
        } else {
            if trimmed_secret.is_empty() {
                return Err(OxiError::Validation("2FA Base32 密钥不能为空".to_string()));
            }
            let (n, c) =
                encrypt_with_aad(key, trimmed_secret.as_bytes(), totp_aad(&id).as_bytes())?;
            (n, c, now_str.clone())
        };

        self.conn
            .execute(
                "INSERT INTO totp_entries (id, issuer, account, algorithm, digits, period, secret_nonce_b64, secret_ct_b64, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET
                     issuer = excluded.issuer,
                     account = excluded.account,
                     algorithm = excluded.algorithm,
                     digits = excluded.digits,
                     period = excluded.period,
                     secret_nonce_b64 = excluded.secret_nonce_b64,
                     secret_ct_b64 = excluded.secret_ct_b64,
                     updated_at = excluded.updated_at",
                params![
                    id,
                    issuer,
                    account,
                    algo_str,
                    input.digits as i64,
                    input.period as i64,
                    nonce_b64,
                    ct_b64,
                    created_at_str,
                    now_str
                ],
            )
            .map_err(|e| OxiError::Storage(format!("保存 2FA 账号失败: {e}")))?;

        let created_at = DateTime::parse_from_rfc3339(&created_at_str)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());

        Ok(TotpAccountView {
            id,
            issuer,
            account,
            algorithm: input.algorithm,
            digits: input.digits,
            period: input.period,
            created_at,
        })
    }
    /// 删除指定 2FA 账号。
    pub fn delete_totp_entry(&self, id: &str) -> OxiResult<()> {
        self.ensure_unlocked()?;
        self.conn
            .execute("DELETE FROM totp_entries WHERE id = ?1", params![id])
            .map_err(|e| OxiError::Storage(format!("删除 2FA 账号失败: {e}")))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // E2EE 加密保险库导出与事务性恢复（.oxhvault，Phase 3.3）
    // -----------------------------------------------------------------------
    /// 使用独立备份口令导出完整 `.oxhvault` 端到端加密信封（外层零敏感明文）。
    pub fn export_encrypted_bundle(&self, backup_password: &str) -> OxiResult<VaultExportResult> {
        let key = self.require_master_key()?;
        if backup_password.chars().count() < 8 {
            return Err(OxiError::Validation(
                "备份加密口令长度不能少于 8 位".to_string(),
            ));
        }

        // 1. 收集全部连接及其已解密凭证
        let summaries = self.list_connections()?;
        let mut connections = Vec::with_capacity(summaries.len());
        for s in summaries {
            let (full, secret_payload) = self.get_connection_with_secret(&s.id)?;
            connections.push(BackupConnectionRecord {
                id: full.id,
                name: full.name,
                kind: full.kind,
                env: full.env,
                host: full.host,
                port: full.port,
                username: full.username,
                database: full.database,
                color: full.color,
                notes: full.notes,
                ssh_tunnel_connection_id: full.ssh_tunnel_connection_id,
                ssl_mode: full.ssl_mode,
                read_only: full.read_only,
                ssl_ca_pem: full.ssl_ca_pem,
                ssl_cert_pem: full.ssl_cert_pem,
                ssl_key_pem: full.ssl_key_pem,
                secret_payload,
                created_at: full.created_at,
                updated_at: full.updated_at,
            });
        }

        // 2. 收集全部已保存的 HTTP API 请求
        let http_requests = self.list_http_requests()?;

        // 3. 仅在 ai_settings 表真实存在记录时才写入备份载荷
        struct RawAiBackupRow {
            provider_str: String,
            base_url: String,
            model: String,
            temp: f64,
            nonce_opt: Option<String>,
            ct_opt: Option<String>,
            updated_str: String,
        }
        let ai_row: Option<RawAiBackupRow> = self
            .conn
            .query_row(
                "SELECT provider, base_url, model, temperature, key_nonce_b64, key_ct_b64, updated_at
                 FROM ai_settings WHERE id = 1",
                [],
                |r| {
                    Ok(RawAiBackupRow {
                        provider_str: r.get(0)?,
                        base_url: r.get(1)?,
                        model: r.get(2)?,
                        temp: r.get(3)?,
                        nonce_opt: r.get(4)?,
                        ct_opt: r.get(5)?,
                        updated_str: r.get(6)?,
                    })
                },
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取待备份 AI 配置失败: {e}")))?;

        let ai_config = match ai_row {
            Some(RawAiBackupRow {
                provider_str,
                base_url,
                model,
                temp,
                nonce_opt,
                ct_opt,
                updated_str,
            }) => {
                let provider: AiProviderKind = serde_json::from_str(&format!("\"{provider_str}\""))
                    .unwrap_or(AiProviderKind::Custom);
                let api_key = match (nonce_opt, ct_opt) {
                    (Some(n), Some(c)) => {
                        let bytes = decrypt_with_aad(key, &n, &c, AI_SETTINGS_AAD)?;
                        let text = String::from_utf8(bytes)
                            .map_err(|e| OxiError::Crypto(format!("AI API Key 解码失败: {e}")))?;
                        if text.is_empty() {
                            None
                        } else {
                            Some(text)
                        }
                    }
                    _ => None,
                };
                let updated_at = DateTime::parse_from_rfc3339(&updated_str)
                    .map(|dt| dt.with_timezone(&Utc))
                    .unwrap_or_else(|_| Utc::now());
                Some(BackupAiConfigRecord {
                    provider,
                    base_url,
                    model,
                    temperature: temp as f32,
                    api_key,
                    updated_at,
                })
            }
            None => None,
        };

        // 4. 收集全部 2FA TOTP 账号及 Base32 密钥
        let totp_pairs = self.list_totp_entries_with_secret()?;
        let totp_entries: Vec<BackupTotpRecord> = totp_pairs
            .into_iter()
            .map(|(view, secret_base32)| BackupTotpRecord {
                id: view.id,
                issuer: view.issuer,
                account: view.account,
                algorithm: view.algorithm,
                digits: view.digits,
                period: view.period,
                secret_base32,
                created_at: view.created_at,
            })
            .collect();

        let payload = VaultBackupPayload {
            connections,
            http_requests,
            ai_config,
            totp_entries,
        };
        let payload_bytes = zeroize::Zeroizing::new(
            serde_json::to_vec(&payload)
                .map_err(|e| OxiError::Crypto(format!("序列化备份载荷失败: {e}")))?,
        );

        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        let backup_key = derive_key_with_params(
            backup_password,
            &salt,
            BACKUP_KDF_MEMORY_KIB,
            BACKUP_KDF_ITERATIONS,
            BACKUP_KDF_PARALLELISM,
        )?;
        let (nonce_b64, ciphertext_b64) =
            encrypt_with_aad(&backup_key, &payload_bytes, VAULT_BACKUP_AAD)?;

        let exported_at = Utc::now();
        let envelope = VaultBackupEnvelope {
            format: VAULT_BACKUP_FORMAT.to_string(),
            version: VAULT_BACKUP_VERSION,
            exported_at,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            kdf: VaultBackupKdf {
                algorithm: "argon2id".to_string(),
                memory_kib: BACKUP_KDF_MEMORY_KIB,
                iterations: BACKUP_KDF_ITERATIONS,
                parallelism: BACKUP_KDF_PARALLELISM,
                salt_b64: B64.encode(salt),
            },
            cipher: "aes-256-gcm".to_string(),
            nonce_b64,
            ciphertext_b64,
        };
        let bundle_json = serde_json::to_string_pretty(&envelope)
            .map_err(|e| OxiError::Crypto(format!("序列化 .oxhvault 信封失败: {e}")))?;

        Ok(VaultExportResult {
            bundle_json,
            exported_at,
            connections_count: payload.connections.len(),
            http_requests_count: payload.http_requests.len(),
            totp_count: payload.totp_entries.len(),
            has_ai_config: payload.ai_config.is_some(),
        })
    }
    /// 校验并事务性导入 `.oxhvault` 加密备份（使用目标保险库主密钥重新加密，绝不覆盖 `vault_meta`）。
    pub fn import_encrypted_bundle(
        &mut self,
        bundle_json: &str,
        backup_password: &str,
        mode: VaultImportMode,
    ) -> OxiResult<VaultImportResult> {
        // 关键借用处理：在开启 SQLite 可变事务之前先拷贝主密钥，避免同时借用 &self 和 &mut self.conn
        let target_key = MasterKey(self.require_master_key()?.0);

        if backup_password.is_empty() {
            return Err(OxiError::Validation("请输入备份加密口令".to_string()));
        }

        let envelope: VaultBackupEnvelope = serde_json::from_str(bundle_json.trim())
            .map_err(|e| OxiError::Validation(format!(".oxhvault 文件格式无效: {e}")))?;

        if envelope.format != VAULT_BACKUP_FORMAT || envelope.version != VAULT_BACKUP_VERSION {
            return Err(OxiError::Validation(format!(
                "不支持的备份格式或版本：{}/v{}",
                envelope.format, envelope.version
            )));
        }
        if envelope.cipher != "aes-256-gcm" {
            return Err(OxiError::Validation(format!(
                "不支持的加密算法：{}",
                envelope.cipher
            )));
        }
        if envelope.kdf.algorithm != "argon2id" {
            return Err(OxiError::Validation(format!(
                "不支持的密钥派生算法：{}",
                envelope.kdf.algorithm
            )));
        }
        if !(8192..=262_144).contains(&envelope.kdf.memory_kib)
            || !(1..=10).contains(&envelope.kdf.iterations)
            || !(1..=4).contains(&envelope.kdf.parallelism)
        {
            return Err(OxiError::Validation(
                "备份文件 KDF 参数超出安全范围，已拒绝处理".to_string(),
            ));
        }

        let salt = B64
            .decode(&envelope.kdf.salt_b64)
            .map_err(|e| OxiError::Crypto(format!("备份盐值解码失败: {e}")))?;
        if salt.len() < 8 {
            return Err(OxiError::Validation("备份盐值长度非法".to_string()));
        }

        let backup_key = derive_key_with_params(
            backup_password,
            &salt,
            envelope.kdf.memory_kib,
            envelope.kdf.iterations,
            envelope.kdf.parallelism,
        )?;
        let plain_bytes = zeroize::Zeroizing::new(
            decrypt_with_aad(
                &backup_key,
                &envelope.nonce_b64,
                &envelope.ciphertext_b64,
                VAULT_BACKUP_AAD,
            )
            .map_err(|_| OxiError::Crypto("备份口令错误或 .oxhvault 文件已被篡改".to_string()))?,
        );
        let payload: VaultBackupPayload = serde_json::from_slice(&plain_bytes)
            .map_err(|e| OxiError::Crypto(format!("备份载荷解析失败: {e}")))?;

        let tx = self
            .conn
            .transaction()
            .map_err(|e| OxiError::Storage(format!("开启保险库恢复事务失败: {e}")))?;

        // Replace 模式仅清空 4 张业务数据表，绝不修改 vault_meta 以保留本机主密码
        if matches!(mode, VaultImportMode::Replace) {
            tx.execute_batch(
                "DELETE FROM connections;
                 DELETE FROM http_requests;
                 DELETE FROM ai_settings;
                 DELETE FROM totp_entries;",
            )
            .map_err(|e| OxiError::Storage(format!("清空现有数据表失败: {e}")))?;
        }

        let mut connections_imported = 0usize;
        for c in &payload.connections {
            let kind_str = enum_to_snake(&c.kind)?;
            let env_str = enum_to_snake(&c.env)?;
            let (secret_nonce, secret_ct) = match c.secret_payload.as_deref() {
                Some(raw) if !raw.is_empty() => {
                    let aad = connection_aad(&c.id);
                    let (n, ct) = encrypt_with_aad(&target_key, raw.as_bytes(), aad.as_bytes())?;
                    (Some(n), Some(ct))
                }
                _ => (None, None),
            };
            let ssl_mode_str = match c.ssl_mode {
                Some(ref m) => Some(enum_to_snake(m)?),
                None => None,
            };
            tx.execute(
                "INSERT INTO connections (
                    id, name, kind, env, host, port, username, database_name,
                    color, notes, ssh_tunnel_connection_id, ssl_mode,
                    read_only, ssl_ca_pem, ssl_cert_pem, ssl_key_pem,
                    secret_nonce_b64, secret_ct_b64, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                          ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    kind = excluded.kind,
                    env = excluded.env,
                    host = excluded.host,
                    port = excluded.port,
                    username = excluded.username,
                    database_name = excluded.database_name,
                    color = excluded.color,
                    notes = excluded.notes,
                    ssh_tunnel_connection_id = excluded.ssh_tunnel_connection_id,
                    ssl_mode = excluded.ssl_mode,
                    read_only = excluded.read_only,
                    ssl_ca_pem = excluded.ssl_ca_pem,
                    ssl_cert_pem = excluded.ssl_cert_pem,
                    ssl_key_pem = excluded.ssl_key_pem,
                    secret_nonce_b64 = excluded.secret_nonce_b64,
                    secret_ct_b64 = excluded.secret_ct_b64,
                    updated_at = excluded.updated_at",
                params![
                    c.id,
                    c.name,
                    kind_str,
                    env_str,
                    c.host,
                    c.port,
                    c.username,
                    c.database,
                    c.color,
                    c.notes,
                    c.ssh_tunnel_connection_id,
                    ssl_mode_str,
                    i64::from(c.read_only),
                    normalize_optional_pem(c.ssl_ca_pem.as_deref()),
                    normalize_optional_pem(c.ssl_cert_pem.as_deref()),
                    tls_key::encrypt_ssl_key_for_save(
                        &target_key,
                        &c.id,
                        c.ssl_key_pem.as_deref(),
                        None,
                    )?,
                    secret_nonce,
                    secret_ct,
                    c.created_at.to_rfc3339(),
                    c.updated_at.to_rfc3339(),
                ],
            )
            .map_err(|e| OxiError::Storage(format!("恢复连接 `{}` 失败: {e}", c.name)))?;
            connections_imported += 1;
        }

        let mut http_requests_imported = 0usize;
        for r in &payload.http_requests {
            let secret_payload = HttpRequestSecretPayload {
                headers: r.headers.clone(),
                body: r.body.clone(),
            };
            let bytes = serde_json::to_vec(&secret_payload)
                .map_err(|e| OxiError::Crypto(format!("序列化 HTTP 请求载荷失败: {e}")))?;
            let aad = http_req_aad(&r.id);
            let (nonce_b64, ct_b64) = encrypt_with_aad(&target_key, &bytes, aad.as_bytes())?;
            tx.execute(
                "INSERT INTO http_requests (id, folder, name, method, url, payload_nonce_b64, payload_ct_b64, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                     folder = excluded.folder,
                     name = excluded.name,
                     method = excluded.method,
                     url = excluded.url,
                     payload_nonce_b64 = excluded.payload_nonce_b64,
                     payload_ct_b64 = excluded.payload_ct_b64,
                     updated_at = excluded.updated_at",
                params![
                    r.id,
                    r.folder,
                    r.name,
                    r.method,
                    r.url,
                    nonce_b64,
                    ct_b64,
                    r.updated_at.to_rfc3339(),
                ],
            )
            .map_err(|e| OxiError::Storage(format!("恢复 HTTP 请求 `{}` 失败: {e}", r.name)))?;
            http_requests_imported += 1;
        }

        let mut ai_config_imported = false;
        if let Some(ai) = &payload.ai_config {
            let provider_str = enum_to_snake(&ai.provider)?;
            let (nonce_opt, ct_opt) = match ai.api_key.as_deref() {
                Some(raw) if !raw.is_empty() => {
                    let (n, ct) = encrypt_with_aad(&target_key, raw.as_bytes(), AI_SETTINGS_AAD)?;
                    (Some(n), Some(ct))
                }
                _ => (None, None),
            };
            tx.execute(
                "INSERT INTO ai_settings (id, provider, base_url, model, temperature, key_nonce_b64, key_ct_b64, updated_at)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                     provider = excluded.provider,
                     base_url = excluded.base_url,
                     model = excluded.model,
                     temperature = excluded.temperature,
                     key_nonce_b64 = excluded.key_nonce_b64,
                     key_ct_b64 = excluded.key_ct_b64,
                     updated_at = excluded.updated_at",
                params![
                    provider_str,
                    ai.base_url,
                    ai.model,
                    ai.temperature as f64,
                    nonce_opt,
                    ct_opt,
                    ai.updated_at.to_rfc3339(),
                ],
            )
            .map_err(|e| OxiError::Storage(format!("恢复 AI 配置失败: {e}")))?;
            ai_config_imported = true;
        }

        let now_str = Utc::now().to_rfc3339();
        let mut totp_imported = 0usize;
        for t in &payload.totp_entries {
            let algo_str = enum_to_snake(&t.algorithm)?;
            let aad = totp_aad(&t.id);
            let (nonce_b64, ct_b64) =
                encrypt_with_aad(&target_key, t.secret_base32.as_bytes(), aad.as_bytes())?;
            tx.execute(
                "INSERT INTO totp_entries (id, issuer, account, algorithm, digits, period, secret_nonce_b64, secret_ct_b64, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET
                     issuer = excluded.issuer,
                     account = excluded.account,
                     algorithm = excluded.algorithm,
                     digits = excluded.digits,
                     period = excluded.period,
                     secret_nonce_b64 = excluded.secret_nonce_b64,
                     secret_ct_b64 = excluded.secret_ct_b64,
                     updated_at = excluded.updated_at",
                params![
                    t.id,
                    t.issuer,
                    t.account,
                    algo_str,
                    t.digits as i64,
                    t.period as i64,
                    nonce_b64,
                    ct_b64,
                    t.created_at.to_rfc3339(),
                    now_str,
                ],
            )
            .map_err(|e| OxiError::Storage(format!("恢复 2FA 账号 `{}` 失败: {e}", t.issuer)))?;
            totp_imported += 1;
        }

        tx.commit()
            .map_err(|e| OxiError::Storage(format!("提交保险库恢复事务失败: {e}")))?;

        Ok(VaultImportResult {
            mode,
            connections_imported,
            http_requests_imported,
            totp_imported,
            ai_config_imported,
        })
    }

    // -----------------------------------------------------------------------
    // 主密码原子事务轮换与本地脱敏审计日志（Phase 3.4）
    // -----------------------------------------------------------------------
    /// 原子轮换保险库主密码：验证旧密码后用新随机盐派生新主密钥，在单个事务内重加密全部密文表。
    pub fn change_master_password(
        &mut self,
        old_password: &str,
        new_password: &str,
    ) -> OxiResult<VaultStatus> {
        let current_key = MasterKey(self.require_master_key()?.0);

        if new_password.chars().count() < 6 {
            return Err(OxiError::Validation(
                "新主密码长度不能少于 6 位".to_string(),
            ));
        }
        if new_password == old_password {
            return Err(OxiError::Validation(
                "新主密码不能与原主密码相同".to_string(),
            ));
        }

        // 读取并核对旧主密码校验字
        let meta: Option<(String, String, String)> = self
            .conn
            .query_row(
                "SELECT salt_b64, verifier_nonce_b64, verifier_ct_b64 FROM vault_meta WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| OxiError::Storage(format!("读取保险库元数据失败: {e}")))?;
        let Some((old_salt_b64, old_v_nonce, old_v_ct)) = meta else {
            return Err(OxiError::VaultNotInitialized);
        };
        let old_salt = B64
            .decode(old_salt_b64)
            .map_err(|e| OxiError::Crypto(format!("盐值解码失败: {e}")))?;
        let check_key = derive_master_key(old_password, &old_salt)?;
        let verifier = decrypt_with_aad(&check_key, &old_v_nonce, &old_v_ct, VERIFIER_AAD)
            .map_err(|_| OxiError::InvalidMasterPassword)?;
        if verifier.as_slice() != VAULT_VERIFIER_MAGIC {
            return Err(OxiError::InvalidMasterPassword);
        }

        // 生成新盐与新主密钥，并提前计算新校验字与全部重加密密文（事务提交失败自动回滚且不修改内存主密钥）
        let mut new_salt = [0u8; 16];
        OsRng.fill_bytes(&mut new_salt);
        let new_key = derive_master_key(new_password, &new_salt)?;
        let (new_v_nonce, new_v_ct) =
            encrypt_with_aad(&new_key, VAULT_VERIFIER_MAGIC, VERIFIER_AAD)?;

        let mut re_conns: Vec<(String, String, String)> = Vec::new();
        {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, secret_nonce_b64, secret_ct_b64 FROM connections
                     WHERE secret_nonce_b64 IS NOT NULL AND secret_ct_b64 IS NOT NULL",
                )
                .map_err(|e| OxiError::Storage(format!("读取连接密文失败: {e}")))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| OxiError::Storage(format!("扫描连接密文失败: {e}")))?;
            for item in rows {
                let (id, nonce, ct) =
                    item.map_err(|e| OxiError::Storage(format!("解析连接密文失败: {e}")))?;
                let aad = connection_aad(&id);
                let plain = zeroize::Zeroizing::new(decrypt_with_aad(
                    &current_key,
                    &nonce,
                    &ct,
                    aad.as_bytes(),
                )?);
                let (nn, nct) = encrypt_with_aad(&new_key, &plain, aad.as_bytes())?;
                re_conns.push((id, nn, nct));
            }
        }

        let mut re_http: Vec<(String, String, String)> = Vec::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT id, payload_nonce_b64, payload_ct_b64 FROM http_requests")
                .map_err(|e| OxiError::Storage(format!("读取 HTTP 密文失败: {e}")))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| OxiError::Storage(format!("扫描 HTTP 密文失败: {e}")))?;
            for item in rows {
                let (id, nonce, ct) =
                    item.map_err(|e| OxiError::Storage(format!("解析 HTTP 密文失败: {e}")))?;
                let aad = http_req_aad(&id);
                let plain = zeroize::Zeroizing::new(decrypt_with_aad(
                    &current_key,
                    &nonce,
                    &ct,
                    aad.as_bytes(),
                )?);
                let (nn, nct) = encrypt_with_aad(&new_key, &plain, aad.as_bytes())?;
                re_http.push((id, nn, nct));
            }
        }

        let re_ai: Option<(String, String)> = {
            let row: Option<(String, String)> = self
                .conn
                .query_row(
                    "SELECT key_nonce_b64, key_ct_b64 FROM ai_settings
                     WHERE id = 1 AND key_nonce_b64 IS NOT NULL AND key_ct_b64 IS NOT NULL",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| OxiError::Storage(format!("读取 AI 密钥密文失败: {e}")))?;
            match row {
                Some((nonce, ct)) => {
                    let plain = zeroize::Zeroizing::new(decrypt_with_aad(
                        &current_key,
                        &nonce,
                        &ct,
                        AI_SETTINGS_AAD,
                    )?);
                    Some(encrypt_with_aad(&new_key, &plain, AI_SETTINGS_AAD)?)
                }
                None => None,
            }
        };

        let mut re_totp: Vec<(String, String, String)> = Vec::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT id, secret_nonce_b64, secret_ct_b64 FROM totp_entries")
                .map_err(|e| OxiError::Storage(format!("读取 2FA 密文失败: {e}")))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| OxiError::Storage(format!("扫描 2FA 密文失败: {e}")))?;
            for item in rows {
                let (id, nonce, ct) =
                    item.map_err(|e| OxiError::Storage(format!("解析 2FA 密文失败: {e}")))?;
                let aad = totp_aad(&id);
                let plain = zeroize::Zeroizing::new(decrypt_with_aad(
                    &current_key,
                    &nonce,
                    &ct,
                    aad.as_bytes(),
                )?);
                let (nn, nct) = encrypt_with_aad(&new_key, &plain, aad.as_bytes())?;
                re_totp.push((id, nn, nct));
            }
        }

        let re_tls_keys = tls_key::prepare_reencrypt_tls_keys(&self.conn, &current_key, &new_key)?;
        let re_sealed =
            config_seal::prepare_reencrypt_sealed_configs(&self.conn, &current_key, &new_key)?;

        let tx = self
            .conn
            .transaction()
            .map_err(|e| OxiError::Storage(format!("开启主密码轮换事务失败: {e}")))?;
        tls_key::apply_reencrypt_tls_keys(&tx, re_tls_keys)?;
        config_seal::apply_reencrypt_sealed_configs(&tx, re_sealed)?;

        tx.execute(
            "UPDATE vault_meta SET salt_b64 = ?1, verifier_nonce_b64 = ?2, verifier_ct_b64 = ?3 WHERE id = 1",
            params![B64.encode(new_salt), new_v_nonce, new_v_ct],
        )
        .map_err(|e| OxiError::Storage(format!("更新保险库主密码校验字失败: {e}")))?;

        for (id, nn, nct) in re_conns {
            tx.execute(
                "UPDATE connections SET secret_nonce_b64 = ?1, secret_ct_b64 = ?2 WHERE id = ?3",
                params![nn, nct, id],
            )
            .map_err(|e| OxiError::Storage(format!("更新连接密文失败: {e}")))?;
        }
        for (id, nn, nct) in re_http {
            tx.execute(
                "UPDATE http_requests SET payload_nonce_b64 = ?1, payload_ct_b64 = ?2 WHERE id = ?3",
                params![nn, nct, id],
            )
            .map_err(|e| OxiError::Storage(format!("更新 HTTP 密文失败: {e}")))?;
        }
        if let Some((nn, nct)) = re_ai {
            tx.execute(
                "UPDATE ai_settings SET key_nonce_b64 = ?1, key_ct_b64 = ?2 WHERE id = 1",
                params![nn, nct],
            )
            .map_err(|e| OxiError::Storage(format!("更新 AI 密钥密文失败: {e}")))?;
        }
        for (id, nn, nct) in re_totp {
            tx.execute(
                "UPDATE totp_entries SET secret_nonce_b64 = ?1, secret_ct_b64 = ?2 WHERE id = ?3",
                params![nn, nct, id],
            )
            .map_err(|e| OxiError::Storage(format!("更新 2FA 密文失败: {e}")))?;
        }

        tx.commit()
            .map_err(|e| OxiError::Storage(format!("提交主密码轮换事务失败: {e}")))?;

        // 仅在事务成功提交后切换内存主密钥，旧密钥释放时自动 zeroize
        self.master_key = Some(new_key);
        self.status()
    }
    /// 追加一条已脱敏的本地安全审计日志，并自动裁剪仅保留最新 500 条。
    pub fn append_audit_log(
        &self,
        domain: &str,
        target: &str,
        risk_level: RiskLevel,
        command_preview: &str,
        allowed: bool,
        message: &str,
    ) -> OxiResult<()> {
        let now_str = Utc::now().to_rfc3339();
        let level_str = enum_to_snake(&risk_level)?;
        let scrubbed_cmd = sanitize_audit_preview(command_preview);
        let scrubbed_msg = sanitize_audit_preview(message);

        self.conn
            .execute(
                "INSERT INTO audit_logs (timestamp, domain, target, risk_level, command_preview, allowed, message)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    now_str,
                    domain.trim(),
                    target.trim(),
                    level_str,
                    scrubbed_cmd,
                    if allowed { 1_i64 } else { 0_i64 },
                    scrubbed_msg,
                ],
            )
            .map_err(|e| OxiError::Storage(format!("写入安全审计日志失败: {e}")))?;

        self.conn
            .execute(
                "DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 500)",
                [],
            )
            .map_err(|e| OxiError::Storage(format!("裁剪安全审计日志失败: {e}")))?;

        Ok(())
    }
    /// 读取最新安全审计日志（强制解锁态，防止锁屏后泄露操作历史）。
    pub fn list_audit_logs(&self, limit: usize) -> OxiResult<Vec<AuditLogEntry>> {
        self.ensure_unlocked()?;
        let capped = limit.clamp(1, 200) as i64;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, timestamp, domain, target, risk_level, command_preview, allowed, message
                 FROM audit_logs
                 ORDER BY id DESC
                 LIMIT ?1",
            )
            .map_err(|e| OxiError::Storage(format!("准备审计日志查询失败: {e}")))?;

        let rows = stmt
            .query_map(params![capped], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)? != 0,
                    r.get::<_, String>(7)?,
                ))
            })
            .map_err(|e| OxiError::Storage(format!("查询审计日志失败: {e}")))?;

        let mut list = Vec::new();
        for item in rows {
            let (id, ts_str, domain, target, level_str, command_preview, allowed, message) =
                item.map_err(|e| OxiError::Storage(format!("解析审计日志失败: {e}")))?;
            let timestamp = DateTime::parse_from_rfc3339(&ts_str)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());
            let risk_level: RiskLevel = serde_json::from_str(&format!("\"{level_str}\""))
                .unwrap_or(RiskLevel::L1WriteChange);
            list.push(AuditLogEntry {
                id,
                timestamp,
                domain,
                target,
                risk_level,
                command_preview,
                allowed,
                message,
            });
        }
        Ok(list)
    }

    fn ensure_unlocked(&self) -> OxiResult<()> {
        if !self.is_initialized()? {
            return Err(OxiError::VaultNotInitialized);
        }
        if self.master_key.is_none() {
            return Err(OxiError::VaultLocked);
        }
        Ok(())
    }

    fn require_master_key(&self) -> OxiResult<&MasterKey> {
        if !self.is_initialized()? {
            return Err(OxiError::VaultNotInitialized);
        }
        self.master_key.as_ref().ok_or(OxiError::VaultLocked)
    }
}

struct RawConnectionRow {
    id: String,
    name: String,
    kind_str: String,
    env_str: String,
    host: String,
    port: u16,
    username: Option<String>,
    database: Option<String>,
    color: Option<String>,
    notes: Option<String>,
    ssh_tunnel_connection_id: Option<String>,
    ssl_mode_str: Option<String>,
    read_only: bool,
    ssl_ca_pem: Option<String>,
    ssl_cert_pem: Option<String>,
    ssl_key_pem: Option<String>,
    nonce_opt: Option<String>,
    ct_opt: Option<String>,
    created_str: String,
    updated_str: String,
}

struct RawAiSettingsRow {
    provider_str: String,
    base_url: String,
    model: String,
    temp: f64,
    nonce_opt: Option<String>,
    ct_opt: Option<String>,
}
#[derive(serde::Serialize, serde::Deserialize)]
struct HttpRequestSecretPayload {
    headers: Vec<HttpHeader>,
    body: Option<String>,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultBackupKdf {
    algorithm: String,
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
    salt_b64: String,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultBackupEnvelope {
    format: String,
    version: u32,
    exported_at: DateTime<Utc>,
    app_version: String,
    kdf: VaultBackupKdf,
    cipher: String,
    nonce_b64: String,
    ciphertext_b64: String,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupConnectionRecord {
    id: String,
    name: String,
    kind: ConnectionKind,
    env: EnvironmentTag,
    host: String,
    port: u16,
    username: Option<String>,
    database: Option<String>,
    color: Option<String>,
    notes: Option<String>,
    #[serde(default)]
    ssh_tunnel_connection_id: Option<String>,
    #[serde(default)]
    ssl_mode: Option<DbSslMode>,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    ssl_ca_pem: Option<String>,
    #[serde(default)]
    ssl_cert_pem: Option<String>,
    #[serde(default)]
    ssl_key_pem: Option<String>,
    secret_payload: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupAiConfigRecord {
    provider: AiProviderKind,
    base_url: String,
    model: String,
    temperature: f32,
    api_key: Option<String>,
    updated_at: DateTime<Utc>,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupTotpRecord {
    id: String,
    issuer: String,
    account: String,
    algorithm: TotpAlgorithm,
    digits: u8,
    period: u64,
    secret_base32: String,
    created_at: DateTime<Utc>,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultBackupPayload {
    connections: Vec<BackupConnectionRecord>,
    http_requests: Vec<SavedHttpRequest>,
    ai_config: Option<BackupAiConfigRecord>,
    totp_entries: Vec<BackupTotpRecord>,
}

fn connection_aad(connection_id: &str) -> String {
    format!("oxihelm:connection:{connection_id}:secret:v1")
}

fn http_req_aad(id: &str) -> String {
    format!("oxihelm:http_req:{id}:v1")
}

struct RawTotpRow {
    id: String,
    issuer: String,
    account: String,
    algorithm: String,
    digits: u8,
    period: u64,
    secret_nonce_b64: String,
    secret_ct_b64: String,
    created_at: String,
}

fn raw_totp_to_view(r: RawTotpRow) -> TotpAccountView {
    let algorithm = match r.algorithm.as_str() {
        "sha256" => TotpAlgorithm::Sha256,
        "sha512" => TotpAlgorithm::Sha512,
        _ => TotpAlgorithm::Sha1,
    };
    let created_at = DateTime::parse_from_rfc3339(&r.created_at)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now());
    TotpAccountView {
        id: r.id,
        issuer: r.issuer,
        account: r.account,
        algorithm,
        digits: r.digits,
        period: r.period,
        created_at,
    }
}

fn totp_aad(id: &str) -> String {
    format!("oxihelm:totp:{id}")
}

const AI_SETTINGS_AAD: &[u8] = b"oxihelm:ai_settings:v1";

fn mask_api_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}***{tail}")
}
/// 清洗审计日志文本：折叠换行制表、脱敏常见敏感片段并按字符安全截断至最多 200 字。
fn sanitize_audit_preview(raw: &str) -> String {
    let collapsed = raw.replace(['\r', '\n', '\t'], " ");
    let mut tokens: Vec<String> = Vec::new();
    let mut redact_next = false;

    for tok in collapsed.split_whitespace() {
        if redact_next {
            tokens.push("***REDACTED***".to_string());
            redact_next = false;
            continue;
        }
        let lower = tok.to_lowercase();
        if lower == "bearer" {
            tokens.push(tok.to_string());
            redact_next = true;
            continue;
        }
        if let Some((k, _)) = tok.split_once(':') {
            let kl = k.to_lowercase();
            if kl == "authorization" || kl == "x-api-key" || kl == "api-key" {
                tokens.push(format!("{k}:***REDACTED***"));
                continue;
            }
        }
        if let Some((k, _)) = tok.split_once('=') {
            let kl = k.to_lowercase();
            if matches!(
                kl.as_str(),
                "password" | "passwd" | "pwd" | "token" | "api_key" | "apikey" | "secret"
            ) {
                tokens.push(format!("{k}=***REDACTED***"));
                continue;
            }
        }
        tokens.push(tok.to_string());
    }

    let joined = tokens.join(" ");
    let mut iter = joined.chars();
    let truncated: String = iter.by_ref().take(200).collect();
    if iter.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

fn enum_to_snake<T: serde::Serialize>(val: &T) -> OxiResult<String> {
    let raw = serde_json::to_string(val)
        .map_err(|e| OxiError::Validation(format!("序列化枚举失败: {e}")))?;
    Ok(raw.trim_matches('"').to_string())
}

fn parse_opt_ssl_mode(raw: Option<&str>) -> Option<DbSslMode> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| serde_json::from_str::<DbSslMode>(&format!("\"{s}\"")).ok())
}
/// 规范化可选 PEM 文本：纯空白视作未配置，其余保留原始内容以便驱动解析。
fn normalize_optional_pem(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}
/// 使用 Argon2id 从主密码与盐值派生 256-bit 密钥。
fn derive_master_key(password: &str, salt: &[u8]) -> OxiResult<MasterKey> {
    // 兼顾本地解锁体验与抗暴力破解强度：32 MiB 内存、2 轮迭代、1 并发
    derive_key_with_params(
        password,
        salt,
        BACKUP_KDF_MEMORY_KIB,
        BACKUP_KDF_ITERATIONS,
        BACKUP_KDF_PARALLELISM,
    )
}

/// 使用显式 Argon2id 参数派生 256-bit 密钥（供主密码解锁与 `.oxhvault` 备份复用）。
fn derive_key_with_params(
    password: &str,
    salt: &[u8],
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> OxiResult<MasterKey> {
    let params = Params::new(memory_kib, iterations, parallelism, Some(32))
        .map_err(|e| OxiError::Crypto(format!("构造 Argon2 参数失败: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut output = [0u8; 32];
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut output)
        .map_err(|e| OxiError::Crypto(format!("派生主密钥失败: {e}")))?;
    Ok(MasterKey(output))
}

/// 使用 AES-256-GCM 与独立随机 Nonce 加密字节流，并绑定 AAD 防篡改。
fn encrypt_with_aad(key: &MasterKey, plaintext: &[u8], aad: &[u8]) -> OxiResult<(String, String)> {
    let cipher = Aes256Gcm::new_from_slice(&key.0)
        .map_err(|e| OxiError::Crypto(format!("初始化 AES-256-GCM 失败: {e}")))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|e| OxiError::Crypto(format!("加密失败: {e}")))?;

    Ok((B64.encode(nonce_bytes), B64.encode(ciphertext)))
}

/// 使用 AES-256-GCM 验证 AAD 并解密密文。
fn decrypt_with_aad(
    key: &MasterKey,
    nonce_b64: &str,
    ciphertext_b64: &str,
    aad: &[u8],
) -> OxiResult<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(&key.0)
        .map_err(|e| OxiError::Crypto(format!("初始化 AES-256-GCM 失败: {e}")))?;
    let nonce_bytes = B64
        .decode(nonce_b64)
        .map_err(|e| OxiError::Crypto(format!("Nonce 解码失败: {e}")))?;
    if nonce_bytes.len() != 12 {
        return Err(OxiError::Crypto("Nonce 长度非法".to_string()));
    }
    let ciphertext = B64
        .decode(ciphertext_b64)
        .map_err(|e| OxiError::Crypto(format!("密文解码失败: {e}")))?;

    let nonce = Nonce::from_slice(&nonce_bytes);
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: &ciphertext,
                aad,
            },
        )
        .map_err(|e| OxiError::Crypto(format!("解密或认证标签校验失败: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("oxihelm_vault_test_{name}_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_vault_init_lock_unlock_and_wrong_password() {
        let dir = temp_dir("lifecycle");
        let mut vault = VaultStore::open(&dir).unwrap();
        assert!(!vault.status().unwrap().initialized);

        // 主密码太短应被拒绝
        assert!(vault.initialize("123").is_err());

        // 正确初始化并自动解锁
        let status = vault.initialize("SuperSecret#2026").unwrap();
        assert!(status.initialized);
        assert!(status.unlocked);

        // 锁定后禁止读取连接
        vault.lock().unwrap();
        assert!(!vault.status().unwrap().unlocked);
        assert!(matches!(
            vault.list_connections(),
            Err(OxiError::VaultLocked)
        ));

        // 错误主密码无法解锁
        assert!(matches!(
            vault.unlock("WrongPassword"),
            Err(OxiError::InvalidMasterPassword)
        ));

        // 正确主密码成功解锁
        vault.unlock("SuperSecret#2026").unwrap();
        assert!(vault.status().unwrap().unlocked);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_connection_crud_and_secret_encryption() {
        let dir = temp_dir("crud");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("OxiHelmMaster!99").unwrap();

        let saved = vault
            .save_connection(SaveConnectionInput {
                id: None,
                name: "生产主库 MySQL".to_string(),
                kind: ConnectionKind::Mysql,
                env: EnvironmentTag::Prod,
                host: "10.0.1.25".to_string(),
                port: 3306,
                username: Some("root".to_string()),
                database: Some("orders".to_string()),
                color: Some("#DC2626".to_string()),
                notes: Some("只读优先".to_string()),
                ssh_tunnel_connection_id: Some("ssh-bastion-1".to_string()),
                ssl_mode: Some(DbSslMode::Required),
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
                secret_payload: Some("my-ultra-secret-password".to_string()),
            })
            .unwrap();

        assert!(saved.has_secret);
        assert_eq!(
            saved.ssh_tunnel_connection_id.as_deref(),
            Some("ssh-bastion-1")
        );
        assert_eq!(saved.ssl_mode, Some(DbSslMode::Required));

        // 验证数据库磁盘上绝不以明文保存密码
        let raw_db_bytes = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        let needle = b"my-ultra-secret-password";
        assert!(
            !raw_db_bytes.windows(needle.len()).any(|w| w == needle),
            "敏感密码不得以明文形式出现在磁盘文件中"
        );

        // 解密读取应准确还原
        let decrypted = vault.read_connection_secret(&saved.id).unwrap();
        assert_eq!(decrypted.as_deref(), Some("my-ultra-secret-password"));

        // 更新名称但不传 secret_payload，应保留原加密凭证
        let updated = vault
            .save_connection(SaveConnectionInput {
                id: Some(saved.id.clone()),
                name: "生产订单库 MySQL".to_string(),
                kind: ConnectionKind::Mysql,
                env: EnvironmentTag::Prod,
                host: "10.0.1.25".to_string(),
                port: 3306,
                username: Some("root".to_string()),
                database: Some("orders".to_string()),
                color: Some("#DC2626".to_string()),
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
        assert_eq!(updated.name, "生产订单库 MySQL");
        assert_eq!(
            vault.read_connection_secret(&saved.id).unwrap().as_deref(),
            Some("my-ultra-secret-password")
        );

        // 删除后列表为空
        vault.delete_connection(&saved.id).unwrap();
        assert!(vault.list_connections().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_http_requests_encrypted_crud() {
        let dir = temp_dir("http_req");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("HttpVault!2026").unwrap();

        let saved = vault
            .save_http_request(SaveHttpRequestInput {
                id: None,
                folder: "用户服务".to_string(),
                name: "获取当前用户信息".to_string(),
                method: "get".to_string(),
                url: "https://api.example.com/me".to_string(),
                headers: vec![HttpHeader {
                    key: "Authorization".to_string(),
                    value: "Bearer super-secret-token-xyz".to_string(),
                    enabled: true,
                }],
                body: Some("{\"debug\":true}".to_string()),
            })
            .unwrap();
        assert_eq!(saved.method, "GET");

        // 磁盘数据库中绝不得出现明文 Bearer Token
        let raw_db = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        let needle = b"super-secret-token-xyz";
        assert!(
            !raw_db.windows(needle.len()).any(|w| w == needle),
            "HTTP 请求敏感 Token 不得以明文出现在磁盘文件中"
        );

        let list = vault.list_http_requests().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].headers[0].value, "Bearer super-secret-token-xyz");
        assert_eq!(list[0].body.as_deref(), Some("{\"debug\":true}"));

        vault.delete_http_request(&saved.id).unwrap();
        assert!(vault.list_http_requests().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_ai_settings_encrypted_storage() {
        let dir = temp_dir("ai_cfg");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("AiVault!2026").unwrap();

        // 未保存前返回默认 DeepSeek 模板
        let def = vault.get_ai_config_view().unwrap();
        assert!(!def.has_api_key);
        assert_eq!(def.provider, AiProviderKind::Deepseek);

        let saved = vault
            .save_ai_config(SaveAiConfigInput {
                provider: AiProviderKind::Deepseek,
                base_url: "https://api.deepseek.com/v1/".to_string(),
                model: "deepseek-chat".to_string(),
                temperature: 0.3,
                api_key: Some("sk-secret-deepseek-998877".to_string()),
            })
            .unwrap();
        assert!(saved.has_api_key);
        assert_eq!(saved.base_url, "https://api.deepseek.com/v1");
        assert_eq!(saved.api_key_masked.as_deref(), Some("sk-***8877"));

        // 磁盘文件中绝不得出现明文 API Key
        let raw_db = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        let needle = b"sk-secret-deepseek-998877";
        assert!(
            !raw_db.windows(needle.len()).any(|w| w == needle),
            "AI API Key 不得以明文出现在磁盘文件中"
        );

        // 内核可准确解密还原
        let (_, raw_key) = vault.get_ai_config_with_secret().unwrap();
        assert_eq!(raw_key.as_deref(), Some("sk-secret-deepseek-998877"));

        // 更新模型但不传 api_key，应保留原加密密钥
        let updated = vault
            .save_ai_config(SaveAiConfigInput {
                provider: AiProviderKind::Deepseek,
                base_url: "https://api.deepseek.com/v1".to_string(),
                model: "deepseek-reasoner".to_string(),
                temperature: 0.5,
                api_key: None,
            })
            .unwrap();
        assert_eq!(updated.model, "deepseek-reasoner");
        assert!(updated.has_api_key);
        assert_eq!(
            vault.get_ai_config_with_secret().unwrap().1.as_deref(),
            Some("sk-secret-deepseek-998877")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_totp_encrypted_roundtrip_and_zero_plaintext() {
        let dir = temp_dir("totp_vault");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("TotpVault!2026").unwrap();

        let secret = "JBSWY3DPEHPK3PXPSECRET99";
        let saved = vault
            .save_totp_entry(SaveTotpInput {
                id: None,
                issuer: "GitHub".to_string(),
                account: "dev@oxihelm.local".to_string(),
                secret_base32: secret.to_string(),
                algorithm: TotpAlgorithm::Sha256,
                digits: 6,
                period: 30,
            })
            .unwrap();
        assert_eq!(saved.issuer, "GitHub");
        assert_eq!(saved.algorithm, TotpAlgorithm::Sha256);

        // 磁盘中绝不得出现明文 Base32 密钥
        let raw_db = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        assert!(
            !raw_db.windows(secret.len()).any(|w| w == secret.as_bytes()),
            "2FA Base32 密钥不得以明文落盘"
        );

        let views = vault.list_totp_entries().unwrap();
        assert_eq!(views.len(), 1);

        let with_secret = vault.list_totp_entries_with_secret().unwrap();
        assert_eq!(with_secret[0].1, secret);

        // 更新账号信息但留空密钥，应保留原加密密钥
        vault
            .save_totp_entry(SaveTotpInput {
                id: Some(saved.id.clone()),
                issuer: "GitHub Enterprise".to_string(),
                account: "dev@oxihelm.local".to_string(),
                secret_base32: String::new(),
                algorithm: TotpAlgorithm::Sha512,
                digits: 8,
                period: 30,
            })
            .unwrap();
        let after = vault.list_totp_entries_with_secret().unwrap();
        assert_eq!(after[0].0.issuer, "GitHub Enterprise");
        assert_eq!(after[0].0.digits, 8);
        assert_eq!(after[0].1, secret);

        vault.delete_totp_entry(&saved.id).unwrap();
        assert!(vault.list_totp_entries().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_vault_e2ee_export_and_cross_vault_restore() {
        let src_dir = temp_dir("backup_src");
        let dst_dir = temp_dir("backup_dst");
        let mut src = VaultStore::open(&src_dir).unwrap();
        src.initialize("SourceMaster#111").unwrap();

        let conn_secret = "ConnSuperSecret!9988";
        let bearer_token = "Bearer ultra-secret-api-tok";
        let ai_key = "sk-backup-ai-key-776655";
        let totp_secret = "JBSWY3DPEHPK3PXPTOTP88";

        let conn = src
            .save_connection(SaveConnectionInput {
                id: None,
                name: "源生产库".to_string(),
                kind: ConnectionKind::Mysql,
                env: EnvironmentTag::Prod,
                host: "10.10.0.1".to_string(),
                port: 3306,
                username: Some("admin".to_string()),
                database: Some("core".to_string()),
                color: Some("#DC2626".to_string()),
                notes: Some("备份测试".to_string()),
                ssh_tunnel_connection_id: Some("ssh-bak-1".to_string()),
                ssl_mode: Some(DbSslMode::VerifyCa),
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
                secret_payload: Some(conn_secret.to_string()),
            })
            .unwrap();
        src.save_http_request(SaveHttpRequestInput {
            id: None,
            folder: "备份集合".to_string(),
            name: "核心接口".to_string(),
            method: "POST".to_string(),
            url: "https://api.example.com/v1/sync".to_string(),
            headers: vec![HttpHeader {
                key: "Authorization".to_string(),
                value: bearer_token.to_string(),
                enabled: true,
            }],
            body: Some("{\"x\":1}".to_string()),
        })
        .unwrap();
        src.save_ai_config(SaveAiConfigInput {
            provider: AiProviderKind::Deepseek,
            base_url: "https://api.deepseek.com/v1".to_string(),
            model: "deepseek-chat".to_string(),
            temperature: 0.1,
            api_key: Some(ai_key.to_string()),
        })
        .unwrap();
        src.save_totp_entry(SaveTotpInput {
            id: None,
            issuer: "GitHub".to_string(),
            account: "backup@oxihelm.local".to_string(),
            secret_base32: totp_secret.to_string(),
            algorithm: TotpAlgorithm::Sha1,
            digits: 6,
            period: 30,
        })
        .unwrap();

        // 过短口令必须被拒绝
        assert!(src.export_encrypted_bundle("short").is_err());

        // 导出 .oxhvault
        let exported = src.export_encrypted_bundle("BackupPass#2026").unwrap();
        assert_eq!(exported.connections_count, 1);
        assert_eq!(exported.http_requests_count, 1);
        assert_eq!(exported.totp_count, 1);
        assert!(exported.has_ai_config);

        // 校验外层 JSON 绝不出现任何敏感明文
        for forbidden in [
            "源生产库",
            conn_secret,
            bearer_token,
            ai_key,
            totp_secret,
            "core",
        ] {
            assert!(
                !exported.bundle_json.contains(forbidden),
                ".oxhvault 外层泄露明文: {forbidden}"
            );
        }

        // 在不同主密码的目标保险库中测试导入
        let mut dst = VaultStore::open(&dst_dir).unwrap();
        dst.initialize("TargetMaster#222").unwrap();
        dst.save_connection(SaveConnectionInput {
            id: None,
            name: "目标原有连接".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: "./local.db".to_string(),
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

        // 错误备份口令拒绝导入
        assert!(matches!(
            dst.import_encrypted_bundle(
                &exported.bundle_json,
                "WrongBackupPass",
                VaultImportMode::Merge
            ),
            Err(OxiError::Crypto(_))
        ));

        // 密文篡改拒绝导入
        let mut env_val: serde_json::Value = serde_json::from_str(&exported.bundle_json).unwrap();
        let orig_ct = env_val["ciphertextB64"].as_str().unwrap().to_string();
        let tampered_ct = if let Some(rest) = orig_ct.strip_prefix('A') {
            format!("B{rest}")
        } else {
            format!("A{}", &orig_ct[1..])
        };
        env_val["ciphertextB64"] = serde_json::Value::String(tampered_ct);
        assert!(matches!(
            dst.import_encrypted_bundle(
                &env_val.to_string(),
                "BackupPass#2026",
                VaultImportMode::Merge
            ),
            Err(OxiError::Crypto(_))
        ));

        // Merge 模式保留目标原有连接并无损恢复全部 4 类密文数据
        let merged = dst
            .import_encrypted_bundle(
                &exported.bundle_json,
                "BackupPass#2026",
                VaultImportMode::Merge,
            )
            .unwrap();
        assert_eq!(merged.connections_imported, 1);
        assert_eq!(merged.http_requests_imported, 1);
        assert_eq!(merged.totp_imported, 1);
        assert!(merged.ai_config_imported);
        assert_eq!(dst.list_connections().unwrap().len(), 2);
        assert_eq!(
            dst.read_connection_secret(&conn.id).unwrap().as_deref(),
            Some(conn_secret)
        );
        assert_eq!(
            dst.list_http_requests().unwrap()[0].headers[0].value,
            bearer_token
        );
        assert_eq!(
            dst.get_ai_config_with_secret().unwrap().1.as_deref(),
            Some(ai_key)
        );
        assert_eq!(
            dst.list_totp_entries_with_secret().unwrap()[0].1,
            totp_secret
        );

        // Replace 模式清空旧连接并仅保留备份内容，同时保持目标保险库主密码不变
        let replaced = dst
            .import_encrypted_bundle(
                &exported.bundle_json,
                "BackupPass#2026",
                VaultImportMode::Replace,
            )
            .unwrap();
        assert_eq!(replaced.mode, VaultImportMode::Replace);
        assert_eq!(dst.list_connections().unwrap().len(), 1);
        assert_eq!(dst.list_connections().unwrap()[0].name, "源生产库");

        dst.lock().unwrap();
        assert!(dst.unlock("SourceMaster#111").is_err());
        dst.unlock("TargetMaster#222").unwrap();

        let _ = std::fs::remove_dir_all(&src_dir);
        let _ = std::fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn test_change_master_password_reencrypts_all_tables() {
        let dir = temp_dir("change_pw");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("OldMaster#111").unwrap();

        let conn_secret = "DbRotateSecret!77";
        let api_tok = "Bearer rotate-token-abc";
        let ai_key = "sk-rotate-ai-key-999";
        let totp_secret = "JBSWY3DPEHPK3PXPROTATE";

        let conn = vault
            .save_connection(SaveConnectionInput {
                id: None,
                name: "轮换测试库".to_string(),
                kind: ConnectionKind::Mysql,
                env: EnvironmentTag::Dev,
                host: "127.0.0.1".to_string(),
                port: 3306,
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
                secret_payload: Some(conn_secret.to_string()),
            })
            .unwrap();
        vault
            .save_http_request(SaveHttpRequestInput {
                id: None,
                folder: "默认".to_string(),
                name: "鉴权接口".to_string(),
                method: "GET".to_string(),
                url: "https://example.com".to_string(),
                headers: vec![HttpHeader {
                    key: "Authorization".to_string(),
                    value: api_tok.to_string(),
                    enabled: true,
                }],
                body: None,
            })
            .unwrap();
        vault
            .save_ai_config(SaveAiConfigInput {
                provider: AiProviderKind::Deepseek,
                base_url: "https://api.deepseek.com/v1".to_string(),
                model: "deepseek-chat".to_string(),
                temperature: 0.2,
                api_key: Some(ai_key.to_string()),
            })
            .unwrap();
        vault
            .save_totp_entry(SaveTotpInput {
                id: None,
                issuer: "AWS".to_string(),
                account: "ops@oxihelm.local".to_string(),
                secret_base32: totp_secret.to_string(),
                algorithm: TotpAlgorithm::Sha1,
                digits: 6,
                period: 30,
            })
            .unwrap();

        // 错误旧密码与相同新密码均拒绝
        assert!(matches!(
            vault.change_master_password("WrongOld", "NewMaster#222"),
            Err(OxiError::InvalidMasterPassword)
        ));
        assert!(matches!(
            vault.change_master_password("OldMaster#111", "OldMaster#111"),
            Err(OxiError::Validation(_))
        ));

        // 正常改密
        vault
            .change_master_password("OldMaster#111", "NewMaster#222")
            .unwrap();
        vault.lock().unwrap();
        assert!(matches!(
            vault.unlock("OldMaster#111"),
            Err(OxiError::InvalidMasterPassword)
        ));
        vault.unlock("NewMaster#222").unwrap();

        assert_eq!(
            vault.read_connection_secret(&conn.id).unwrap().as_deref(),
            Some(conn_secret)
        );
        assert_eq!(
            vault.list_http_requests().unwrap()[0].headers[0].value,
            api_tok
        );
        assert_eq!(
            vault.get_ai_config_with_secret().unwrap().1.as_deref(),
            Some(ai_key)
        );
        assert_eq!(
            vault.list_totp_entries_with_secret().unwrap()[0].1,
            totp_secret
        );

        let raw_db = std::fs::read(dir.join("oxihelm_vault.db")).unwrap();
        for needle in [conn_secret, api_tok, ai_key, totp_secret, "NewMaster#222"] {
            assert!(
                !raw_db.windows(needle.len()).any(|w| w == needle.as_bytes()),
                "轮换后磁盘文件中泄露敏感明文: {needle}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_audit_logs_append_scrub_and_bound() {
        let dir = temp_dir("audit");
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("AuditPass#2026").unwrap();

        vault
            .append_audit_log(
                "http",
                "prod-api",
                RiskLevel::L2Destructive,
                "curl -H Authorization:secret-abc Bearer secret-xyz password=12345 token=tk999",
                false,
                "风控拦截",
            )
            .unwrap();
        vault
            .append_audit_log(
                "sql",
                "测试库",
                RiskLevel::L1WriteChange,
                "INSERT INTO users (name) VALUES ('中文测试数据')",
                true,
                "放行执行",
            )
            .unwrap();

        // 锁定状态不可窥视审计记录
        vault.lock().unwrap();
        assert!(matches!(
            vault.list_audit_logs(10),
            Err(OxiError::VaultLocked)
        ));

        vault.unlock("AuditPass#2026").unwrap();
        let logs = vault.list_audit_logs(10).unwrap();
        assert_eq!(logs.len(), 2);
        // 倒序返回：最新写入的 sql 在第 0 条
        assert_eq!(logs[0].domain, "sql");
        assert!(logs[0].allowed);
        assert_eq!(logs[1].domain, "http");
        assert!(!logs[1].allowed);
        for leaked in ["secret-abc", "secret-xyz", "12345", "tk999"] {
            assert!(
                !logs[1].command_preview.contains(leaked),
                "审计日志未脱敏: {leaked}"
            );
        }
        assert!(logs[1].command_preview.contains("***REDACTED***"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_legacy_vault_schema_migration_adds_ssh_and_ssl_columns() {
        let dir = temp_dir("legacy_mig");
        std::fs::create_dir_all(&dir).unwrap();
        let db_file = dir.join("oxihelm_vault.db");

        // 模拟 v0.1.8 之前的老表结构（不含 ssh_tunnel_connection_id 与 ssl_mode 两列）
        {
            let raw = Connection::open(&db_file).unwrap();
            raw.execute_batch(
                "CREATE TABLE connections (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    env TEXT NOT NULL,
                    host TEXT NOT NULL,
                    port INTEGER NOT NULL,
                    username TEXT,
                    database_name TEXT,
                    color TEXT,
                    notes TEXT,
                    secret_nonce_b64 TEXT,
                    secret_ct_b64 TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );",
            )
            .unwrap();
        }

        // 新版 VaultStore 打开旧库应自动完成幂等列迁移
        let mut vault = VaultStore::open(&dir).unwrap();
        vault.initialize("LegacyPass#123").unwrap();
        let saved = vault
            .save_connection(SaveConnectionInput {
                id: None,
                name: "迁移后云库".to_string(),
                kind: ConnectionKind::Postgres,
                env: EnvironmentTag::Prod,
                host: "db.internal".to_string(),
                port: 5432,
                username: Some("postgres".to_string()),
                database: Some("app".to_string()),
                color: None,
                notes: None,
                ssh_tunnel_connection_id: Some("ssh-legacy-1".to_string()),
                ssl_mode: Some(DbSslMode::VerifyCa),
                read_only: false,
                ssl_ca_pem: None,
                ssl_cert_pem: None,
                ssl_key_pem: None,
                secret_payload: None,
            })
            .unwrap();
        assert_eq!(
            saved.ssh_tunnel_connection_id.as_deref(),
            Some("ssh-legacy-1")
        );
        assert_eq!(saved.ssl_mode, Some(DbSslMode::VerifyCa));

        let listed = vault.list_connections().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            listed[0].ssh_tunnel_connection_id.as_deref(),
            Some("ssh-legacy-1")
        );
        assert_eq!(listed[0].ssl_mode, Some(DbSslMode::VerifyCa));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
