use crate::{
    client::{config::Config, TrustConfig},
    error::{Error, IoErrorKind},
};
pub(crate) use async_native_tls::TlsStream;
use async_native_tls::{Certificate, Identity, TlsConnector};
use futures_util::io::{AsyncRead, AsyncWrite};
use std::fs;
use tracing::{event, Level};

pub(crate) async fn create_tls_stream<S: AsyncRead + AsyncWrite + Unpin + Send>(
    config: &Config,
    stream: S,
) -> crate::Result<TlsStream<S>> {
    let mut builder = TlsConnector::new();

    match &config.trust {
        TrustConfig::CaCertificateLocation(path) => {
            if let Ok(buf) = fs::read(path) {
                let cert = match path.extension() {
                        Some(ext)
                        if ext.to_ascii_lowercase() == "pem"
                            || ext.to_ascii_lowercase() == "crt" =>
                            {
                                Some(Certificate::from_pem(&buf)?)
                            }
                        Some(ext) if ext.to_ascii_lowercase() == "der" => {
                            Some(Certificate::from_der(&buf)?)
                        }
                        Some(_) | None => return Err(Error::Io {
                            kind: IoErrorKind::InvalidInput,
                            message: "Provided CA certificate with unsupported file-extension! Supported types are pem, crt and der.".to_string()}),
                    };
                if let Some(c) = cert {
                    builder = builder.add_root_certificate(c);
                }
            } else {
                return Err(Error::Io {
                    kind: IoErrorKind::InvalidData,
                    message: "Could not read provided CA certificate!".to_string(),
                });
            }
        }
        TrustConfig::TrustAll => {
            event!(
                Level::WARN,
                "Trusting the server certificate without validation."
            );

            builder = builder.danger_accept_invalid_certs(true);
            builder = builder.danger_accept_invalid_hostnames(true);
            builder = builder.use_sni(false);
        }
        TrustConfig::Default => {
            event!(Level::INFO, "Using default trust configuration.");
        }
    }

    // OxiHelm local patch: in-memory CA PEM bundle + mTLS client identity (PEM / PKCS#8)
    if let Some(pem) = &config.ca_cert_pem {
        let blocks = split_cert_blocks(pem);
        if blocks.is_empty() {
            return Err(Error::Io {
                kind: IoErrorKind::InvalidData,
                message: "CA certificate PEM contains no certificate blocks!".into(),
            });
        }
        for block in blocks {
            builder = builder.add_root_certificate(Certificate::from_pem(block)?);
        }
    }
    if let Some(identity) = &config.client_identity_pem {
        builder = builder.identity(Identity::from_pkcs8(&identity.cert, &identity.key)?);
    }

    Ok(builder.connect(config.get_host(), stream).await?)
}

/// Split a PEM certificate bundle into individual `-----BEGIN/END CERTIFICATE-----` blocks.
///
/// 切片严格从 `-----BEGIN CERTIFICATE-----` 开始到对应 `-----END CERTIFICATE-----` 结束，
/// 自动剥离块前注释、空行与无关文本（与 `crates/oxihelm-db/src/tls_pem.rs` 同口径）。
fn split_cert_blocks(pem: &[u8]) -> Vec<&[u8]> {
    const BEGIN: &[u8] = b"-----BEGIN CERTIFICATE-----";
    const END: &[u8] = b"-----END CERTIFICATE-----";
    let mut out = Vec::new();
    let mut rest = pem;
    while let Some(start) = find_subslice(rest, BEGIN) {
        let after_begin = &rest[start..];
        let Some(end_rel) = find_subslice(after_begin, END) else {
            break;
        };
        let end = start + end_rel + END.len();
        out.push(&rest[start..end]);
        rest = &rest[end..];
    }
    out
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod oxihelm_pem_patch_tests {
    use super::split_cert_blocks;

    #[test]
    fn splits_bundles_with_leading_comments_and_blank_lines() {
        let pem = b"# leading comment\n\n-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n\n  -----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\ntrailer";
        let blocks = split_cert_blocks(pem);
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0].starts_with(b"-----BEGIN CERTIFICATE-----"));
        assert!(blocks[0].ends_with(b"-----END CERTIFICATE-----"));
        assert!(!blocks[0].contains(&b'#'));
        assert!(blocks[1].starts_with(b"-----BEGIN CERTIFICATE-----"));
        assert!(blocks[1].ends_with(b"-----END CERTIFICATE-----"));
        assert!(!blocks[1].starts_with(b" "));
        // 未闭合的 BEGIN 块被忽略
        assert!(split_cert_blocks(b"-----BEGIN CERTIFICATE-----\nAAA").is_empty());
        assert!(split_cert_blocks(b"no certs here").is_empty());
    }
}
