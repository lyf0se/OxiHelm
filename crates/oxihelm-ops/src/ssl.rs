//! SSL/TLS 证书检测与远端 Let's Encrypt 证书管理引擎。
//!
//! - 公网域名实时检测：使用 `tokio-rustls`（ring 后端）仅做 TLS 握手提取端实体证书 DER，
//!   由内置轻量 ASN.1 DER 解析器读取有效期、Subject、Issuer 与 SAN 域名。
//! - 远端证书管理：复用 SSH 扫描 `/etc/letsencrypt/live` 与 `/etc/nginx/ssl`，
//!   并支持调用远端 `certbot` 申请或续期证书。

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, TimeZone, Utc};
use oxihelm_types::{
    ConnectionSummary, IssueSslCertInput, IssueSslCertResult, OxiError, OxiResult, SslCertInfo,
};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::session;

/// 专用于只读检测证书元数据的校验器：记录服务器出示的证书链并放行握手（不传输任何业务数据）。
#[derive(Debug)]
struct CertCaptureVerifier;

impl ServerCertVerifier for CertCaptureVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        // 项目显式选用 ring 后端以避免在 Windows 构建时引入 aws-lc-rs 与 CMake 依赖
        #[allow(deprecated)]
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// 校验证书域名输入合法性。
pub fn validate_cert_domain(raw: &str) -> OxiResult<String> {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("https://") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix("http://") {
        s = rest;
    }
    let host = s
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if host.is_empty()
        || host.len() > 253
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return Err(OxiError::Validation(
            "域名格式无效，仅允许字母、数字、点与短横线".to_string(),
        ));
    }
    Ok(host)
}

/// 直连公网域名执行 TLS 握手并解析端实体 SSL 证书信息。
pub async fn inspect_domain_ssl(raw_domain: &str, port: Option<u16>) -> OxiResult<SslCertInfo> {
    let domain = validate_cert_domain(raw_domain)?;
    let port_num = port.unwrap_or(443);
    if port_num == 0 {
        return Err(OxiError::Validation(
            "端口号须在 1 至 65535 之间".to_string(),
        ));
    }

    // 项目显式选用 ring 后端以避免在 Windows 构建时引入 aws-lc-rs 与 CMake 依赖
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| OxiError::Execution(format!("初始化 TLS 协议失败：{e}")))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(CertCaptureVerifier))
        .with_no_client_auth();

    let connector = TlsConnector::from(Arc::new(config));
    let server_name = ServerName::try_from(domain.clone())
        .map_err(|_| OxiError::Validation(format!("无效的 TLS ServerName：{domain}")))?;

    let addr = format!("{domain}:{port_num}");
    let tcp = tokio::time::timeout(Duration::from_secs(6), TcpStream::connect(&addr))
        .await
        .map_err(|_| OxiError::Execution(format!("连接 {addr} 超时（6 秒）")))?
        .map_err(|e| OxiError::Execution(format!("连接 {addr} 失败：{e}")))?;

    let tls = tokio::time::timeout(Duration::from_secs(6), connector.connect(server_name, tcp))
        .await
        .map_err(|_| OxiError::Execution(format!("TLS 握手 {addr} 超时")))?
        .map_err(|e| OxiError::Execution(format!("TLS 握手失败：{e}")))?;

    let (_, conn_state) = tls.get_ref();
    let certs = conn_state
        .peer_certificates()
        .ok_or_else(|| OxiError::Execution("服务端未返回 SSL 证书链".to_string()))?;
    let leaf = certs
        .first()
        .ok_or_else(|| OxiError::Execution("SSL 证书链为空".to_string()))?;

    let mut info = parse_x509_der_basic(leaf.as_ref(), &domain)?;
    info.source = "live_tls".to_string();
    Ok(info)
}

/// 扫描远端服务器上的 Let's Encrypt 与 Nginx SSL 证书文件列表。
pub async fn list_remote_ssl_certs(
    conn: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<Vec<SslCertInfo>> {
    let script = concat!(
        "for f in /etc/letsencrypt/live/*/fullchain.pem /etc/nginx/ssl/*.crt /etc/nginx/ssl/*.pem; do ",
        "[ -f \"$f\" ] || continue; ",
        "echo \"__OXI_CERT__=$f\"; ",
        "openssl x509 -in \"$f\" -noout -subject -issuer -dates 2>/dev/null || echo 'ERR=无法解析'; ",
        "echo '__OXI_CERT_END__'; ",
        "done"
    );

    let res = session::exec_command(conn, secret, script).await?;
    Ok(parse_openssl_certs_output(&res.stdout))
}

/// 在远端主机上通过 certbot 申请新证书或续期现有证书。
pub async fn issue_or_renew_remote_cert(
    conn: &ConnectionSummary,
    secret: Option<&str>,
    input: &IssueSslCertInput,
) -> OxiResult<IssueSslCertResult> {
    let command = if input.renew_only {
        "certbot renew --non-interactive".to_string()
    } else {
        let domain = validate_cert_domain(&input.domain)?;
        let email_part = match input
            .email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(email) => {
                if !email.contains('@') || email.contains([' ', ';', '\'', '"', '`', '$']) {
                    return Err(OxiError::Validation("通知邮箱格式无效".to_string()));
                }
                format!("--email {email}")
            }
            None => "--register-unsafely-without-email".to_string(),
        };
        if let Some(wr) = input
            .webroot
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !wr.starts_with('/') || wr.contains([' ', ';', '\'', '"', '`', '$']) {
                return Err(OxiError::Validation(
                    "Webroot 路径须为合法绝对路径".to_string(),
                ));
            }
            format!("certbot certonly --webroot -w {wr} -d {domain} --non-interactive --agree-tos {email_part}")
        } else {
            format!(
                "certbot certonly --nginx -d {domain} --non-interactive --agree-tos {email_part}"
            )
        }
    };

    let res = session::exec_command(conn, secret, &command).await?;
    let combined = [res.stdout.trim(), res.stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let ok = res.exit_code == 0;
    let message = if ok {
        if input.renew_only {
            "远端 SSL 证书续期检查完成".to_string()
        } else {
            format!("已完成 {} 的 SSL 证书申请", input.domain.trim())
        }
    } else {
        format!("certbot 执行失败（退出码 {}）", res.exit_code)
    };

    Ok(IssueSslCertResult {
        ok,
        command,
        output: combined,
        message,
    })
}

/// 解析远端 `openssl x509 -noout -subject -issuer -dates` 汇总输出。
pub fn parse_openssl_certs_output(stdout: &str) -> Vec<SslCertInfo> {
    let mut certs = Vec::new();
    let mut cur_path: Option<String> = None;
    let mut subject = String::new();
    let mut issuer = String::new();
    let mut not_before = String::new();
    let mut not_after = String::new();
    let mut parse_err = false;

    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(p) = trimmed.strip_prefix("__OXI_CERT__=") {
            cur_path = Some(p.to_string());
            subject.clear();
            issuer.clear();
            not_before.clear();
            not_after.clear();
            parse_err = false;
        } else if trimmed == "__OXI_CERT_END__" {
            if let Some(path) = cur_path.take() {
                let fallback_domain = path
                    .split('/')
                    .rev()
                    .nth(1)
                    .filter(|s| *s != "ssl")
                    .unwrap_or("unknown")
                    .to_string();
                let domain = extract_cn(&subject).unwrap_or(fallback_domain);
                if parse_err || not_after.is_empty() {
                    certs.push(SslCertInfo {
                        domain,
                        subject: subject.clone(),
                        issuer: issuer.clone(),
                        san_domains: Vec::new(),
                        not_before: not_before.clone(),
                        not_after: not_after.clone(),
                        days_remaining: 0,
                        status: "error".to_string(),
                        source: "remote_file".to_string(),
                        cert_path: Some(path),
                        message: "无法解析证书有效期".to_string(),
                    });
                } else {
                    let days = parse_openssl_time(&not_after)
                        .map(|dt| (dt - Utc::now()).num_days())
                        .unwrap_or(0);
                    let status = status_for_days(days);
                    certs.push(SslCertInfo {
                        domain,
                        subject: subject.clone(),
                        issuer: issuer.clone(),
                        san_domains: Vec::new(),
                        not_before: not_before.clone(),
                        not_after: not_after.clone(),
                        days_remaining: days,
                        status: status.to_string(),
                        source: "remote_file".to_string(),
                        cert_path: Some(path),
                        message: message_for_days(days),
                    });
                }
            }
        } else if let Some(v) = trimmed.strip_prefix("subject=") {
            subject = v.trim().to_string();
        } else if let Some(v) = trimmed.strip_prefix("issuer=") {
            issuer = v.trim().to_string();
        } else if let Some(v) = trimmed.strip_prefix("notBefore=") {
            not_before = v.trim().to_string();
        } else if let Some(v) = trimmed.strip_prefix("notAfter=") {
            not_after = v.trim().to_string();
        } else if trimmed.starts_with("ERR=") {
            parse_err = true;
        }
    }

    certs
}

fn extract_cn(dn: &str) -> Option<String> {
    for part in dn.split([',', '/']) {
        let p = part.trim();
        if let Some(val) = p.strip_prefix("CN=").or_else(|| p.strip_prefix("CN =")) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn parse_openssl_time(raw: &str) -> Option<DateTime<Utc>> {
    let cleaned = raw.trim().trim_end_matches("GMT").trim();
    // 兼容 OpenSSL 双空格日期格式（如 `Dec  5 00:00:00 2026`）
    let normalized = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let naive = NaiveDateTime::parse_from_str(&normalized, "%b %e %H:%M:%S %Y")
        .or_else(|_| NaiveDateTime::parse_from_str(&normalized, "%b %d %H:%M:%S %Y"))
        .ok()?;
    Some(Utc.from_utc_datetime(&naive))
}

fn status_for_days(days: i64) -> &'static str {
    if days < 0 {
        "expired"
    } else if days <= 30 {
        "expiring"
    } else {
        "valid"
    }
}

fn message_for_days(days: i64) -> String {
    if days < 0 {
        format!("已过期 {} 天", days.abs())
    } else if days <= 30 {
        format!("即将过期（剩余 {days} 天）")
    } else {
        format!("证书有效（剩余 {days} 天）")
    }
}

// ===========================================================================
// 轻量纯 Rust ASN.1 DER X.509 端实体证书元数据解析
// ===========================================================================

struct DerNode<'a> {
    tag: u8,
    value: &'a [u8],
    rest: &'a [u8],
}

fn read_der(input: &[u8]) -> Option<DerNode<'_>> {
    let tag = *input.first()?;
    let b1 = *input.get(1)?;
    let (len, hdr) = if b1 & 0x80 == 0 {
        (b1 as usize, 2)
    } else {
        let count = (b1 & 0x7f) as usize;
        if count == 0 || count > 4 || input.len() < 2 + count {
            return None;
        }
        let mut l = 0usize;
        for i in 0..count {
            l = (l << 8) | input[2 + i] as usize;
        }
        (l, 2 + count)
    };
    if input.len() < hdr + len {
        return None;
    }
    Some(DerNode {
        tag,
        value: &input[hdr..hdr + len],
        rest: &input[hdr + len..],
    })
}

fn parse_der_dn(bytes: &[u8]) -> String {
    let mut parts = Vec::new();
    let mut cur = bytes;
    while let Some(rdn_set) = read_der(cur) {
        cur = rdn_set.rest;
        if rdn_set.tag != 0x31 {
            continue;
        }
        let mut inner = rdn_set.value;
        while let Some(attr) = read_der(inner) {
            inner = attr.rest;
            if attr.tag != 0x30 {
                continue;
            }
            if let Some(oid) = read_der(attr.value) {
                if let Some(val) = read_der(oid.rest) {
                    let key = match oid.value {
                        [0x55, 0x04, 0x03] => "CN",
                        [0x55, 0x04, 0x0a] => "O",
                        [0x55, 0x04, 0x06] => "C",
                        _ => continue,
                    };
                    let text = String::from_utf8_lossy(val.value).into_owned();
                    if !text.is_empty() {
                        parts.push(format!("{key}={text}"));
                    }
                }
            }
        }
    }
    parts.join(", ")
}

fn parse_asn1_time(node: &DerNode<'_>) -> Option<DateTime<Utc>> {
    let s = std::str::from_utf8(node.value).ok()?.trim();
    if node.tag == 0x17 && s.len() >= 13 {
        // UTCTime: YYMMDDHHMMSSZ
        let yy: i32 = s.get(0..2)?.parse().ok()?;
        let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
        let full = format!("{year:04}{}", &s[2..12]);
        let naive = NaiveDateTime::parse_from_str(&full, "%Y%m%d%H%M%S").ok()?;
        Some(Utc.from_utc_datetime(&naive))
    } else if node.tag == 0x18 && s.len() >= 15 {
        // GeneralizedTime: YYYYMMDDHHMMSSZ
        let naive = NaiveDateTime::parse_from_str(&s[0..14], "%Y%m%d%H%M%S").ok()?;
        Some(Utc.from_utc_datetime(&naive))
    } else {
        None
    }
}

fn parse_san_extension(ext_value: &[u8]) -> Vec<String> {
    let mut domains = Vec::new();
    let Some(seq) = read_der(ext_value) else {
        return domains;
    };
    if seq.tag != 0x30 {
        return domains;
    }
    let mut cur = seq.value;
    while let Some(item) = read_der(cur) {
        cur = item.rest;
        // context-specific [2] dNSName
        if item.tag == 0x82 {
            let name = String::from_utf8_lossy(item.value).to_string();
            if !name.is_empty() && !domains.contains(&name) {
                domains.push(name);
            }
        }
    }
    domains
}

/// 解析 X.509 DER 证书基础字段（Subject / Issuer / 有效期 / SAN dNSName）。
pub fn parse_x509_der_basic(der: &[u8], fallback_domain: &str) -> OxiResult<SslCertInfo> {
    let cert =
        read_der(der).ok_or_else(|| OxiError::Execution("无效的 X.509 DER 证书".to_string()))?;
    let tbs = read_der(cert.value)
        .ok_or_else(|| OxiError::Execution("证书缺少 TBSCertificate".to_string()))?;

    let mut cur = tbs.value;
    // 可选显式版本号 [0]
    if let Some(first) = read_der(cur) {
        if first.tag == 0xa0 {
            cur = first.rest;
        }
    }
    // 跳过 serialNumber / signature
    let serial =
        read_der(cur).ok_or_else(|| OxiError::Execution("缺少 serialNumber".to_string()))?;
    let sig_alg =
        read_der(serial.rest).ok_or_else(|| OxiError::Execution("缺少 signature".to_string()))?;
    let issuer_node =
        read_der(sig_alg.rest).ok_or_else(|| OxiError::Execution("缺少 issuer".to_string()))?;
    let validity_node = read_der(issuer_node.rest)
        .ok_or_else(|| OxiError::Execution("缺少 validity".to_string()))?;
    let subject_node = read_der(validity_node.rest)
        .ok_or_else(|| OxiError::Execution("缺少 subject".to_string()))?;

    let issuer = parse_der_dn(issuer_node.value);
    let subject = parse_der_dn(subject_node.value);

    let nb_node = read_der(validity_node.value);
    let na_node = nb_node.as_ref().and_then(|n| read_der(n.rest));
    let nb_dt = nb_node.as_ref().and_then(parse_asn1_time);
    let na_dt = na_node.as_ref().and_then(parse_asn1_time);

    let mut san_domains = Vec::new();
    let mut scan = subject_node.rest;
    while let Some(node) = read_der(scan) {
        scan = node.rest;
        if node.tag == 0xa3 {
            if let Some(exts_seq) = read_der(node.value) {
                let mut ecur = exts_seq.value;
                while let Some(ext) = read_der(ecur) {
                    ecur = ext.rest;
                    if let Some(oid) = read_der(ext.value) {
                        // subjectAltName OID: 2.5.29.17 => 55 1d 11
                        if oid.value == [0x55, 0x1d, 0x11] {
                            let mut rest = oid.rest;
                            if let Some(maybe_bool) = read_der(rest) {
                                if maybe_bool.tag == 0x01 {
                                    rest = maybe_bool.rest;
                                }
                            }
                            if let Some(octet) = read_der(rest) {
                                if octet.tag == 0x04 {
                                    san_domains = parse_san_extension(octet.value);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let days_remaining = na_dt.map(|dt| (dt - Utc::now()).num_days()).unwrap_or(0);
    let status = status_for_days(days_remaining);
    let domain = extract_cn(&subject).unwrap_or_else(|| fallback_domain.to_string());

    Ok(SslCertInfo {
        domain,
        subject,
        issuer,
        san_domains,
        not_before: nb_dt
            .map(|d| d.format("%Y-%m-%d %H:%M UTC").to_string())
            .unwrap_or_default(),
        not_after: na_dt
            .map(|d| d.format("%Y-%m-%d %H:%M UTC").to_string())
            .unwrap_or_default(),
        days_remaining,
        status: status.to_string(),
        source: "live_tls".to_string(),
        cert_path: None,
        message: message_for_days(days_remaining),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_cert_domain() {
        assert_eq!(
            validate_cert_domain("https://Example.COM/foo").unwrap(),
            "example.com"
        );
        assert_eq!(
            validate_cert_domain("sub.example.com:8443").unwrap(),
            "sub.example.com"
        );
        assert!(validate_cert_domain("bad domain;rm").is_err());
    }

    #[test]
    fn test_parse_openssl_certs_output() {
        let raw = "\
__OXI_CERT__=/etc/letsencrypt/live/demo.example.com/fullchain.pem
subject=CN = demo.example.com
issuer=C = US, O = Let's Encrypt, CN = E6
notBefore=Jan  1 00:00:00 2026 GMT
notAfter=Dec 31 23:59:59 2030 GMT
__OXI_CERT_END__
";
        let list = parse_openssl_certs_output(raw);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].domain, "demo.example.com");
        assert_eq!(list[0].status, "valid");
        assert!(list[0].days_remaining > 100);
    }

    #[test]
    fn test_parse_asn1_utctime() {
        let node = DerNode {
            tag: 0x17,
            value: b"280512103000Z",
            rest: &[],
        };
        let dt = parse_asn1_time(&node).unwrap();
        assert_eq!(dt.format("%Y-%m-%d %H:%M").to_string(), "2028-05-12 10:30");
    }
}
