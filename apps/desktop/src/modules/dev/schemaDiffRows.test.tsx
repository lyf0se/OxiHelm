import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { SchemaDiffRowsPanel } from "./SchemaDiffRowsPanel";
import {
  buildRowCountSql,
  parseRowCount,
  rowDiffStatusLabel,
  summarizeRowCounts,
} from "./schemaDiffRows";
import type { ConnectionSummary, DbQueryResult } from "../../types/oxihelm";

const sourceConn: ConnectionSummary = {
  id: "conn-dev",
  name: "dev_mysql",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  database: "shop_dev",
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const targetConn: ConnectionSummary = {
  ...sourceConn,
  id: "conn-prod",
  name: "prod_mysql",
  env: "prod",
  database: "shop_prod",
};

function countResult(value: unknown): DbQueryResult {
  return {
    columns: ["row_count"],
    rows: [[value]],
    affectedRows: 0,
    elapsedMs: 1,
    truncated: false,
    message: "ok",
  };
}

describe("P2-3 Schema Diff 数据行差异", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("buildRowCountSql / parseRowCount / summarizeRowCounts 纯函数口径正确", () => {
    expect(buildRowCountSql("mysql", "shop_dev", "users")).toBe(
      "SELECT COUNT(*) AS row_count FROM `shop_dev`.`users`;",
    );
    expect(buildRowCountSql("sqlserver", "dbo", "dbo.users")).toBe(
      "SELECT COUNT(*) AS row_count FROM [dbo].[users];",
    );
    expect(parseRowCount(countResult(120))).toBe(120);
    expect(parseRowCount(countResult("42"))).toBe(42);
    expect(parseRowCount(countResult("abc"))).toBeNull();
    expect(parseRowCount(countResult(null))).toBeNull();

    expect(summarizeRowCounts("users", 10, 10)).toEqual({
      table: "users",
      sourceCount: 10,
      targetCount: 10,
      delta: 0,
      status: "equal",
    });
    expect(summarizeRowCounts("orders", 10, 7)).toEqual({
      table: "orders",
      sourceCount: 10,
      targetCount: 7,
      delta: -3,
      status: "different",
    });
    expect(summarizeRowCounts("a", 5, null).status).toBe("onlySource");
    expect(summarizeRowCounts("b", null, 5).status).toBe("onlyTarget");
    const errored = summarizeRowCounts("c", null, null, "timeout", "denied");
    expect(errored.status).toBe("error");
    expect(errored.error).toBe("timeout；denied");
    expect(rowDiffStatusLabel("different")).toBe("行数不同");
  });

  it("组件只读执行双端 COUNT(*) 并展示差值、仅差异筛选与失败提示", async () => {
    const execSpy = vi
      .spyOn(oxiBridge, "dbExecuteQuery")
      .mockImplementation(async (input) => {
        if (input.connectionId === "conn-dev") {
          if (input.sql.includes("`orders`")) return countResult(10);
          if (input.sql.includes("`users`")) return countResult(5);
          throw new Error("source timeout");
        }
        if (input.sql.includes("`orders`")) return countResult(7);
        if (input.sql.includes("`users`")) return countResult(5);
        return countResult(1);
      });

    render(
      <SchemaDiffRowsPanel
        sourceConn={sourceConn}
        sourceDb="shop_dev"
        targetConn={targetConn}
        targetDb="shop_prod"
        tables={["users", "orders"]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /对比行数/ }));
    await waitFor(() => {
      expect(screen.getByText("行数不同")).toBeInTheDocument();
    });
    expect(execSpy).toHaveBeenCalledTimes(4);
    expect(execSpy).toHaveBeenCalledWith({
      connectionId: "conn-dev",
      database: "shop_dev",
      sql: "SELECT COUNT(*) AS row_count FROM `shop_dev`.`orders`;",
      confirmed: false,
      confirmPhrase: null,
    });
    expect(execSpy).toHaveBeenCalledWith({
      connectionId: "conn-prod",
      database: "shop_prod",
      sql: "SELECT COUNT(*) AS row_count FROM `shop_prod`.`orders`;",
      confirmed: false,
      confirmPhrase: null,
    });
    expect(screen.getByText("-3")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("一致")).toBeInTheDocument();

    // 仅显示有差异：隐藏一致表 users
    fireEvent.click(screen.getByLabelText("仅显示有差异"));
    expect(screen.queryByText("users")).not.toBeInTheDocument();
    expect(screen.getByText("orders")).toBeInTheDocument();

    // 查询失败的表记录错误并继续其余表
    vi.mocked(oxiBridge.dbExecuteQuery).mockClear();
    render(
      <SchemaDiffRowsPanel
        sourceConn={sourceConn}
        sourceDb="shop_dev"
        targetConn={targetConn}
        targetDb="shop_prod"
        tables={["broken"]}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: /对比行数/ });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => {
      expect(screen.getByText(/查询失败/)).toBeInTheDocument();
    });
    expect(screen.getByText(/source timeout/)).toBeInTheDocument();
  });
});
