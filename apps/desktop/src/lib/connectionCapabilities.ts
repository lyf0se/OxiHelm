import type { ConnectionKind } from "../types/oxihelm";

/**
 * 驱动 TLS 自定义 PEM 能力清单（与 Rust 后端实际接线保持单一真相）：
 * - MySQL / MariaDB / Redis：仅支持自定义 CA（无 mTLS 客户端证书）；
 * - PostgreSQL / ClickHouse：支持自定义 CA + 客户端证书/私钥（PKCS#8 mTLS）；
 * - SQL Server / MongoDB / Oracle：暂不支持自定义 PEM，仅使用系统证书库。
 */
export interface SslPemCapabilities {
  /** 是否读取 `sslCaPem` 自定义 CA 根证书。 */
  caPem: boolean;
  /** 是否读取 `sslCertPem` + `sslKeyPem`（mTLS 客户端身份）。 */
  clientCertPem: boolean;
}

const NONE: SslPemCapabilities = { caPem: false, clientCertPem: false };
const CA_ONLY: SslPemCapabilities = { caPem: true, clientCertPem: false };
const CA_AND_CLIENT: SslPemCapabilities = { caPem: true, clientCertPem: true };

export const SSL_PEM_CAPABILITIES: Record<ConnectionKind, SslPemCapabilities> = {
  mysql: CA_ONLY,
  mariadb: CA_ONLY,
  postgres: CA_AND_CLIENT,
  sqlite: NONE,
  redis: CA_ONLY,
  mongodb: NONE,
  clickhouse: CA_AND_CLIENT,
  sqlserver: NONE,
  oracle: NONE,
  ssh: NONE,
  ssh_tunnel: NONE,
  rdp: NONE,
  telnet: NONE,
  serial: NONE,
  http_env: NONE,
};

/** 查询指定连接类型的自定义 PEM 能力。 */
export function getSslPemCapabilities(kind: ConnectionKind): SslPemCapabilities {
  return SSL_PEM_CAPABILITIES[kind] ?? NONE;
}

/** 不支持或部分支持时报错说明文案（支持全部能力时返回 null）。 */
export function sslPemCapabilityNotice(kind: ConnectionKind): string | null {
  const caps = getSslPemCapabilities(kind);
  if (!caps.caPem && !caps.clientCertPem) {
    return "当前引擎暂不支持自定义 PEM 证书（自定义 CA 与客户端证书均不会生效），将沿用所选 SSL 模式的引擎默认证书校验策略。";
  }
  if (caps.caPem && !caps.clientCertPem) {
    return "当前引擎仅支持自定义 CA 证书，不支持客户端证书/私钥（mTLS）。";
  }
  return null;
}

/** 支持 SQL 转储 / 导入（定时备份与恢复）的引擎白名单，与 Rust 端 `backup_supported_kind` 保持单一真相。 */
export const SQL_BACKUP_SUPPORTED_KINDS: ReadonlyArray<ConnectionKind> = [
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "clickhouse",
  "sqlserver",
  "oracle",
];

/** 判断某连接引擎是否支持定时备份与 SQL 恢复。 */
export function supportsSqlBackup(kind: ConnectionKind): boolean {
  return SQL_BACKUP_SUPPORTED_KINDS.includes(kind);
}
