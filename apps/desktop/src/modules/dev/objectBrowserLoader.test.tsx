import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectBrowserLoader } from "./ObjectBrowserLoader";
import { DevAnalysisModals } from "./DevAnalysisTools";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbSchemaTree,
  DbTableStructure,
} from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    dbTableStructure: vi.fn(),
    dbSchemaTree: vi.fn(),
  },
}));

const conn: ConnectionSummary = {
  id: "mysql-1",
  name: "测试 MySQL",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const SCHEMA: DbDatabaseNode = {
  name: "shop",
  tables: [
    { name: "orders", tableType: "BASE TABLE", rowEstimate: 120, comment: "订单主表" },
    { name: "users", tableType: "TABLE", rowEstimate: 35, comment: null },
  ],
  objects: [
    { name: "fn_discount", objectType: "FUNCTION", definition: "CREATE FUNCTION fn_discount ..." },
  ],
};

const STRUCTURES: DbTableStructure[] = [
  {
    database: "shop",
    table: "orders",
    columns: [
      { name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true },
      { name: "amount", dataType: "DECIMAL(10,2)", nullable: true, isPrimaryKey: false },
    ],
    indexes: [{ name: "idx_amount", columns: ["amount"], isUnique: false, isPrimary: false }],
    foreignKeys: [],
    ddl: "CREATE TABLE orders (id BIGINT PRIMARY KEY);",
  },
  {
    database: "shop",
    table: "users",
    columns: [{ name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true }],
    indexes: [],
    foreignKeys: [],
    ddl: "CREATE TABLE users (id BIGINT PRIMARY KEY);",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, _db, table) => {
    const hit = STRUCTURES.find((s) => s.table === table);
    if (!hit) throw new Error(`no structure for ${table}`);
    return hit;
  });
});

describe("P0-10 对象浏览器懒加载 structures 并展示字段/索引/DDL", () => {
  it("注入 structures 后右侧详情展示字段、索引与 DDL", async () => {
    render(
      <ObjectBrowserLoader
        connection={conn}
        database="shop"
        schema={SCHEMA}
        onClose={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    expect(oxiBridge.dbTableStructure).toHaveBeenCalledWith("mysql-1", "shop", "orders");
    expect(oxiBridge.dbTableStructure).toHaveBeenCalledWith("mysql-1", "shop", "users");
    expect(screen.getByText("字段 (2)")).toBeInTheDocument();
    expect(screen.getByText("索引 (1)")).toBeInTheDocument();
    expect(screen.getByText("CREATE TABLE orders (id BIGINT PRIMARY KEY);")).toBeInTheDocument();
    expect(screen.getAllByText("amount").length).toBeGreaterThan(0);
    expect(screen.getByText("DECIMAL(10,2)")).toBeInTheDocument();
  });

  it("单个表结构读取失败不影响其余对象展示", async () => {
    vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, _db, table) => {
      if (table === "orders") throw new Error("permission denied");
      return STRUCTURES[1];
    });
    render(
      <ObjectBrowserLoader
        connection={conn}
        database="shop"
        schema={SCHEMA}
        onClose={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    // 默认选中第一个可打开的 orders（无结构），仍可展示对象列表
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();
    expect(screen.getByTestId("object-row-TABLE:users")).toBeInTheDocument();
  });

  it("DevAnalysisModals 未传 schema 时按需拉取 schema 树后再加载结构与 DDL", async () => {
    const tree: DbSchemaTree = { databases: [SCHEMA] };
    vi.mocked(oxiBridge.dbSchemaTree).mockResolvedValue(tree);
    render(
      <DevAnalysisModals
        target={{ kind: "objects", conn, database: "shop" }}
        onClose={() => {}}
        onNotify={() => {}}
        onJumpToTable={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    expect(oxiBridge.dbSchemaTree).toHaveBeenCalledWith("mysql-1");
    expect(screen.getByText("字段 (2)")).toBeInTheDocument();
    expect(screen.getByText("CREATE TABLE orders (id BIGINT PRIMARY KEY);")).toBeInTheDocument();
  });
});
