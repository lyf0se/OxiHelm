import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionMonitorDrawer } from "./SessionMonitorDrawer";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    dbListSessions: vi.fn(),
    assessCommandRisk: vi.fn(),
    dbKillSession: vi.fn(),
  },
}));

const sqlserverConn: ConnectionSummary = {
  id: "conn-mssql-1",
  name: "prod_orders_mssql",
  kind: "sqlserver",
  env: "prod",
  host: "127.0.0.1",
  port: 1433,
  username: "sa",
  database: "orders",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(oxiBridge.dbListSessions).mockResolvedValue({
    engine: "sqlserver",
    elapsedMs: 5,
    message: "已获取 1 个 SQL Server 用户会话",
    sessions: [
      {
        sessionId: "52",
        user: "app",
        host: "web-01",
        database: "orders",
        command: "SELECT",
        state: "running",
        durationSecs: 30,
        query: "SELECT * FROM orders",
        isCurrent: false,
        isSlow: true,
      },
    ],
  });
});

describe("P0-10 SQL Server 会话监控：不存在「仅中断查询」语义", () => {
  it("不展示「中断查询」按钮，仅提供会终止会话的「断开会话」（KILL <spid>）", async () => {
    render(
      <SessionMonitorDrawer
        connection={sqlserverConn}
        activeDatabase="orders"
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRequestRisk={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText("#52")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /中断查询/ })).not.toBeInTheDocument();
    const killBtn = screen.getByRole("button", { name: /断开会话/ });
    expect(killBtn).toHaveAttribute("title", expect.stringContaining("终止整个会话"));

    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l2_destructive",
      summary: "高危破坏性操作（红线拦截）",
      reasons: ["生产环境红线"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "prod_orders_mssql",
      detectedActions: ["KILL"],
    });
    fireEvent.click(killBtn);
    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "sql",
        command: "KILL 52",
        env: "prod",
        targetName: "prod_orders_mssql",
      });
    });
  });

  it("P2 只读连接禁用会话监控的中断查询/断开会话按钮并附 Tooltip，点击不触发风控评估", async () => {
    const readOnlyMysql: ConnectionSummary = {
      ...sqlserverConn,
      id: "conn-mysql-ro",
      name: "只读 MySQL",
      kind: "mysql",
      env: "dev",
      readOnly: true,
    };
    render(
      <SessionMonitorDrawer
        connection={readOnlyMysql}
        activeDatabase="orders"
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRequestRisk={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText("#52")).toBeInTheDocument());
    const interruptBtn = screen.getByRole("button", { name: /中断查询/ });
    const killBtn = screen.getByRole("button", { name: /断开会话/ });
    expect(interruptBtn).toBeDisabled();
    expect(killBtn).toBeDisabled();
    expect(interruptBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    expect(killBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    fireEvent.click(interruptBtn);
    fireEvent.click(killBtn);
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
    expect(oxiBridge.dbKillSession).not.toHaveBeenCalled();
  });
});
