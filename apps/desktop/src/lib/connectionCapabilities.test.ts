import { describe, expect, it } from "vitest";
import {
  getSslPemCapabilities,
  sslPemCapabilityNotice,
  SSL_PEM_CAPABILITIES,
} from "./connectionCapabilities";
import type { ConnectionKind } from "../types/oxihelm";

const ALL_KINDS: ConnectionKind[] = [
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "redis",
  "mongodb",
  "clickhouse",
  "sqlserver",
  "oracle",
  "ssh",
  "ssh_tunnel",
  "rdp",
  "telnet",
  "serial",
  "http_env",
];

describe("P0-6 SSL PEM 驱动能力清单单一真相", () => {
  it("覆盖全部连接类型且与后端实际接线一致", () => {
    for (const kind of ALL_KINDS) {
      expect(SSL_PEM_CAPABILITIES[kind]).toBeDefined();
    }
    // 仅 CA（无 mTLS）：MySQL / MariaDB 的 native-tls 客户端身份仅接受 PKCS#12
    for (const kind of ["mysql", "mariadb"] as const) {
      expect(getSslPemCapabilities(kind)).toEqual({ caPem: true, clientCertPem: false });
      expect(sslPemCapabilityNotice(kind)).toContain("仅支持自定义 CA");
    }
    // CA + 客户端证书（PKCS#8 mTLS）：PG / ClickHouse / Redis / SQL Server / MongoDB / Oracle
    for (const kind of ["postgres", "clickhouse", "redis", "sqlserver", "mongodb", "oracle"] as const) {
      expect(getSslPemCapabilities(kind)).toEqual({ caPem: true, clientCertPem: true });
      expect(sslPemCapabilityNotice(kind)).toBeNull();
    }
    // 暂不支持自定义 PEM（嵌入式 SQLite）
    expect(getSslPemCapabilities("sqlite")).toEqual({ caPem: false, clientCertPem: false });
    expect(sslPemCapabilityNotice("sqlite")).toContain("暂不支持自定义 PEM 证书");
  });
});

describe("P0-8 SQL 定时备份 / 恢复引擎白名单单一真相", () => {
  it("仅放行支持 SQL 转储与导入的 7 种引擎，Redis / MongoDB / 非数据库连接不可选", async () => {
    const { supportsSqlBackup, SQL_BACKUP_SUPPORTED_KINDS } = await import("./connectionCapabilities");
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "clickhouse", "sqlserver", "oracle"] as const) {
      expect(supportsSqlBackup(kind)).toBe(true);
    }
    for (const kind of ALL_KINDS) {
      if ((SQL_BACKUP_SUPPORTED_KINDS as readonly ConnectionKind[]).includes(kind)) continue;
      expect(supportsSqlBackup(kind)).toBe(false);
    }
  });
});

describe("驱动能力清单单一真相（P2-2 Manifest）", () => {
  it("SQL / EXPLAIN / 会话 / 事务 / 设计器 / 备份 / 导入能力与后端真实接线一致", async () => {
    const caps = await import("./connectionCapabilities");
    // SQL 执行通道：7 种引擎（含 Oracle）
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "clickhouse", "sqlserver", "oracle"] as const) {
      expect(caps.supportsSqlExecution(kind)).toBe(true);
      expect(caps.SQL_EXECUTION_SUPPORTED_KINDS).toContain(kind);
    }
    for (const kind of ["redis", "mongodb", "ssh", "rdp", "serial", "http_env"] as const) {
      expect(caps.supportsSqlExecution(kind)).toBe(false);
    }
    // EXPLAIN：7 种 SQL 引擎（含 SQL Server SHOWPLAN_ALL / Oracle PLAN_TABLE）
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "clickhouse", "sqlserver", "oracle"] as const) {
      expect(caps.supportsExplain(kind)).toBe(true);
    }
    for (const kind of ["redis", "mongodb"] as const) {
      expect(caps.supportsExplain(kind)).toBe(false);
    }
    // 会话监控 / 终止：MySQL 系列 + PG + ClickHouse + SQL Server + Oracle
    for (const kind of ["mysql", "mariadb", "postgres", "clickhouse", "sqlserver", "oracle"] as const) {
      expect(caps.supportsSessions(kind)).toBe(true);
      expect(caps.getDriverCapability(kind).killSession).toBe(true);
    }
    for (const kind of ["sqlite", "redis", "mongodb"] as const) {
      expect(caps.supportsSessions(kind)).toBe(false);
    }
    // 多结果 / 事务：MySQL 系列 / PG / SQLite / SQL Server / Oracle
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "sqlserver", "oracle"] as const) {
      expect(caps.supportsTransactions(kind)).toBe(true);
      expect(caps.supportsMultiResult(kind)).toBe(true);
    }
    for (const kind of ["clickhouse", "redis", "mongodb"] as const) {
      expect(caps.supportsTransactions(kind)).toBe(false);
      expect(caps.supportsMultiResult(kind)).toBe(false);
    }
    // 表设计器：6 种方言显式支持，Oracle 明确不支持
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "clickhouse", "sqlserver"] as const) {
      expect(caps.supportsTableDesignerAlter(kind)).toBe(true);
    }
    expect(caps.supportsTableDesignerAlter("oracle")).toBe(false);
    // 按表恢复：MySQL 系列 / PG / SQLite / SQL Server
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "sqlserver"] as const) {
      expect(caps.supportsTableRestore(kind)).toBe(true);
    }
    expect(caps.supportsTableRestore("oracle")).toBe(false);
    expect(caps.supportsTableRestore("clickhouse")).toBe(false);
    // SSL 模式 / SSH 隧道：8 种网络数据库与 Redis；SQLite 不支持
    for (const kind of ["mysql", "mariadb", "postgres", "redis", "mongodb", "clickhouse", "sqlserver", "oracle"] as const) {
      expect(caps.supportsSslMode(kind)).toBe(true);
      expect(caps.supportsSshTunnel(kind)).toBe(true);
    }
    expect(caps.supportsSslMode("sqlite")).toBe(false);
    expect(caps.supportsSshTunnel("sqlite")).toBe(false);
    // 数据导入：依赖批事务通道（6 种，Oracle 未接入）
    for (const kind of ["mysql", "mariadb", "postgres", "sqlite", "clickhouse", "sqlserver"] as const) {
      expect(caps.supportsDataImport(kind)).toBe(true);
    }
    expect(caps.supportsDataImport("oracle")).toBe(false);
  });
});
