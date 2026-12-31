import { describe, expect, it } from "vitest";
import { buildKillSessionPreviewSql, killSessionActionTitle } from "./sessionMonitorSql";

describe("P0-10 会话终止预览 SQL 与后端 build_kill_session_sql 语义一致", () => {
  it("ClickHouse 生成 KILL QUERY WHERE query_id = '...' 并校验 query_id 字符集", () => {
    expect(buildKillSessionPreviewSql("clickhouse", "oxihelm_1a2b3c4d", true)).toBe(
      "KILL QUERY WHERE query_id = 'oxihelm_1a2b3c4d'",
    );
    expect(buildKillSessionPreviewSql("clickhouse", "q-1", false)).toBe(
      "KILL QUERY WHERE query_id = 'q-1'",
    );
    expect(() => buildKillSessionPreviewSql("clickhouse", "q' OR 1=1 --", true)).toThrow(
      /非法 ClickHouse query_id/,
    );
    expect(() => buildKillSessionPreviewSql("clickhouse", "", false)).toThrow(/query_id/);
  });

  it("SQL Server / MySQL / PostgreSQL 预览与后端一致，不支持的引擎抛出明确错误", () => {
    // SQL Server 的 KILL 会终止整个会话：queryOnly=true 必须明确拒绝，而非伪装成「中断查询」
    expect(() => buildKillSessionPreviewSql("sqlserver", "52", true)).toThrow(
      /SQL Server 不支持仅中断查询/,
    );
    expect(buildKillSessionPreviewSql("sqlserver", " 52 ", false)).toBe("KILL 52");
    expect(buildKillSessionPreviewSql("mysql", "101", true)).toBe("KILL QUERY 101");
    expect(buildKillSessionPreviewSql("mariadb", "101", false)).toBe("KILL 101");
    expect(buildKillSessionPreviewSql("postgres", "9876", true)).toBe(
      "SELECT pg_cancel_backend(9876)",
    );
    expect(buildKillSessionPreviewSql("postgres", "9876", false)).toBe(
      "SELECT pg_terminate_backend(9876)",
    );
    expect(() => buildKillSessionPreviewSql("mysql", "42; DROP TABLE a", false)).toThrow(/非法/);
    expect(() => buildKillSessionPreviewSql("postgres", "-1", false)).toThrow(/非法/);
    expect(() => buildKillSessionPreviewSql("sqlite", "1", false)).toThrow(/不支持终止会话/);
  });

  it("按钮提示文案按引擎真实语义区分（ClickHouse / SQL Server 不再误写 KILL QUERY id）", () => {
    expect(killSessionActionTitle("clickhouse", true)).toContain("KILL QUERY WHERE query_id");
    expect(killSessionActionTitle("sqlserver", true)).toContain("不支持仅中断查询");
    expect(killSessionActionTitle("sqlserver", false)).toContain("KILL <spid>");
    expect(killSessionActionTitle("mysql", true)).toContain("KILL QUERY");
    expect(killSessionActionTitle("postgres", false)).toContain("pg_terminate_backend");
  });
});
