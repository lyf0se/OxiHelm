import type { ConnectionKind } from "../../types/oxihelm";

/** ClickHouse query_id 允许字符集（与后端 `build_kill_session_sql` 校验保持单一真相）。 */
const CLICKHOUSE_QUERY_ID_RE = /^[A-Za-z0-9_-]{1,255}$/;

function parsePositiveSessionId(label: string, raw: string): string {
  const cleaned = raw.trim();
  const parsed = Number(cleaned);
  if (!/^\d+$/.test(cleaned) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`非法${label}：\`${raw}\`，必须为纯正整数`);
  }
  return String(parsed);
}

/**
 * 生成与后端 `build_kill_session_sql` 完全一致的预览 SQL，确保前后端风控评估语义一致：
 * - ClickHouse：`KILL QUERY WHERE query_id = '<query_id>'`（query_id 白名单校验，防注入）；
 * - PostgreSQL：`SELECT pg_cancel_backend(pid)` / `SELECT pg_terminate_backend(pid)`；
 * - SQL Server：仅支持 `KILL <spid>` 断开会话；`queryOnly=true` 明确报错（只有这一种 SQL Server 上没有“只中断查询”语义）；
 * - MySQL / MariaDB：`KILL QUERY <id>` / `KILL <id>`；
 * - 其余引擎抛出明确错误（不支持终止会话）。
 */
export function buildKillSessionPreviewSql(
  kind: ConnectionKind,
  sessionId: string,
  queryOnly: boolean,
): string {
  const cleaned = sessionId.trim();
  if (kind === "clickhouse") {
    if (!CLICKHOUSE_QUERY_ID_RE.test(cleaned)) {
      throw new Error(
        `非法 ClickHouse query_id：\`${sessionId}\`，仅允许 1-255 位 ASCII 字母、数字、下划线与连字符`,
      );
    }
    return `KILL QUERY WHERE query_id = '${cleaned}'`;
  }
  if (kind === "postgres") {
    const pid = parsePositiveSessionId("PostgreSQL PID", cleaned);
    return queryOnly ? `SELECT pg_cancel_backend(${pid})` : `SELECT pg_terminate_backend(${pid})`;
  }
  if (kind === "sqlserver") {
    const spid = parsePositiveSessionId("SQL Server SPID", cleaned);
    if (queryOnly) {
      throw new Error("SQL Server 不支持仅中断查询（KILL 会终止整个会话），请使用「断开会话」");
    }
    return `KILL ${spid}`;
  }
  if (kind === "mysql" || kind === "mariadb") {
    const id = parsePositiveSessionId("会话 ID", cleaned);
    return queryOnly ? `KILL QUERY ${id}` : `KILL ${id}`;
  }
  throw new Error(`当前连接类型（${kind}）不支持终止会话`);
}

/** 生成「中断查询 / 断开会话」按钮提示文案，按各引擎真实执行语义区分。 */
export function killSessionActionTitle(kind: ConnectionKind, queryOnly: boolean): string {
  if (kind === "postgres") {
    return queryOnly
      ? "取消当前查询（pg_cancel_backend，保留连接，需风控确认）"
      : "强制断开会话连接（pg_terminate_backend，L2 高危风控）";
  }
  if (kind === "sqlserver") {
    return queryOnly
      ? "SQL Server 不支持仅中断查询（KILL <spid> 会终止整个会话）"
      : "强制断开会话连接（KILL <spid> 终止整个会话，L2 高危风控）";
  }
  if (kind === "clickhouse") {
    return queryOnly
      ? "按 query_id 终止当前查询（KILL QUERY WHERE query_id = ...，需风控确认）"
      : "按 query_id 强制终止查询（KILL QUERY WHERE query_id = ...，L2 高危风控）";
  }
  return queryOnly
    ? "中止当前查询（KILL QUERY，保留连接，需风控确认）"
    : "强制断开会话连接（KILL，L2 高危风控）";
}
