//! OxiHelm 远程运维引擎（Phase 1.2：基于纯 Rust `russh` 的 SSH 终端、SFTP 与主机监控）。

pub mod auth;
pub mod docker;
pub mod forward;
pub mod monitor;
pub mod session;
pub mod sftp;
pub mod site_deploy;
pub mod ssl;
pub mod tunnel;

pub use monitor::WebMonitorManager;
pub use session::{exec_command, fetch_host_metrics, test_connection, SshSessionManager};
pub use tunnel::TunnelManager;

#[cfg(test)]
mod tests {
    use crate::auth::{parse_ssh_credential, SshCredential};
    use crate::session::parse_metrics_output;
    use crate::sftp::format_unix_permissions;

    #[test]
    fn test_parse_ssh_credentials_all_formats() {
        assert_eq!(parse_ssh_credential(None), SshCredential::None);
        assert_eq!(
            parse_ssh_credential(Some("plain-pass")),
            SshCredential::Password("plain-pass".to_string())
        );

        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nABC\n-----END OPENSSH PRIVATE KEY-----";
        assert_eq!(
            parse_ssh_credential(Some(pem)),
            SshCredential::PrivateKey {
                pem: pem.to_string(),
                passphrase: None,
            }
        );

        let json_cred =
            r#"{"authType":"private_key","privateKey":"-----BEGIN KEY-----","passphrase":"p1"}"#;
        assert_eq!(
            parse_ssh_credential(Some(json_cred)),
            SshCredential::PrivateKey {
                pem: "-----BEGIN KEY-----".to_string(),
                passphrase: Some("p1".to_string()),
            }
        );
    }

    #[test]
    fn test_format_permissions_and_metrics_parser() {
        assert_eq!(format_unix_permissions(true, 0o40755), "drwxr-xr-x (755)");
        assert_eq!(format_unix_permissions(false, 0o100640), "-rw-r----- (640)");

        let sample = "\
HOST=prod-node-1
KERN=6.8.0-45-generic
UP=up 14 days, 3 hours
LOAD=0.12 0.18 0.25
CORES=4
MEM=8192 3120
DISK=28G/100G (29%)
";
        let snap = parse_metrics_output(sample);
        assert_eq!(snap.hostname, "prod-node-1");
        assert_eq!(snap.cpu_cores, 4);
        assert_eq!(snap.mem_total_mb, 8192);
        assert_eq!(snap.mem_used_mb, 3120);
        assert_eq!(snap.disk_summary, "28G/100G (29%)");
    }
}
