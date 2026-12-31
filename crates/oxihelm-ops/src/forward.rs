//! 基于纯 Rust `russh` 的数据库/缓存 SSH 跳板机本地端口转发池。
//!
//! 工作机制：
//! - 复用 `auth::acquire_pooled_handle` 管理跳板机 SSH 会话；
//! - 按 `(ssh_conn_id, target_host, target_port)` 在 `127.0.0.1:0` 动态绑定本地回环监听端口；
//! - 每个连入的数据库驱动连接通过 SSH `direct-tcpip` 通道全双工透传至内网目标端口；
//! - 保险库锁定、跳板机配置变更/删除或应用退出时自动 `abort` 监听任务并释放端口。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::auth::{acquire_pooled_handle, invalidate_ssh_pool};

/// 最大并发维护的本地端口转发条目数。
const MAX_FORWARDS: usize = 32;
/// 闲置转发回收阈值（10 分钟未访问在下次申请时清理）。
const FORWARD_IDLE_TTL: Duration = Duration::from_secs(600);

struct ActiveForward {
    ssh_conn_id: String,
    fingerprint: String,
    local_port: u16,
    last_used: Instant,
    task: JoinHandle<()>,
}

static FORWARD_POOL: OnceLock<Mutex<HashMap<String, ActiveForward>>> = OnceLock::new();

fn forward_map() -> &'static Mutex<HashMap<String, ActiveForward>> {
    FORWARD_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 计算 SSH 跳板机配置与目标地址的不可逆指纹（配置变更自动淘汰重建）。
pub(crate) fn compute_forward_fingerprint(
    ssh_conn: &ConnectionSummary,
    ssh_secret: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ssh_conn.id.as_bytes());
    hasher.update([0u8]);
    hasher.update(ssh_conn.host.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(ssh_conn.port.to_be_bytes());
    hasher.update([0u8]);
    hasher.update(ssh_conn.username.as_deref().unwrap_or("root").as_bytes());
    hasher.update([0u8]);
    hasher.update(ssh_secret.unwrap_or("").as_bytes());
    hasher.update([0u8]);
    hasher.update(target_host.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(target_port.to_be_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 获取（或按需创建）指向 `target_host:target_port` 的本地回环 SSH 转发端口。
pub async fn acquire_local_forward(
    ssh_conn: &ConnectionSummary,
    ssh_secret: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> OxiResult<u16> {
    let clean_target_host = target_host.trim();
    if clean_target_host.is_empty() {
        return Err(OxiError::Validation(
            "目标数据库主机地址不能为空".to_string(),
        ));
    }
    if target_port == 0 {
        return Err(OxiError::Validation("目标数据库端口号无效".to_string()));
    }

    let cache_key = format!("{}::{}:{}", ssh_conn.id, clean_target_host, target_port);
    let fp = compute_forward_fingerprint(ssh_conn, ssh_secret, clean_target_host, target_port);

    // 1. 尝试命中活跃缓存
    {
        let mut guard = forward_map()
            .lock()
            .map_err(|_| OxiError::Execution("SSH 端口转发池锁异常".to_string()))?;
        let now = Instant::now();
        let expired: Vec<String> = guard
            .iter()
            .filter(|(_, v)| {
                v.task.is_finished() || now.duration_since(v.last_used) >= FORWARD_IDLE_TTL
            })
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            if let Some(old) = guard.remove(&k) {
                old.task.abort();
            }
        }

        if let Some(entry) = guard.get_mut(&cache_key) {
            if entry.fingerprint == fp && !entry.task.is_finished() {
                entry.last_used = now;
                return Ok(entry.local_port);
            }
            if let Some(old) = guard.remove(&cache_key) {
                old.task.abort();
            }
        }
    }

    // 2. 先验证跳板机 SSH 连通性与认证，避免静默绑定死端口
    let _ = acquire_pooled_handle(ssh_conn, ssh_secret).await?;

    // 3. 在本地回环地址动态申请空闲端口
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| OxiError::Execution(format!("绑定本地 SSH 转发端口失败: {e}")))?;
    let local_port = listener
        .local_addr()
        .map_err(|e| OxiError::Execution(format!("获取本地 SSH 转发端口失败: {e}")))?
        .port();

    let ssh_conn_owned = ssh_conn.clone();
    let ssh_secret_owned = ssh_secret.map(str::to_string);
    let target_host_owned = clean_target_host.to_string();

    let task = tokio::spawn(async move {
        loop {
            let Ok((mut tcp_stream, peer_addr)) = listener.accept().await else {
                break;
            };
            let _ = tcp_stream.set_nodelay(true);
            let conn_clone = ssh_conn_owned.clone();
            let secret_clone = ssh_secret_owned.clone();
            let host_clone = target_host_owned.clone();
            let peer_port = peer_addr.port() as u32;

            tokio::spawn(async move {
                let mut opened = None;
                // 首次复用池化句柄，若通道打开失败则主动刷新句柄并重试一次
                for attempt in 0..2 {
                    let Ok((handle, _)) =
                        acquire_pooled_handle(&conn_clone, secret_clone.as_deref()).await
                    else {
                        break;
                    };
                    match handle
                        .channel_open_direct_tcpip(
                            host_clone.as_str(),
                            target_port as u32,
                            "127.0.0.1",
                            peer_port,
                        )
                        .await
                    {
                        Ok(ch) => {
                            opened = Some(ch);
                            break;
                        }
                        Err(_) if attempt == 0 => {
                            invalidate_ssh_pool(&conn_clone.id);
                        }
                        Err(_) => break,
                    }
                }

                if let Some(channel) = opened {
                    let mut ch_stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp_stream, &mut ch_stream).await;
                }
            });
        }
    });

    // 4. 注册进转发池（超限时淘汰最久未使用项）
    if let Ok(mut guard) = forward_map().lock() {
        if guard.len() >= MAX_FORWARDS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            {
                if let Some(evicted) = guard.remove(&oldest_key) {
                    evicted.task.abort();
                }
            }
        }
        if let Some(prev) = guard.insert(
            cache_key,
            ActiveForward {
                ssh_conn_id: ssh_conn.id.clone(),
                fingerprint: fp,
                local_port,
                last_used: Instant::now(),
                task,
            },
        ) {
            prev.task.abort();
        }
    }

    Ok(local_port)
}

/// 回收指定 SSH 跳板机关联的全部本地转发监听任务（修改或删除跳板机时调用）。
pub fn invalidate_forward_for_ssh(ssh_conn_id: &str) {
    if let Ok(mut guard) = forward_map().lock() {
        let keys: Vec<String> = guard
            .iter()
            .filter(|(_, v)| v.ssh_conn_id == ssh_conn_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            if let Some(removed) = guard.remove(&k) {
                removed.task.abort();
            }
        }
    }
}

/// 清空并终止全部 SSH 本地端口转发任务（锁定保险库或应用退出时调用）。
pub fn clear_all_forwards() {
    if let Ok(mut guard) = forward_map().lock() {
        for (_, entry) in guard.drain() {
            entry.task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn sample_ssh(host: &str) -> ConnectionSummary {
        ConnectionSummary {
            id: "ssh-1".to_string(),
            name: "跳板机".to_string(),
            kind: ConnectionKind::Ssh,
            env: EnvironmentTag::Dev,
            host: host.to_string(),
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
            has_secret: true,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn test_forward_fingerprint_changes_on_ssh_or_target() {
        let s1 = sample_ssh("10.0.0.1");
        let s2 = sample_ssh("10.0.0.2");
        let f1 = compute_forward_fingerprint(&s1, Some("sec1"), "127.0.0.1", 3306);
        let f2 = compute_forward_fingerprint(&s2, Some("sec1"), "127.0.0.1", 3306);
        let f3 = compute_forward_fingerprint(&s1, Some("sec2"), "127.0.0.1", 3306);
        let f4 = compute_forward_fingerprint(&s1, Some("sec1"), "127.0.0.1", 5432);
        assert_ne!(f1, f2);
        assert_ne!(f1, f3);
        assert_ne!(f1, f4);
        assert!(!f1.contains("sec1"));
    }
}
