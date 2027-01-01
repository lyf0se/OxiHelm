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
        let blocks = split_cert_blocks(pem)?;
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
fn split_cert_blocks(pem: &[u8]) -> crate::Result<Vec<&[u8]>> {
    const END: &[u8] = b"-----END CERTIFICATE-----";
    let mut out = Vec::new();
    let mut rest = pem;
    while let Some(pos) = rest.windows(END.len()).position(|w| w == END) {
        let end = pos + END.len();
        out.push(&rest[..end]);
        rest = &rest[end..];
    }
    Ok(out)
}
