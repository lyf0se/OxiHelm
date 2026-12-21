//! RFC 4648 Base32 解码、RFC 6238 TOTP 动态口令生成与 `otpauth://` URI 解析。

use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit, Mac};
use oxihelm_types::{OxiError, OxiResult, ParsedOtpAuthUri, TotpAlgorithm, TotpEphemeralResult};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use url::Url;

/// 解码 RFC 4648 Base32 字符串（自动忽略空格、连字符、大小写及末尾 `=` 填充）。
pub fn decode_base32(input: &str) -> OxiResult<Vec<u8>> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !matches!(b, b' ' | b'-' | b'\t' | b'\r' | b'\n' | b'='))
        .map(|b| b.to_ascii_uppercase())
        .collect();

    if cleaned.is_empty() {
        return Err(OxiError::Validation("Base32 密钥不能为空".to_string()));
    }

    let mut out = Vec::with_capacity((cleaned.len() * 5) / 8);
    let mut buffer: u32 = 0;
    let mut bits_left: u8 = 0;

    for b in cleaned {
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'2'..=b'7' => (b - b'2' + 26) as u32,
            other => {
                return Err(OxiError::Validation(format!(
                    "Base32 密钥包含非法字符 `{}`（仅允许 A-Z 与 2-7）",
                    other as char
                )));
            }
        };

        buffer = (buffer << 5) | val;
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            out.push((buffer >> bits_left) as u8);
            buffer &= (1u32 << bits_left) - 1;
        }
    }

    if out.is_empty() {
        return Err(OxiError::Validation("Base32 密钥长度不足".to_string()));
    }
    Ok(out)
}

/// 基于指定 Unix 秒数计算 RFC 6238 TOTP 动态口令及当前窗口剩余秒数。
pub fn generate_totp_at(
    secret_base32: &str,
    algorithm: TotpAlgorithm,
    digits: u8,
    period: u64,
    unix_secs: u64,
) -> OxiResult<(String, u64)> {
    if !matches!(digits, 6 | 8) {
        return Err(OxiError::Validation(
            "动态口令位数仅支持 6 或 8".to_string(),
        ));
    }
    if !(15..=120).contains(&period) {
        return Err(OxiError::Validation(
            "刷新周期需在 15 至 120 秒之间".to_string(),
        ));
    }

    let key = decode_base32(secret_base32)?;
    let counter = unix_secs / period;
    let counter_bytes = counter.to_be_bytes();

    let digest = match algorithm {
        TotpAlgorithm::Sha1 => {
            let mut mac = Hmac::<Sha1>::new_from_slice(&key)
                .map_err(|e| OxiError::Crypto(format!("初始化 HMAC-SHA1 失败: {e}")))?;
            mac.update(&counter_bytes);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha256 => {
            let mut mac = Hmac::<Sha256>::new_from_slice(&key)
                .map_err(|e| OxiError::Crypto(format!("初始化 HMAC-SHA256 失败: {e}")))?;
            mac.update(&counter_bytes);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha512 => {
            let mut mac = Hmac::<Sha512>::new_from_slice(&key)
                .map_err(|e| OxiError::Crypto(format!("初始化 HMAC-SHA512 失败: {e}")))?;
            mac.update(&counter_bytes);
            mac.finalize().into_bytes().to_vec()
        }
    };

    // RFC 4226 动态截断
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);
    let modulo = 10u32.pow(digits as u32);
    let code = format!("{:0width$}", binary % modulo, width = digits as usize);
    let remaining = period - (unix_secs % period);
    Ok((code, remaining))
}

/// 基于当前系统时间计算 TOTP 动态口令及剩余秒数。
pub fn generate_totp_now(
    secret_base32: &str,
    algorithm: TotpAlgorithm,
    digits: u8,
    period: u64,
) -> OxiResult<(String, u64)> {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| OxiError::Execution(format!("读取系统时间失败: {e}")))?
        .as_secs();
    generate_totp_at(secret_base32, algorithm, digits, period, now_secs)
}

/// 解析标准 `otpauth://totp/...` URI。
pub fn parse_otpauth_uri(uri: &str) -> OxiResult<ParsedOtpAuthUri> {
    let trimmed = uri.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|e| OxiError::Validation(format!("无效的 otpauth URI: {e}")))?;
    if parsed.scheme() != "otpauth" {
        return Err(OxiError::Validation(
            "URI 协议必须以 otpauth:// 开头".to_string(),
        ));
    }
    if parsed.host_str() != Some("totp") {
        return Err(OxiError::Validation(
            "目前仅支持 otpauth://totp/ 类型动态口令".to_string(),
        ));
    }

    let raw_label = percent_decode(parsed.path().trim_start_matches('/'));
    let (label_issuer, label_account) = if let Some((iss, acc)) = raw_label.split_once(':') {
        (iss.trim().to_string(), acc.trim().to_string())
    } else {
        (String::new(), raw_label.trim().to_string())
    };

    let mut secret = String::new();
    let mut query_issuer = String::new();
    let mut algorithm = TotpAlgorithm::Sha1;
    let mut digits: u8 = 6;
    let mut period: u64 = 30;

    for (k, v) in parsed.query_pairs() {
        match k.to_ascii_lowercase().as_str() {
            "secret" => secret = v.trim().replace(' ', "").to_ascii_uppercase(),
            "issuer" => query_issuer = v.trim().to_string(),
            "algorithm" => {
                algorithm = match v.trim().to_ascii_uppercase().as_str() {
                    "SHA1" => TotpAlgorithm::Sha1,
                    "SHA256" => TotpAlgorithm::Sha256,
                    "SHA512" => TotpAlgorithm::Sha512,
                    other => {
                        return Err(OxiError::Validation(format!("不支持的 TOTP 算法: {other}")));
                    }
                };
            }
            "digits" => {
                digits = v
                    .trim()
                    .parse::<u8>()
                    .map_err(|_| OxiError::Validation("digits 参数必须是数字".to_string()))?;
                if !matches!(digits, 6 | 8) {
                    return Err(OxiError::Validation("digits 仅支持 6 或 8".to_string()));
                }
            }
            "period" => {
                period = v
                    .trim()
                    .parse::<u64>()
                    .map_err(|_| OxiError::Validation("period 参数必须是数字".to_string()))?;
                if !(15..=120).contains(&period) {
                    return Err(OxiError::Validation(
                        "period 需在 15 至 120 秒之间".to_string(),
                    ));
                }
            }
            _ => {}
        }
    }

    // 校验 secret 合法性
    decode_base32(&secret)?;

    let issuer = if !query_issuer.is_empty() {
        query_issuer
    } else if !label_issuer.is_empty() {
        label_issuer
    } else {
        "未命名服务".to_string()
    };
    let account = if !label_account.is_empty() {
        label_account
    } else {
        "default".to_string()
    };

    Ok(ParsedOtpAuthUri {
        issuer,
        account,
        secret_base32: secret,
        algorithm,
        digits,
        period,
    })
}

/// 基于 Base32 密钥或 `otpauth://totp/...` URI 仅在内存中计算临时动态口令（不写入保险库）。
pub fn compute_totp_ephemeral(raw_input: &str) -> OxiResult<TotpEphemeralResult> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation(
            "请输入 Base32 密钥或 otpauth://totp/... 链接".to_string(),
        ));
    }

    let parsed = if trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        parse_otpauth_uri(trimmed)?
    } else {
        // 先校验合法性，再清洗成紧凑大写 Base32 字符串
        decode_base32(trimmed)?;
        let cleaned: String = trimmed
            .chars()
            .filter(|c| !matches!(c, ' ' | '-' | '\t' | '\r' | '\n' | '='))
            .map(|c| c.to_ascii_uppercase())
            .collect();
        ParsedOtpAuthUri {
            issuer: "OxiHelm".to_string(),
            account: "temporary".to_string(),
            secret_base32: cleaned,
            algorithm: TotpAlgorithm::Sha1,
            digits: 6,
            period: 30,
        }
    };

    let (code, remaining_secs) = generate_totp_now(
        &parsed.secret_base32,
        parsed.algorithm,
        parsed.digits,
        parsed.period,
    )?;

    let algo_upper = match parsed.algorithm {
        TotpAlgorithm::Sha1 => "SHA1",
        TotpAlgorithm::Sha256 => "SHA256",
        TotpAlgorithm::Sha512 => "SHA512",
    };
    let enc_issuer = encode_uri_component(&parsed.issuer);
    let enc_account = encode_uri_component(&parsed.account);
    let otpauth_uri = format!(
        "otpauth://totp/{enc_issuer}:{enc_account}?secret={}&issuer={enc_issuer}&algorithm={algo_upper}&digits={}&period={}",
        parsed.secret_base32, parsed.digits, parsed.period
    );

    Ok(TotpEphemeralResult {
        secret_base32: parsed.secret_base32,
        issuer: parsed.issuer,
        account: parsed.account,
        algorithm: parsed.algorithm,
        digits: parsed.digits,
        period: parsed.period,
        code,
        remaining_secs,
        otpauth_uri,
    })
}

fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 6238 Appendix B 官方测试向量（SHA-1 / SHA-256 / SHA-512）。
    #[test]
    fn test_rfc6238_official_vectors() {
        // 20 字节 ASCII "12345678901234567890"
        let sha1_secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        let (code, rem) = generate_totp_at(sha1_secret, TotpAlgorithm::Sha1, 8, 30, 59).unwrap();
        assert_eq!(code, "94287082");
        assert_eq!(rem, 1);

        // 32 字节 SHA-256 官方密钥：Base32 编码 "12345678901234567890123456789012"
        let sha256_secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
        let (code256, _) =
            generate_totp_at(sha256_secret, TotpAlgorithm::Sha256, 8, 30, 59).unwrap();
        assert_eq!(code256, "46119246");

        // 64 字节 SHA-512 官方密钥：Base32 编码 "1234567890123456789012345678901234567890123456789012345678901234"
        let sha512_secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA";
        let (code512, _) =
            generate_totp_at(sha512_secret, TotpAlgorithm::Sha512, 8, 30, 59).unwrap();
        assert_eq!(code512, "90693936");
    }

    #[test]
    fn test_decode_base32_and_otpauth_uri() {
        assert_eq!(
            decode_base32("gezd-gnbv gy3t qojq=").unwrap(),
            b"1234567890"
        );
        assert!(decode_base32("INVALID1890").is_err());

        let uri = "otpauth://totp/GitHub:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&algorithm=SHA256&digits=8&period=60";
        let parsed = parse_otpauth_uri(uri).unwrap();
        assert_eq!(parsed.issuer, "GitHub");
        assert_eq!(parsed.account, "alice@example.com");
        assert_eq!(parsed.secret_base32, "JBSWY3DPEHPK3PXP");
        assert_eq!(parsed.algorithm, TotpAlgorithm::Sha256);
        assert_eq!(parsed.digits, 8);
        assert_eq!(parsed.period, 60);
    }

    #[test]
    fn test_compute_totp_ephemeral() {
        let from_secret = compute_totp_ephemeral("jbsw y3dp ehpk 3pxp").unwrap();
        assert_eq!(from_secret.secret_base32, "JBSWY3DPEHPK3PXP");
        assert_eq!(from_secret.code.len(), 6);
        assert!(from_secret.remaining_secs >= 1 && from_secret.remaining_secs <= 30);
        assert!(from_secret
            .otpauth_uri
            .starts_with("otpauth://totp/OxiHelm:temporary?secret=JBSWY3DPEHPK3PXP"));

        let from_uri = compute_totp_ephemeral(
            "otpauth://totp/GitHub:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&digits=8&period=60",
        )
        .unwrap();
        assert_eq!(from_uri.issuer, "GitHub");
        assert_eq!(from_uri.code.len(), 8);
        assert!(from_uri.otpauth_uri.contains("digits=8"));

        assert!(compute_totp_ephemeral("").is_err());
        assert!(compute_totp_ephemeral("INVALID189").is_err());
    }
}
