import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MultiResultAndTxPanel } from "./MultiResultAndTxPanel";
import { oxiBridge } from "../../lib/bridge";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    assessCommandRisk: vi.fn(),
    dbExecuteMultiResult: vi.fn(),
    dbBeginTransaction: vi.fn(),
    dbExecuteInTransaction: vi.fn(),
    dbCommitTransaction: vi.fn(),
    dbRollbackTransaction: vi.fn(),
  },
}));

const l2Assessment = {
  level: "l2_destructive" as const,
  summary: "高危破坏性操作（红线拦截）",
  reasons: ["高危警告：DELETE 语句缺少 WHERE 条件，可能清空整张表数据！"],
  requiresConfirmation: true,
  requiredConfirmPhrase: "prod_orders",
  detectedActions: ["DELETE"],
};

const l0Assessment = {
  level: "l0_read_only" as const,
  summary: "只读安全操作",
  reasons: ["已通过本地静态解析，未检测到数据变更或破坏性指令"],
  requiresConfirmation: false,
  requiredConfirmPhrase: null,
  detectedActions: ["SELECT"],
};

describe("P0-3 MultiResultAndTxPanel 风控上下文透传与多结果集", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("透传真实 env/targetName/dialect 并复用 RiskConfirmModal 完成 L2 口令确认", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l2Assessment);
    vi.mocked(oxiBridge.dbExecuteMultiResult).mockResolvedValue({
      results: [{ columns: ["id"], rows: [[1]], affectedRows: 0 }],
      elapsedMs: 3,
      message: "原生执行完成",
    });

    render(
      <MultiResultAndTxPanel
        connectionId="conn-prod"
        database="orders"
        defaultSql="DELETE FROM orders"
        connectionEnv="prod"
        connectionName="prod_orders"
        connectionKind="postgres"
      />,
    );

    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    fireEvent.click(screen.getByRole("button", { name: "原生多结果执行" }));

    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "sql",
        command: "DELETE FROM orders",
        env: "prod",
        targetName: "prod_orders",
        dialect: "postgres",
      });
    });

    // 复用统一 RiskConfirmModal（而非自造简易弹窗）
    expect(await screen.findByText("AI 执行前本地安全复核")).toBeInTheDocument();
    expect(screen.getAllByText("prod_orders").length).toBeGreaterThan(0);
    expect(screen.getByText("PROD")).toBeInTheDocument();
    expect(screen.queryByText("执行 SQL 风控确认")).not.toBeInTheDocument();

    const confirmBtn = screen.getByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmBtn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("请输入 prod_orders"), {
      target: { value: "prod_orders" },
    });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(oxiBridge.dbExecuteMultiResult).toHaveBeenCalledWith({
        connectionId: "conn-prod",
        database: "orders",
        sql: "DELETE FROM orders",
        confirmed: true,
        confirmPhrase: "prod_orders",
      });
    });
  });

  it("事务内执行返回全部结果集且不再硬截断 50 行", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l0Assessment);
    vi.mocked(oxiBridge.dbBeginTransaction).mockResolvedValue({
      txId: "tx_1",
      connectionId: "conn-dev",
      database: null,
    });
    const manyRows = Array.from({ length: 60 }, (_, i) => [`row-${i}`]);
    vi.mocked(oxiBridge.dbExecuteInTransaction).mockResolvedValue({
      results: [
        { columns: ["name"], rows: manyRows, affectedRows: 0 },
        { columns: ["total"], rows: [[2]], affectedRows: 0 },
      ],
      elapsedMs: 5,
      message: "事务内执行完成（未提交，共 2 个结果集，5 ms）",
    });

    render(
      <MultiResultAndTxPanel
        connectionId="conn-dev"
        defaultSql="SELECT name FROM users; SELECT 2 AS total;"
        connectionEnv="dev"
        connectionName="dev_pg"
        connectionKind="postgres"
      />,
    );

    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    fireEvent.click(screen.getByRole("button", { name: "开启事务 BEGIN" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "在事务中执行" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "在事务中执行" }));

    await waitFor(() => {
      expect(oxiBridge.dbExecuteInTransaction).toHaveBeenCalledWith({
        txId: "tx_1",
        connectionId: "conn-dev",
        sql: "SELECT name FROM users; SELECT 2 AS total;",
        confirmed: false,
        confirmPhrase: null,
      });
    });

    expect(await screen.findByRole("button", { name: /结果 1/ })).toBeInTheDocument();
    const tab2 = screen.getByRole("button", { name: /结果 2/ });
    expect(screen.getByText("row-59")).toBeInTheDocument();
    fireEvent.click(tab2);
    const table = screen.getByRole("table");
    expect(within(table).getByText("2")).toBeInTheDocument();
  });

  it("事务会话绑定连接：切换连接卸载面板时自动回滚，不在新连接上下文复用旧事务", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l0Assessment);
    vi.mocked(oxiBridge.dbBeginTransaction).mockResolvedValue({
      txId: "tx_A",
      connectionId: "conn-A",
      database: null,
    });
    vi.mocked(oxiBridge.dbRollbackTransaction).mockResolvedValue({
      txId: "tx_A",
      action: "rollback",
      message: "事务 tx_A 已回滚",
    });

    const viewA = render(
      <MultiResultAndTxPanel
        connectionId="conn-A"
        defaultSql="SELECT 1"
        connectionEnv="dev"
        connectionName="dev_a"
        connectionKind="sqlite"
      />,
    );
    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    fireEvent.click(screen.getByRole("button", { name: "开启事务 BEGIN" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "在事务中执行" })).toBeInTheDocument();
    });

    // 模拟切换到连接 B：按 connectionId 作为 key 重挂载，旧面板卸载触发自动回滚
    viewA.unmount();
    await waitFor(() => {
      expect(oxiBridge.dbRollbackTransaction).toHaveBeenCalledWith("tx_A");
    });
    expect(oxiBridge.dbExecuteInTransaction).not.toHaveBeenCalled();

    // 连接 B 的新面板不再持有 A 的事务，只能重新 BEGIN
    vi.mocked(oxiBridge.dbBeginTransaction).mockResolvedValue({
      txId: "tx_B",
      connectionId: "conn-B",
      database: null,
    });
    render(
      <MultiResultAndTxPanel
        key="conn-B"
        connectionId="conn-B"
        defaultSql="SELECT 2"
        connectionEnv="dev"
        connectionName="dev_b"
        connectionKind="sqlite"
      />,
    );
    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    expect(screen.getByRole("button", { name: "开启事务 BEGIN" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在事务中执行" })).not.toBeInTheDocument();
  });

  it("BEGIN 请求未返回时卸载面板：异步返回后立即回滚，避免事务会话泄漏", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l0Assessment);
    type BeginInfo = { txId: string; connectionId: string; database: null };
    let resolveBegin: (value: BeginInfo) => void = () => {};
    vi.mocked(oxiBridge.dbBeginTransaction).mockImplementation(
      () =>
        new Promise<BeginInfo>((resolve) => {
          resolveBegin = resolve;
        }),
    );
    vi.mocked(oxiBridge.dbRollbackTransaction).mockResolvedValue({
      txId: "tx_pending",
      action: "rollback",
      message: "已回滚",
    });

    const view = render(
      <MultiResultAndTxPanel
        connectionId="conn-A"
        defaultSql="SELECT 1"
        connectionEnv="dev"
        connectionName="dev_a"
        connectionKind="sqlite"
      />,
    );
    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    fireEvent.click(screen.getByRole("button", { name: "开启事务 BEGIN" }));
    await waitFor(() => {
      expect(oxiBridge.dbBeginTransaction).toHaveBeenCalledWith("conn-A", null);
    });

    // 请求仍在途时卸载（切换到连接 B），随后服务端才返回 txId
    view.unmount();
    resolveBegin({ txId: "tx_pending", connectionId: "conn-A", database: null });

    await waitFor(() => {
      expect(oxiBridge.dbRollbackTransaction).toHaveBeenCalledWith("tx_pending");
    });
  });

  it("P2 只读连接禁用「开启事务 BEGIN」并附 Tooltip，点击不调用 dbBeginTransaction", () => {
    render(
      <MultiResultAndTxPanel
        connectionId="conn-ro"
        defaultSql="SELECT 1"
        connectionEnv="dev"
        connectionName="只读库"
        connectionKind="postgres"
        readOnly
      />,
    );
    fireEvent.click(screen.getByText("原生多结果集 / 手动事务"));
    const beginBtn = screen.getByRole("button", { name: "开启事务 BEGIN" });
    expect(beginBtn).toBeDisabled();
    expect(beginBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    fireEvent.click(beginBtn);
    expect(oxiBridge.dbBeginTransaction).not.toHaveBeenCalled();
  });

});
describe("P1-4 多结果/事务面板受控融合", () => {
  it("hideToggle + open + onMultiResult：结果回传主结果区统一渲染，组件内不再重复渲染表格", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l0Assessment);
    vi.mocked(oxiBridge.dbExecuteMultiResult).mockResolvedValue({
      results: [{ columns: ["id"], rows: [[1]], affectedRows: 0 }],
      elapsedMs: 4,
      message: "原生执行完成",
    });
    const onMultiResult = vi.fn();
    render(
      <MultiResultAndTxPanel
        connectionId="conn-dev"
        database="app"
        defaultSql="SELECT 1 AS id"
        connectionEnv="dev"
        connectionName="dev_pg"
        connectionKind="postgres"
        open
        hideToggle
        onMultiResult={onMultiResult}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "原生多结果执行" }));
    await waitFor(() => {
      expect(onMultiResult).toHaveBeenCalledWith(
        expect.objectContaining({ message: "原生执行完成" }),
        { source: "multi", sql: "SELECT 1 AS id" },
      );
    });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/结果 1 \(1行\)/)).not.toBeInTheDocument();
  });

  it("事务内执行结果以 source=tx 回传；受控收起时保持挂载，重新展开后事务仍有效且卸载才回滚", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l0Assessment);
    vi.mocked(oxiBridge.dbBeginTransaction).mockResolvedValue({
      txId: "tx_ctrl",
      connectionId: "conn-dev",
      database: null,
    });
    vi.mocked(oxiBridge.dbExecuteInTransaction).mockResolvedValue({
      results: [{ columns: ["n"], rows: [[1], [2]], affectedRows: 0 }],
      elapsedMs: 2,
      message: "事务内执行完成",
    });
    vi.mocked(oxiBridge.dbRollbackTransaction).mockResolvedValue({
      txId: "tx_ctrl",
      action: "rollback",
      message: "已回滚",
    });
    const onMultiResult = vi.fn();
    const baseProps = {
      connectionId: "conn-dev",
      defaultSql: "SELECT n FROM t",
      connectionEnv: "dev" as const,
      connectionName: "dev_pg",
      connectionKind: "postgres" as const,
      hideToggle: true,
      onMultiResult,
    };
    const view = render(<MultiResultAndTxPanel {...baseProps} open />);
    fireEvent.click(screen.getByRole("button", { name: "开启事务 BEGIN" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "在事务中执行" })).toBeInTheDocument();
    });

    // 收起工作区：DOM 消失但组件仍挂载，事务不回滚
    view.rerender(<MultiResultAndTxPanel {...baseProps} open={false} />);
    expect(document.querySelector("[data-multi-workspace]")).toBeNull();
    expect(oxiBridge.dbRollbackTransaction).not.toHaveBeenCalled();

    view.rerender(<MultiResultAndTxPanel {...baseProps} open />);
    fireEvent.click(screen.getByRole("button", { name: "在事务中执行" }));
    await waitFor(() => {
      expect(onMultiResult).toHaveBeenCalledWith(
        expect.objectContaining({ message: "事务内执行完成" }),
        { source: "tx", sql: "SELECT n FROM t" },
      );
    });

    view.unmount();
    await waitFor(() => {
      expect(oxiBridge.dbRollbackTransaction).toHaveBeenCalledWith("tx_ctrl");
    });
  });
});
