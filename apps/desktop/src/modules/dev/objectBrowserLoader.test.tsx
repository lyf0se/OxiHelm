import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ObjectBrowserLoader,
  collectStructureTargets,
  loadObjectStructures,
} from "./ObjectBrowserLoader";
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
    dbListDatabaseObjects: vi.fn(),
    dbListDatabaseTables: vi.fn(),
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
  vi.mocked(oxiBridge.dbListDatabaseObjects).mockResolvedValue({
    name: "shop",
    tables: [],
    objects: [],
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
    // 节点已有对象，无需再按库拉取
    expect(oxiBridge.dbListDatabaseObjects).not.toHaveBeenCalled();
  });

  it("单个表结构读取失败显式告警而非静默吞错，且不影响其余对象展示", async () => {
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
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();
    expect(screen.getByTestId("object-row-TABLE:users")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("1 个对象结构读取失败");
    expect(alert).toHaveTextContent("orders");
    expect(alert).toHaveTextContent("permission denied");
  });

  it("P1 未展开数据库（后端返回空节点）会按需调用 dbListDatabaseObjects 拉取表与对象", async () => {
    const emptyNode: DbDatabaseNode = { name: "other_db", tables: [], objects: [] };
    vi.mocked(oxiBridge.dbListDatabaseObjects).mockResolvedValue({
      name: "other_db",
      tables: [
        { name: "orders", tableType: "TABLE", rowEstimate: 12, comment: "订单" },
        { name: "users", tableType: "TABLE", rowEstimate: 3, comment: null },
      ],
      objects: [
        { name: "fn_discount", objectType: "FUNCTION", definition: "CREATE FUNCTION fn_discount ..." },
      ],
    });
    vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, db, table) => ({
      ...STRUCTURES.find((s) => s.table === table)!,
      database: db ?? "other_db",
    }));
    render(
      <ObjectBrowserLoader
        connection={conn}
        database="other_db"
        schema={emptyNode}
        onClose={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    expect(oxiBridge.dbListDatabaseObjects).toHaveBeenCalledWith("mysql-1", "other_db");
    expect(screen.getByText("共 3 个对象")).toBeInTheDocument();
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();
    expect(screen.getByTestId("object-row-FUNCTION:fn_discount")).toBeInTheDocument();
    expect(screen.getByText("字段 (2)")).toBeInTheDocument();
    expect(screen.getByText("CREATE TABLE orders (id BIGINT PRIMARY KEY);")).toBeInTheDocument();
  });

  it("P2 不设 200 个结构上限：205 张表全部加载并收集", async () => {
    const count = 205;
    const tables = Array.from({ length: count }, (_, i) => ({
      name: `t_${String(i + 1).padStart(3, "0")}`,
      tableType: "TABLE",
      rowEstimate: i,
      comment: null,
    }));
    const bigSchema: DbDatabaseNode = { name: "big", tables, objects: [] };
    expect(collectStructureTargets(bigSchema)).toHaveLength(count);
    vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, _db, table) => ({
      database: "big",
      table,
      columns: [{ name: "id", dataType: "INT", nullable: false, isPrimaryKey: true }],
      indexes: [],
      foreignKeys: [],
      ddl: `CREATE TABLE ${table} (id INT);`,
    }));
    render(
      <ObjectBrowserLoader connection={conn} database="big" schema={bigSchema} onClose={() => {}} />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    expect(oxiBridge.dbTableStructure).toHaveBeenCalledTimes(count);
    expect(vi.mocked(oxiBridge.dbTableStructure).mock.calls.at(-1)?.[2]).toBe("t_205");
    expect(screen.getByText("共 205 个对象")).toBeInTheDocument();

    const result = await loadObjectStructures("mysql-1", "big", tables.map((t) => t.name));
    expect(result.structures).toHaveLength(count);
    expect(result.failures).toEqual([]);
  });

  it("P2 目标库不在 schema 树时不回退到无关库，补载后以真实库名匹配结构", async () => {
    vi.mocked(oxiBridge.dbSchemaTree).mockResolvedValue({
      databases: [
        {
          name: "other_db",
          tables: [{ name: "other_tbl", tableType: "TABLE", rowEstimate: 1, comment: null }],
          objects: [],
        },
      ],
    });
    vi.mocked(oxiBridge.dbListDatabaseObjects).mockResolvedValue({
      name: "target_db",
      tables: [{ name: "orders", tableType: "TABLE", rowEstimate: 12, comment: null }],
      objects: [],
    });
    vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, db, table) => ({
      database: db ?? "",
      table,
      columns: [
        { name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true },
        { name: "amount", dataType: "DECIMAL(10,2)", nullable: true, isPrimaryKey: false },
      ],
      indexes: [],
      foreignKeys: [],
      ddl: `CREATE TABLE ${table} (id BIGINT);`,
    }));
    render(
      <ObjectBrowserLoader
        connection={conn}
        database="target_db"
        onClose={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    });
    // 不得回退展示 other_db 的对象；补载按目标库名进行
    expect(oxiBridge.dbListDatabaseObjects).toHaveBeenCalledWith("mysql-1", "target_db");
    expect(oxiBridge.dbTableStructure).toHaveBeenCalledWith("mysql-1", "target_db", "orders");
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();
    expect(screen.queryByTestId("object-row-TABLE:other_tbl")).not.toBeInTheDocument();
    // 补载后节点名匹配，字段/DDL 不得因库名不等被丢弃
    expect(screen.getByText("字段 (2)")).toBeInTheDocument();
    expect(screen.getByText("CREATE TABLE orders (id BIGINT);")).toBeInTheDocument();
  });

  it("P2 异步竞态：旧库慢请求完成后不覆盖新库加载结果", async () => {
    let resolveSlow: (node: DbDatabaseNode) => void = () => {};
    vi.mocked(oxiBridge.dbListDatabaseObjects).mockImplementation((_connId, db) => {
      if (db === "db_a") {
        return new Promise<DbDatabaseNode>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve({
        name: "db_b",
        tables: [{ name: "b_table", tableType: "TABLE", rowEstimate: 1, comment: null }],
        objects: [],
      });
    });
    vi.mocked(oxiBridge.dbTableStructure).mockImplementation(async (_connId, db, table) => ({
      database: db ?? "",
      table,
      columns: [{ name: "id", dataType: "INT", nullable: false, isPrimaryKey: true }],
      indexes: [],
      foreignKeys: [],
      ddl: `CREATE TABLE ${table} (id INT);`,
    }));
    const emptyA: DbDatabaseNode = { name: "db_a", tables: [], objects: [] };
    const emptyB: DbDatabaseNode = { name: "db_b", tables: [], objects: [] };
    const { rerender } = render(
      <ObjectBrowserLoader connection={conn} database="db_a" schema={emptyA} onClose={() => {}} />,
    );
    await waitFor(() =>
      expect(oxiBridge.dbListDatabaseObjects).toHaveBeenCalledWith("mysql-1", "db_a"),
    );
    // 在旧请求未返回时切换到 db_b
    rerender(
      <ObjectBrowserLoader connection={conn} database="db_b" schema={emptyB} onClose={() => {}} />,
    );
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
      expect(screen.getByTestId("object-row-TABLE:b_table")).toBeInTheDocument();
    });
    // 旧库请求此时才返回：结果必须被丢弃，不能覆盖 db_b
    await act(async () => {
      resolveSlow({
        name: "db_a",
        tables: [{ name: "a_table", tableType: "TABLE", rowEstimate: 1, comment: null }],
        objects: [],
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId("object-row-TABLE:b_table")).toBeInTheDocument();
    expect(screen.queryByTestId("object-row-TABLE:a_table")).not.toBeInTheDocument();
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
