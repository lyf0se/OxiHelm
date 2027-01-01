import type { ConnectionKind } from "../types/oxihelm";
import { DRIVER_CAPABILITIES } from "./driverCapabilities.generated";
import type { DriverCapability } from "./driverCapabilities.types";

export type { DriverCapability };

/**
 * 驱动能力统一入口：所有能力判定均来自同一份清单
 * `crates/oxihelm-types/src/driver-capabilities.json`（Rust 核心 / `oxh` CLI / `oxihelm-mcp` /
 * 桌面端共用），前端不得再各自维护引擎白名单。
 */

/** 全部连接类型（与 Rust `ConnectionKind` 穷举一致）。 */
export const ALL_CONNECTION_KINDS = Object.keys(DRIVER_CAPABILITIES) as ConnectionKind[];

/** 按连接类型读取能力声明。 */
export function getDriverCapability(kind: ConnectionKind): DriverCapability {
  return DRIVER_CAPABILITIES[kind];
}

function kindsWhere(predicate: (cap: DriverCapability) => boolean): ConnectionKind[] {
  return ALL_CONNECTION_KINDS.filter((kind) => predicate(DRIVER_CAPABILITIES[kind]));
}

/** 驱动 TLS 自定义 PEM 能力（由清单 `sslCaPem` / `sslClientCertPem` 派生，保持既有调用面）。 */
export interface SslPemCapabilities {
  /** 是否读取 `sslCaPem` 自定义 CA 根证书。 */
  caPem: boolean;
  /** 是否读取 `sslCertPem` + `sslKeyPem`（mTLS 客户端身份）。 */
  clientCertPem: boolean;
}

export const SSL_PEM_CAPABILITIES: Record<ConnectionKind, SslPemCapabilities> = Object.fromEntries(
  ALL_CONNECTION_KINDS.map((kind) => [
    kind,
    {
      caPem: DRIVER_CAPABILITIES[kind].sslCaPem,
      clientCertPem: DRIVER_CAPABILITIES[kind].sslClientCertPem,
    },
  ]),
) as Record<ConnectionKind, SslPemCapabilities>;

/** 查询指定连接类型的自定义 PEM 能力。 */
export function getSslPemCapabilities(kind: ConnectionKind): SslPemCapabilities {
  return SSL_PEM_CAPABILITIES[kind];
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

/** 支持 SQL 转储 / 导入（定时备份与恢复）的引擎白名单（由清单 `backup` 派生）。 */
export const SQL_BACKUP_SUPPORTED_KINDS: ReadonlyArray<ConnectionKind> = kindsWhere(
  (cap) => cap.backup,
);

/** 判断某连接引擎是否支持定时备份与 SQL 恢复。 */
export function supportsSqlBackup(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).backup;
}

/** 支持 SQL 执行（`oxh sql` / `oxihelm_db_query` / Schema Diff / 编辑器等）的引擎清单。 */
export const SQL_EXECUTION_SUPPORTED_KINDS: ReadonlyArray<ConnectionKind> = kindsWhere(
  (cap) => cap.sql,
);

/** 判断连接是否支持 SQL 执行通道。 */
export function supportsSqlExecution(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).sql;
}

/** 判断连接是否支持按表恢复 SQL 备份。 */
export function supportsTableRestore(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).tableRestore;
}

/** 判断连接是否支持 EXPLAIN 执行计划分析。 */
export function supportsExplain(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).explain;
}

/** 判断连接是否支持活跃会话监控。 */
export function supportsSessions(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).sessions;
}

/** 判断连接是否支持手动事务与原生多结果集。 */
export function supportsTransactions(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).transactions;
}

/** 判断连接是否支持原生多结果集。 */
export function supportsMultiResult(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).multiResult;
}

/** 判断连接是否支持表设计器专属方言分支。 */
export function supportsTableDesignerAlter(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).tableDesignerAlter;
}

/** 判断连接是否支持 SSH 跳板机隧道 / SSL 模式 / 数据导入。 */
export function supportsSshTunnel(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).sshTunnel;
}

export function supportsSslMode(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).sslMode;
}

export function supportsDataImport(kind: ConnectionKind): boolean {
  return getDriverCapability(kind).dataImport;
}
