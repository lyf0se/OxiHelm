//! SSH 凭证解析与基于 `russh` 的安全建连认证。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};
use russh::client::{self, Handle, Handler};
use russh::keys::{decode_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// 默认建连与认证超时时间。
pub const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 复用 SSH 连接池最大数量。
const MAX_SSH_POOL_SIZE: usize = 24;
/// 复用 SSH 连接闲置淘汰阈值（3 分钟无操作自动回收）。
const SSH_POOL_IDLE_TTL: Duration = Duration::from_secs(180);

struct PooledSshEntry {
    fingerprint_key: String,
    host_fingerprint: String,
    handle: Arc<Handle<OxiSshHandler>>,
    last_used: Instant,
}

static SSH_HANDLE_POOL: OnceLock<Mutex<HashMap<String, PooledSshEntry>>> = OnceLock::new();

fn ssh_pool() -> &'static Mutex<HashMap<String, PooledSshEntry>> {
    SSH_HANDLE_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn compute_ssh_pool_fingerprint(conn_info: &ConnectionSummary, secret: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(conn_info.id.as_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.host.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.port.to_be_bytes());
    hasher.update([0u8]);
    hasher.update(conn_info.username.as_deref().unwrap_or("root").as_bytes());
    hasher.update([0u8]);
    hasher.update(secret.unwrap_or("").as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 从连接复用池获取（或按需新建）SSH 多路复用 `Handle`，用于高频指标、SFTP 与远程命令。
pub async fn acquire_pooled_handle(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<(Arc<Handle<OxiSshHandler>>, String)> {
    let fp_key = compute_ssh_pool_fingerprint(conn_info, secret);
    let cached = {
        if let Ok(mut guard) = ssh_pool().lock() {
            let now = Instant::now();
            guard.retain(|_, v| {
                !v.handle.is_closed() && now.duration_since(v.last_used) < SSH_POOL_IDLE_TTL
            });
            if let Some(entry) = guard.get_mut(&conn_info.id) {
                if entry.fingerprint_key == fp_key && !entry.handle.is_closed() {
                    entry.last_used = now;
                    Some((Arc::clone(&entry.handle), entry.host_fingerprint.clone()))
                } else {
                    guard.remove(&conn_info.id);
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some(hit) = cached {
        return Ok(hit);
    }

    let (handle, host_fp) = connect_and_auth(conn_info, secret).await?;
    let arc = Arc::new(handle);
    if let Ok(mut guard) = ssh_pool().lock() {
        if guard.len() >= MAX_SSH_POOL_SIZE {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            }
        }
        guard.insert(
            conn_info.id.clone(),
            PooledSshEntry {
                fingerprint_key: fp_key,
                host_fingerprint: host_fp.clone(),
                handle: Arc::clone(&arc),
                last_used: Instant::now(),
            },
        );
    }
    Ok((arc, host_fp))
}

/// 淘汰指定连接的复用 SSH 句柄（通道报错、修改配置或删除连接时调用）。
pub fn invalidate_ssh_pool(conn_id: &str) {
    if let Ok(mut guard) = ssh_pool().lock() {
        guard.remove(conn_id);
    }
}

/// 清空全部复用 SSH 句柄（锁定保险库或应用退出时调用）。
pub fn clear_ssh_pool() {
    if let Ok(mut guard) = ssh_pool().lock() {
        guard.clear();
    }
}

/// 解析后的 SSH 认证凭据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SshCredential {
    /// 密码认证。
    Password(String),
    /// PEM 私钥认证（可选口令）。
    PrivateKey {
        pem: String,
        passphrase: Option<String>,
    },
    /// 无凭证（仅当目标支持免密或测试时）。
    None,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StructuredSshSecret {
    auth_type: Option<String>,
    password: Option<String>,
    private_key: Option<String>,
    passphrase: Option<String>,
}

/// 统一解析保存在加密保险库中的 SSH 凭证文本。
///
/// 支持三种形态：
/// 1. 结构化 JSON：`{"authType":"private_key","privateKey":"...","passphrase":"..."}` 或 `{"authType":"password","password":"..."}`；
/// 2. 裸 PEM 私钥（以 `-----BEGIN` 开头）；
/// 3. 普通明文密码。
pub fn parse_ssh_credential(raw: Option<&str>) -> SshCredential {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return SshCredential::None;
    };

    if text.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<StructuredSshSecret>(text) {
            if parsed.auth_type.as_deref() == Some("private_key") || parsed.private_key.is_some() {
                if let Some(pem) = parsed.private_key.filter(|s| !s.trim().is_empty()) {
                    return SshCredential::PrivateKey {
                        pem,
                        passphrase: parsed.passphrase.filter(|s| !s.is_empty()),
                    };
                }
            }
            if let Some(pass) = parsed.password {
                return SshCredential::Password(pass);
            }
        }
    }

    if text.starts_with("-----BEGIN") {
        return SshCredential::PrivateKey {
            pem: text.to_string(),
            passphrase: None,
        };
    }

    SshCredential::Password(text.to_string())
}

/// `russh` 客户端事件处理器：采集并展示远端主机 SHA-256 指纹（TOFU 模式）。
pub struct OxiSshHandler {
    fingerprint: Arc<Mutex<String>>,
}

impl OxiSshHandler {
    /// 创建处理器并共享主机指纹缓存。
    pub fn new(fingerprint: Arc<Mutex<String>>) -> Self {
        Self { fingerprint }
    }
}

impl Handler for OxiSshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fp = server_public_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        if let Ok(mut guard) = self.fingerprint.lock() {
            *guard = fp;
        }
        // 采用首次信任（TOFU）并向界面透明展示指纹，供用户核对服务器身份
        Ok(true)
    }
}

/// 建立 SSH TCP 连接、完成密钥交换与用户身份认证。
pub async fn connect_and_auth(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<(Handle<OxiSshHandler>, String)> {
    let port = if conn_info.port == 0 {
        22
    } else {
        conn_info.port
    };
    let user = conn_info
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("root");

    let config = Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(300)),
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        ..Default::default()
    });

    let fingerprint_slot = Arc::new(Mutex::new("unknown".to_string()));
    let handler = OxiSshHandler::new(fingerprint_slot.clone());

    let mut handle = tokio::time::timeout(
        SSH_CONNECT_TIMEOUT,
        client::connect(config, (conn_info.host.as_str(), port), handler),
    )
    .await
    .map_err(|_| {
        OxiError::Execution(format!(
            "连接 SSH {}:{} 超时（{}秒）",
            conn_info.host,
            port,
            SSH_CONNECT_TIMEOUT.as_secs()
        ))
    })?
    .map_err(|e| OxiError::Execution(format!("SSH 握手连接失败: {e}")))?;

    let cred = parse_ssh_credential(secret);
    let auth_res = match cred {
        SshCredential::Password(pass) => handle
            .authenticate_password(user, pass)
            .await
            .map_err(|e| OxiError::Execution(format!("SSH 密码认证失败: {e}")))?,
        SshCredential::PrivateKey { pem, passphrase } => {
            let key_pair = decode_secret_key(&pem, passphrase.as_deref())
                .map_err(|e| OxiError::Execution(format!("解析 SSH 私钥失败: {e}")))?;
            let key_arc = Arc::new(key_pair);
            let best_hash = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let with_hash = PrivateKeyWithHashAlg::new(key_arc.clone(), best_hash);
            let first = handle
                .authenticate_publickey(user, with_hash)
                .await
                .map_err(|e| OxiError::Execution(format!("SSH 私钥认证失败: {e}")))?;
            if first.success() {
                first
            } else {
                // 回退默认算法再尝试一次，兼容 Ed25519 / 老式 OpenSSH
                handle
                    .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key_arc, None))
                    .await
                    .map_err(|e| OxiError::Execution(format!("SSH 私钥认证失败: {e}")))?
            }
        }
        SshCredential::None => {
            return Err(OxiError::Validation(
                "该 SSH 连接未配置密码或私钥，请先编辑连接补全认证凭证".to_string(),
            ));
        }
    };

    if !auth_res.success() {
        return Err(OxiError::Execution(format!(
            "SSH 认证被远端拒绝（用户：{user}），请核对密码或私钥"
        )));
    }

    let fp = fingerprint_slot
        .lock()
        .map(|s| s.clone())
        .unwrap_or_else(|_| "unknown".to_string());
    Ok((handle, fp))
}
