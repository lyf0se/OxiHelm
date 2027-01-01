//! 驱动能力清单单一真相（Drive Capability Manifest）。
//!
//! `driver-capabilities.json` 是桌面端、`oxh` CLI、`oxihelm-mcp` 与 Rust 核心共用的唯一能力定义：
//! - Rust 侧经 [`driver_capability`] / [`driver_capabilities`] 读取并强类型访问；
//! - 前端 `apps/desktop/src/lib/driverCapabilities.generated.ts` 由
//!   `scripts/gen-driver-capabilities.mjs` 从同一 JSON 生成，`pnpm verify:guard` 校验同步性；
//! - 修改能力前必须先确认后端真实接线（驱动模块 / `diagnostics` / `multi_query` / `backup_scheduler`），
//!   严禁声明未接线的能力。

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::ConnectionKind;

/// 单个连接的驱动能力声明（字段与 JSON 清单一一对应）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCapability {
    /// 连接类型。
    pub kind: ConnectionKind,
    /// 面向用户展示的引擎名称。
    pub label: String,
    /// 引擎分类（`relational` / `embedded` / `analytics` / `cache` / `document` / 其他连接类）。
    pub category: String,
    /// 是否支持 SQL 执行通道（`execute_sql_cancellable` / `db_execute_query`）。
    pub sql: bool,
    /// 是否支持 Schema 对象树（`fetch_schema_tree`）。
    pub schema_tree: bool,
    /// 是否支持例程/触发器/序列/事件对象元数据（`list_database_objects` 的 `objects`）。
    pub objects: bool,
    /// 是否支持 EXPLAIN 执行计划分析。
    pub explain: bool,
    /// 是否支持活跃会话列表。
    pub sessions: bool,
    /// 是否支持终止会话 / 中止查询。
    pub kill_session: bool,
    /// 是否支持手动事务（`begin` / 多结果事务会话）。
    pub transactions: bool,
    /// 是否支持原生多结果集。
    pub multi_result: bool,
    /// 表设计器是否具备专属方言分支（支持建表与改列 DDL）。
    pub table_designer_alter: bool,
    /// 是否支持 SQL 转储 / 导入（定时备份与整库恢复）。
    pub backup: bool,
    /// 是否支持按表恢复 SQL 备份。
    pub table_restore: bool,
    /// 是否支持 CSV / JSON / Excel 等文件导入（依赖批事务写入通道）。
    pub data_import: bool,
    /// 是否支持连接级 SSL/TLS 模式配置。
    pub ssl_mode: bool,
    /// 是否读取自定义根 CA PEM（`sslCaPem`）。
    pub ssl_ca_pem: bool,
    /// 是否读取 mTLS 客户端证书与 PKCS#8 私钥（`sslCertPem` + `sslKeyPem`）。
    pub ssl_client_cert_pem: bool,
    /// 是否支持通过 SSH 跳板机隧道连接。
    pub ssh_tunnel: bool,
}

#[derive(Debug, Deserialize)]
struct DriverCapabilityManifest {
    version: u32,
    engines: Vec<DriverCapability>,
}

const RAW_MANIFEST: &str = include_str!("driver-capabilities.json");

fn manifest() -> &'static DriverCapabilityManifest {
    static MANIFEST: OnceLock<DriverCapabilityManifest> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        serde_json::from_str(RAW_MANIFEST)
            .expect("driver-capabilities.json 必须是合法的驱动能力清单")
    })
}

/// 返回清单版本号。
pub fn driver_capability_version() -> u32 {
    manifest().version
}

/// 返回全部驱动能力声明（顺序与 JSON 清单一致）。
pub fn driver_capabilities() -> &'static [DriverCapability] {
    &manifest().engines
}

/// 按连接类型查询能力声明；清单覆盖全部 [`ConnectionKind`] 变体（由单测锁定）。
pub fn driver_capability(kind: ConnectionKind) -> Option<&'static DriverCapability> {
    manifest().engines.iter().find(|cap| cap.kind == kind)
}

/// 判断连接类型是否支持 SQL 执行（三端统一入口，禁止各自硬编码引擎白名单）。
pub fn supports_sql(kind: ConnectionKind) -> bool {
    driver_capability(kind).is_some_and(|cap| cap.sql)
}

/// 判断连接类型是否支持 EXPLAIN 执行计划分析。
pub fn supports_explain(kind: ConnectionKind) -> bool {
    driver_capability(kind).is_some_and(|cap| cap.explain)
}

/// 判断连接类型是否支持 SQL 转储 / 导入备份。
pub fn supports_sql_backup(kind: ConnectionKind) -> bool {
    driver_capability(kind).is_some_and(|cap| cap.backup)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_KINDS: [ConnectionKind; 15] = [
        ConnectionKind::Mysql,
        ConnectionKind::Mariadb,
        ConnectionKind::Sqlite,
        ConnectionKind::Redis,
        ConnectionKind::Postgres,
        ConnectionKind::Mongodb,
        ConnectionKind::Clickhouse,
        ConnectionKind::Sqlserver,
        ConnectionKind::Oracle,
        ConnectionKind::Ssh,
        ConnectionKind::SshTunnel,
        ConnectionKind::Rdp,
        ConnectionKind::Telnet,
        ConnectionKind::Serial,
        ConnectionKind::HttpEnv,
    ];

    #[test]
    fn manifest_covers_every_connection_kind_exactly_once() {
        assert_eq!(driver_capability_version(), 1);
        let engines = driver_capabilities();
        assert_eq!(engines.len(), ALL_KINDS.len());
        for kind in ALL_KINDS {
            let matches: Vec<_> = engines.iter().filter(|cap| cap.kind == kind).collect();
            assert_eq!(
                matches.len(),
                1,
                "连接类型 {kind:?} 必须在清单中恰好声明一次"
            );
            let cap = matches[0];
            assert!(!cap.label.trim().is_empty());
            assert!(!cap.category.trim().is_empty());
            assert_eq!(driver_capability(kind), Some(cap));
        }
    }

    #[test]
    fn sql_capable_kinds_match_backend_execute_channel() {
        for kind in ALL_KINDS {
            let expected = matches!(
                kind,
                ConnectionKind::Mysql
                    | ConnectionKind::Mariadb
                    | ConnectionKind::Postgres
                    | ConnectionKind::Sqlite
                    | ConnectionKind::Clickhouse
                    | ConnectionKind::Sqlserver
                    | ConnectionKind::Oracle
            );
            assert_eq!(
                supports_sql(kind),
                expected,
                "{kind:?} 的 sql 能力与驱动实际接线不一致"
            );
        }
    }

    #[test]
    fn ssl_pem_capabilities_match_backend_wiring() {
        use ConnectionKind::*;
        for kind in [Mysql, Mariadb] {
            let cap = driver_capability(kind).unwrap();
            assert!(
                cap.ssl_ca_pem && !cap.ssl_client_cert_pem,
                "{kind:?} 仅支持 CA（native-tls 客户端身份仅接受 PKCS#12）"
            );
        }
        for kind in [Postgres, Clickhouse, Redis, Sqlserver, Mongodb, Oracle] {
            let cap = driver_capability(kind).unwrap();
            assert!(
                cap.ssl_ca_pem && cap.ssl_client_cert_pem,
                "{kind:?} 支持 CA + mTLS"
            );
        }
        let sqlite = driver_capability(Sqlite).unwrap();
        assert!(
            !sqlite.ssl_ca_pem && !sqlite.ssl_client_cert_pem,
            "Sqlite 不读取自定义 PEM"
        );
    }

    #[test]
    fn backup_and_explain_capabilities_match_backend() {
        use ConnectionKind::*;
        for kind in [
            Mysql, Mariadb, Postgres, Sqlite, Clickhouse, Sqlserver, Oracle,
        ] {
            assert!(supports_sql_backup(kind));
        }
        for kind in [Redis, Mongodb, Ssh, SshTunnel, Rdp, Telnet, Serial, HttpEnv] {
            assert!(!supports_sql_backup(kind));
        }
        for kind in [
            Mysql, Mariadb, Postgres, Sqlite, Clickhouse, Sqlserver, Oracle,
        ] {
            assert!(supports_explain(kind));
        }
        for kind in [Redis, Mongodb] {
            assert!(!supports_explain(kind));
        }
    }

    #[test]
    fn non_sql_kinds_never_claim_relational_capabilities() {
        use ConnectionKind::*;
        for kind in [Redis, Mongodb, Ssh, SshTunnel, Rdp, Telnet, Serial, HttpEnv] {
            let cap = driver_capability(kind).unwrap();
            assert!(
                !cap.sql && !cap.explain && !cap.backup && !cap.table_restore && !cap.data_import
            );
            assert!(!cap.transactions && !cap.multi_result && !cap.table_designer_alter);
        }
    }
}
