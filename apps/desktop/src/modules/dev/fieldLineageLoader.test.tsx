import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FieldLineageLoader, collectLineageHistorySql } from "./FieldLineageLoader";
import { oxiBridge } from "../../lib/bridge";
import { appendSqlHistory } from "../../lib/sqlHistory";
import type { DbFieldLineageResult } from "../../types/dbLineage";
import type { ConnectionSummary } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    dbFieldLineage: vi.fn(),
  },
}));

const conn: ConnectionSummary = {
  id: "sqlite-lineage-1",
  name: "血缘测试库",
  kind: "sqlite",
  env: "dev",
  host: "/tmp/lineage.sqlite",
  port: 0,
  username: null,
  database: "main",
  color: null,
  notes: null,
  hasSecret: false,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const RESULT: DbFieldLineageResult = {
  nodes: [
    {
      table: "v_order_summary",
      database: "main",
      kind: "view",
      columns: [
        { name: "order_id", dataType: "INTEGER", nullable: true, isPrimaryKey: false },
        { name: "customer_email", dataType: "TEXT", nullable: true, isPrimaryKey: false },
      ],
    },
  ],
  relations: [
    {
      id: "view:v_order_summary|customer_email|users|email",
      sourceTable: "v_order_summary",
      sourceColumn: "customer_email",
      sourceDataType: "TEXT",
      targetTable: "users",
      targetColumn: "email",
      targetDataType: "TEXT",
      confidence: "viewAst",
      evidenceSource: "viewAst",
      evidence: "视图 v_order_summary 定义 AST 解析：v_order_summary.customer_email ← users.email",
    },
  ],
  viewCount: 1,
  viewAstParsed: 1,
  historyQueriesParsed: 1,
  warnings: [],
};

describe("P2-3 FieldLineageLoader 调用内核 AST 血缘", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(oxiBridge.dbFieldLineage).mockReset();
  });

  it("按连接与数据库过滤本地查询历史，并把历史 SQL 透传给 db_field_lineage", async () => {
    appendSqlHistory({
      connectionId: conn.id,
      database: "main",
      sql: "SELECT o.id FROM orders o JOIN products p ON o.product_id = p.id",
      elapsedMs: 3,
      rowCount: 1,
      affectedRows: 0,
      ok: true,
    });
    appendSqlHistory({
      connectionId: conn.id,
      database: "other_db",
      sql: "SELECT * FROM other_table",
      elapsedMs: 1,
      rowCount: 0,
      affectedRows: 0,
      ok: true,
    });
    appendSqlHistory({
      connectionId: "other-conn",
      database: "main",
      sql: "SELECT * FROM nope",
      elapsedMs: 1,
      rowCount: 0,
      affectedRows: 0,
      ok: true,
    });

    expect(collectLineageHistorySql(conn.id, "main")).toEqual([
      "SELECT o.id FROM orders o JOIN products p ON o.product_id = p.id",
    ]);

    vi.mocked(oxiBridge.dbFieldLineage).mockResolvedValue(RESULT);
    render(
      <FieldLineageLoader
        connection={conn}
        database="main"
        focusTable="v_order_summary"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    expect(oxiBridge.dbFieldLineage).toHaveBeenCalledWith({
      connectionId: conn.id,
      database: "main",
      historySql: ["SELECT o.id FROM orders o JOIN products p ON o.product_id = p.id"],
    });
    expect(screen.getAllByText("视图 · AST").length).toBeGreaterThan(0);
  });

  it("后端返回错误时展示错误信息与重试按钮", async () => {
    vi.mocked(oxiBridge.dbFieldLineage).mockRejectedValue(new Error("数据库连接失败"));
    render(<FieldLineageLoader connection={conn} database="main" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/读取字段血缘失败：数据库连接失败/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /重试/ })).toBeInTheDocument();
  });
});
