//! 离线开发辅助工具集：JWT 解码、多算法哈希、安全密码/UUID 生成与 TCP 端口探测。

use std::time::{Duration, Instant};

use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::{DateTime, Utc};
use oxihelm_types::{
    HashDigestResult, JwtDecodeResult, OxiError, OxiResult, PasswordGenOptions, TcpProbeResult,
};
use rand::rngs::OsRng;
use rand::Rng;
use serde_json::Value as JsonValue;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};
use tokio::net::{lookup_host, TcpStream};
use uuid::Uuid;

/// 离线解码 JWT（支持自动剥离 `Bearer ` 前缀，仅解析结构与有效期）。
pub fn decode_jwt(token: &str) -> OxiResult<JwtDecodeResult> {
    let trimmed = token.trim();
    let raw = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
        .unwrap_or(trimmed)
        .trim();

    let parts: Vec<&str> = raw.split('.').collect();
    if parts.len() != 3 {
        return Err(OxiError::Validation(
            "JWT 格式无效：必须包含由 `.` 分隔的 Header、Payload 与 Signature 三段".to_string(),
        ));
    }

    let header_bytes = decode_b64_url(parts[0])
        .map_err(|e| OxiError::Validation(format!("JWT Header 解码失败: {e}")))?;
    let payload_bytes = decode_b64_url(parts[1])
        .map_err(|e| OxiError::Validation(format!("JWT Payload 解码失败: {e}")))?;

    let header: JsonValue = serde_json::from_slice(&header_bytes)
        .map_err(|e| OxiError::Validation(format!("JWT Header 不是合法 JSON: {e}")))?;
    let payload: JsonValue = serde_json::from_slice(&payload_bytes)
        .map_err(|e| OxiError::Validation(format!("JWT Payload 不是合法 JSON: {e}")))?;

    let algorithm = header
        .get("alg")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let issued_at = payload
        .get("iat")
        .and_then(|v| v.as_i64())
        .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0))
        .map(|dt| dt.to_rfc3339());

    let exp_ts = payload.get("exp").and_then(|v| v.as_i64());
    let (expires_at, expired, remaining_hint) = if let Some(ts) = exp_ts {
        let exp_dt = DateTime::<Utc>::from_timestamp(ts, 0);
        let now_ts = Utc::now().timestamp();
        let diff = ts - now_ts;
        let is_expired = diff <= 0;
        let hint = if is_expired {
            format!("已过期 {}", format_duration_zh(diff.unsigned_abs()))
        } else {
            format!("剩余有效 {}", format_duration_zh(diff as u64))
        };
        (
            exp_dt.map(|dt| dt.to_rfc3339()),
            Some(is_expired),
            Some(hint),
        )
    } else {
        (None, None, None)
    };

    Ok(JwtDecodeResult {
        header,
        payload,
        signature_b64: parts[2].to_string(),
        algorithm,
        issued_at,
        expires_at,
        expired,
        remaining_hint,
    })
}

/// 计算输入 UTF-8 文本的 SHA-1、SHA-256、SHA-384 与 SHA-512 小写十六进制摘要。
pub fn compute_hashes(text: &str) -> HashDigestResult {
    let bytes = text.as_bytes();
    let h1 = Sha1::digest(bytes);
    let h256 = Sha256::digest(bytes);
    let h384 = Sha384::digest(bytes);
    let h512 = Sha512::digest(bytes);

    HashDigestResult {
        sha1: to_hex_lower(&h1),
        sha256: to_hex_lower(&h256),
        sha384: to_hex_lower(&h384),
        sha512: to_hex_lower(&h512),
        byte_len: bytes.len(),
    }
}

/// 基于操作系统密码学随机源 `OsRng` 生成高强度随机密码。
pub fn generate_passwords(opts: &PasswordGenOptions) -> OxiResult<Vec<String>> {
    let length = opts.length.clamp(6, 128);
    let count = opts.count.clamp(1, 20);

    let mut pools: Vec<&[u8]> = Vec::new();
    if opts.uppercase {
        pools.push(b"ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    }
    if opts.lowercase {
        pools.push(b"abcdefghijklmnopqrstuvwxyz");
    }
    if opts.digits {
        pools.push(b"0123456789");
    }
    if opts.symbols {
        pools.push(b"!@#$%^&*()-_=+[]{}|;:,.<>?");
    }

    if pools.is_empty() {
        return Err(OxiError::Validation(
            "请至少勾选一种密码字符集（大写/小写/数字/符号）".to_string(),
        ));
    }

    let combined: Vec<u8> = pools.iter().flat_map(|p| p.iter().copied()).collect();
    let mut rng = OsRng;
    let mut results = Vec::with_capacity(count);

    for _ in 0..count {
        let mut chars = Vec::with_capacity(length);
        // 确保每种已勾选字符集至少出现 1 次
        for pool in &pools {
            if chars.len() < length {
                chars.push(pool[rng.gen_range(0..pool.len())] as char);
            }
        }
        while chars.len() < length {
            chars.push(combined[rng.gen_range(0..combined.len())] as char);
        }
        // Fisher-Yates 安全洗牌
        for i in (1..chars.len()).rev() {
            let j = rng.gen_range(0..=i);
            chars.swap(i, j);
        }
        results.push(chars.into_iter().collect());
    }

    Ok(results)
}

/// 批量生成 UUID v4。
pub fn generate_uuids(count: usize) -> Vec<String> {
    let n = count.clamp(1, 20);
    (0..n).map(|_| Uuid::new_v4().to_string()).collect()
}

/// 异步执行 DNS 解析与 TCP 端口连通性探测。
pub async fn probe_tcp(host: &str, port: u16, timeout_ms: u64) -> OxiResult<TcpProbeResult> {
    let clean_host = host.trim();
    if clean_host.is_empty() {
        return Err(OxiError::Validation("目标主机地址不能为空".to_string()));
    }
    if port == 0 {
        return Err(OxiError::Validation("目标端口必须大于 0".to_string()));
    }
    let effective_timeout = Duration::from_millis(if timeout_ms == 0 {
        3000
    } else {
        timeout_ms.clamp(200, 15_000)
    });

    let start = Instant::now();
    let addrs: Vec<_> =
        match tokio::time::timeout(effective_timeout, lookup_host((clean_host, port))).await {
            Ok(Ok(iter)) => iter.collect(),
            Ok(Err(e)) => {
                return Ok(TcpProbeResult {
                    host: clean_host.to_string(),
                    port,
                    reachable: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    resolved_ips: vec![],
                    message: format!("DNS 解析失败：{e}"),
                });
            }
            Err(_) => {
                return Ok(TcpProbeResult {
                    host: clean_host.to_string(),
                    port,
                    reachable: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    resolved_ips: vec![],
                    message: format!("DNS 解析超时（{}ms）", effective_timeout.as_millis()),
                });
            }
        };

    let resolved_ips: Vec<String> = addrs.iter().map(|a| a.ip().to_string()).collect();
    if addrs.is_empty() {
        return Ok(TcpProbeResult {
            host: clean_host.to_string(),
            port,
            reachable: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            resolved_ips,
            message: "未解析到任何可用 IP 地址".to_string(),
        });
    }

    let target = addrs[0];
    match tokio::time::timeout(effective_timeout, TcpStream::connect(target)).await {
        Ok(Ok(_stream)) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(TcpProbeResult {
                host: clean_host.to_string(),
                port,
                reachable: true,
                elapsed_ms,
                resolved_ips,
                message: format!("端口可达（{target}），握手耗时 {elapsed_ms} ms"),
            })
        }
        Ok(Err(e)) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(TcpProbeResult {
                host: clean_host.to_string(),
                port,
                reachable: false,
                elapsed_ms,
                resolved_ips,
                message: format!("连接被拒绝或不可达（{target}）：{e}"),
            })
        }
        Err(_) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            Ok(TcpProbeResult {
                host: clean_host.to_string(),
                port,
                reachable: false,
                elapsed_ms,
                resolved_ips,
                message: format!("连接超时（{}ms）：{target}", effective_timeout.as_millis()),
            })
        }
    }
}

fn decode_b64_url(seg: &str) -> Result<Vec<u8>, base64::DecodeError> {
    URL_SAFE_NO_PAD
        .decode(seg.trim_end_matches('='))
        .or_else(|_| URL_SAFE.decode(seg))
}

fn to_hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn format_duration_zh(secs: u64) -> String {
    if secs < 60 {
        format!("{secs} 秒")
    } else if secs < 3600 {
        format!("{} 分钟 {} 秒", secs / 60, secs % 60)
    } else if secs < 86_400 {
        format!("{} 小时 {} 分钟", secs / 3600, (secs % 3600) / 60)
    } else {
        format!("{} 天 {} 小时", secs / 86_400, (secs % 86_400) / 3600)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::net::TcpListener;

    #[test]
    fn test_decode_jwt_valid_and_expired() {
        let now = Utc::now().timestamp();
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
        let valid_payload = URL_SAFE_NO_PAD
            .encode(json!({"sub": "oxihelm", "iat": now - 60, "exp": now + 3600}).to_string());
        let token = format!("Bearer {header}.{valid_payload}.sig_demo");
        let res = decode_jwt(&token).unwrap();
        assert_eq!(res.algorithm.as_deref(), Some("HS256"));
        assert_eq!(res.expired, Some(false));
        assert_eq!(
            res.payload.get("sub").and_then(|v| v.as_str()),
            Some("oxihelm")
        );
        assert!(res.remaining_hint.unwrap().contains("剩余有效"));

        let exp_payload =
            URL_SAFE_NO_PAD.encode(json!({"sub": "old", "exp": now - 120}).to_string());
        let exp_res = decode_jwt(&format!("{header}.{exp_payload}.sig")).unwrap();
        assert_eq!(exp_res.expired, Some(true));
        assert!(exp_res.remaining_hint.unwrap().contains("已过期"));
    }

    #[test]
    fn test_compute_hashes_known_vector() {
        let digest = compute_hashes("hello");
        assert_eq!(digest.byte_len, 5);
        assert_eq!(digest.sha1, "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d");
        assert_eq!(
            digest.sha256,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(digest.sha384.len(), 96);
        assert_eq!(digest.sha512.len(), 128);
    }

    #[test]
    fn test_generate_passwords_and_uuids() {
        let pwds = generate_passwords(&PasswordGenOptions {
            length: 16,
            count: 5,
            uppercase: true,
            lowercase: true,
            digits: true,
            symbols: true,
        })
        .unwrap();
        assert_eq!(pwds.len(), 5);
        for p in pwds {
            assert_eq!(p.len(), 16);
            assert!(p.chars().any(|c| c.is_ascii_uppercase()));
            assert!(p.chars().any(|c| c.is_ascii_lowercase()));
            assert!(p.chars().any(|c| c.is_ascii_digit()));
            assert!(p.chars().any(|c| !c.is_ascii_alphanumeric()));
        }

        assert!(generate_passwords(&PasswordGenOptions {
            length: 12,
            count: 1,
            uppercase: false,
            lowercase: false,
            digits: false,
            symbols: false,
        })
        .is_err());

        let ids = generate_uuids(3);
        assert_eq!(ids.len(), 3);
        assert!(Uuid::parse_str(&ids[0]).is_ok());
    }

    #[tokio::test]
    async fn test_probe_tcp_reachable_and_unreachable() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let ok = probe_tcp("127.0.0.1", port, 2000).await.unwrap();
        assert!(ok.reachable);
        assert!(!ok.resolved_ips.is_empty());

        drop(listener);
        let closed = probe_tcp("127.0.0.1", port, 1000).await.unwrap();
        assert!(!closed.reachable);
    }
}
