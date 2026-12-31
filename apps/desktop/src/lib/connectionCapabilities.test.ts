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
    // 仅 CA（无 mTLS）
    for (const kind of ["mysql", "mariadb", "redis"] as const) {
      expect(getSslPemCapabilities(kind)).toEqual({ caPem: true, clientCertPem: false });
      expect(sslPemCapabilityNotice(kind)).toContain("仅支持自定义 CA");
    }
    // CA + 客户端证书（PKCS#8 mTLS）
    for (const kind of ["postgres", "clickhouse"] as const) {
      expect(getSslPemCapabilities(kind)).toEqual({ caPem: true, clientCertPem: true });
      expect(sslPemCapabilityNotice(kind)).toBeNull();
    }
    // 暂不支持自定义 PEM
    for (const kind of ["sqlserver", "mongodb", "oracle", "sqlite"] as const) {
      expect(getSslPemCapabilities(kind)).toEqual({ caPem: false, clientCertPem: false });
      expect(sslPemCapabilityNotice(kind)).toContain("暂不支持自定义 PEM 证书");
    }
  });
});
