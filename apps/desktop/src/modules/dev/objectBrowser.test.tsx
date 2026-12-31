import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectBrowserModal } from "./ObjectBrowserModal";
import {
  buildBatchCopyText,
  buildBatchDefinitionText,
  buildObjectInventoryMarkdown,
  buildObjectSummary,
  collectObjects,
  filterObjects,
  objectIdentity,
} from "./objectBrowser";
import type { DbDatabaseNode, DbTableStructure } from "../../types/oxihelm";

const STRUCTURES: DbTableStructure[] = [
  {
    database: "shop",
    table: "orders",
    columns: [
      {
        name: "id",
        dataType: "BIGINT",
        nullable: false,
        isPrimaryKey: true,
        comment: "主键",
      },
      { name: "amount", dataType: "DECIMAL(10,2)", nullable: true, isPrimaryKey: false },
    ],
    indexes: [
      { name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true },
      { name: "idx_amount", columns: ["amount"], isUnique: false, isPrimary: false },
    ],
    foreignKeys: [
      {
        name: "fk_orders_user",
        columns: ["user_id"],
        referencedTable: "users",
        referencedColumns: ["id"],
      },
    ],
    ddl: "CREATE TABLE orders (id BIGINT PRIMARY KEY);",
  },
  {
    database: "other_db",
    table: "orders",
    columns: [],
    ddl: "CREATE TABLE other_db.orders (x INT);",
  },
];

const SCHEMA: DbDatabaseNode = {
  name: "shop",
  tables: [
    { name: "orders", tableType: "BASE TABLE", rowEstimate: 120, comment: "订单主表" },
    { name: "v_orders", tableType: "VIEW", rowEstimate: null, comment: "订单视图" },
    { name: "users", tableType: "TABLE", rowEstimate: 35, comment: null },
  ],
  objects: [
    {
      name: "fn_discount",
      objectType: "FUNCTION",
      definition: "CREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;",
      comment: "计算折扣",
    },
    {
      name: "sp_refresh",
      objectType: "PROCEDURE",
      definition: "CREATE PROCEDURE sp_refresh() BEGIN SELECT 1; END;",
      comment: null,
    },
    { name: "trg_orders_ai", objectType: "TRIGGER", definition: "CREATE TRIGGER trg_orders_ai ..." },
    { name: "seq_order_no", objectType: "SEQUENCE", definition: "CREATE SEQUENCE seq_order_no;" },
    { name: "ev_cleanup", objectType: "EVENT", definition: "CREATE EVENT ev_cleanup ..." },
  ],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("objectBrowser 纯函数", () => {
  it("collectObjects 合并表与对象并挂载结构元数据，忽略其他库结构且去重", () => {
    const items = collectObjects(SCHEMA, STRUCTURES);
    expect(items).toHaveLength(8);
    expect(new Set(items.map(objectIdentity)).size).toBe(8);

    const orders = items.find((item) => item.name === "orders");
    expect(orders).toMatchObject({
      name: "orders",
      objectType: "TABLE",
      rowEstimate: 120,
      comment: "订单主表",
      ddl: "CREATE TABLE orders (id BIGINT PRIMARY KEY);",
    });
    expect(orders?.columns).toHaveLength(2);
    expect(orders?.indexes).toHaveLength(2);
    expect(orders?.foreignKeys?.[0].referencedTable).toBe("users");

    const view = items.find((item) => item.name === "v_orders");
    expect(view?.objectType).toBe("VIEW");
    const fn = items.find((item) => item.name === "fn_discount");
    expect(fn?.objectType).toBe("FUNCTION");
    expect(fn?.ddl).toContain("CREATE FUNCTION");

    const duplicated = collectObjects({
      name: "shop",
      tables: [],
      objects: [
        { name: "orders", objectType: "TABLE", comment: "重复条目" },
        { name: "weird", objectType: "CUSTOM_TYPE" },
      ],
    });
    expect(duplicated).toHaveLength(2);
    expect(duplicated.find((item) => item.name === "weird")?.objectType).toBe("OTHER");
    expect(collectObjects({ name: "shop", tables: SCHEMA.tables }, STRUCTURES)[0].ddl).toBe(
      "CREATE TABLE orders (id BIGINT PRIMARY KEY);",
    );
  });

  it("filterObjects 支持类型、例程、名称/注释关键字与名称/行数排序", () => {
    const all = collectObjects(SCHEMA, STRUCTURES);

    expect(filterObjects(all, { type: "TABLE" }).map((item) => item.name)).toEqual([
      "orders",
      "users",
    ]);
    expect(filterObjects(all, { type: "ROUTINE" }).map((item) => item.name)).toEqual([
      "fn_discount",
      "sp_refresh",
    ]);
    expect(filterObjects(all, { type: "EVENT" }).map((item) => item.name)).toEqual(["ev_cleanup"]);
    expect(filterObjects(all, { keyword: "折扣" }).map((item) => item.name)).toEqual([
      "fn_discount",
    ]);
    expect(filterObjects(all, { keyword: "ORDERS" }).map((item) => item.name)).toEqual([
      "orders",
      "trg_orders_ai",
      "v_orders",
    ]);

    expect(filterObjects(all, { sortBy: "name", sortDirection: "desc" })[0].name).toBe("v_orders");
    expect(filterObjects(all, { sortBy: "rows", sortDirection: "desc" }).map((i) => i.name)).toEqual([
      "orders",
      "users",
      "ev_cleanup",
      "fn_discount",
      "seq_order_no",
      "sp_refresh",
      "trg_orders_ai",
      "v_orders",
    ]);
    expect(filterObjects(all, { sortBy: "rows", sortDirection: "asc" }).slice(0, 2).map((i) => i.name)).toEqual([
      "users",
      "orders",
    ]);
  });

  it("buildObjectSummary 统计各类型数量与例程合计", () => {
    const summary = buildObjectSummary(collectObjects(SCHEMA, STRUCTURES));
    expect(summary.total).toBe(8);
    expect(summary.byType.TABLE).toBe(2);
    expect(summary.byType.VIEW).toBe(1);
    expect(summary.byType.FUNCTION).toBe(1);
    expect(summary.byType.PROCEDURE).toBe(1);
    expect(summary.byType.TRIGGER).toBe(1);
    expect(summary.byType.SEQUENCE).toBe(1);
    expect(summary.byType.EVENT).toBe(1);
    expect(summary.routines).toBe(2);
  });

  it("批量复制文本与 Markdown 清单生成均为只读纯文本", () => {
    const items = collectObjects(SCHEMA, STRUCTURES).filter((item) =>
      ["orders", "fn_discount"].includes(item.name),
    );

    expect(buildBatchCopyText([...items, items[0]])).toBe("orders\nfn_discount");
    expect(buildBatchDefinitionText(items)).toBe(
      "-- TABLE orders\nCREATE TABLE orders (id BIGINT PRIMARY KEY);\n\n" +
        "-- FUNCTION fn_discount\nCREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;",
    );
    expect(buildBatchDefinitionText([{ name: "empty", objectType: "VIEW" }])).toBe(
      "-- VIEW empty\n-- 暂无定义",
    );

    const markdown = buildObjectInventoryMarkdown(items, {
      connName: "测试库",
      database: "shop",
    });
    expect(markdown).toContain("# 对象清单：测试库 / shop");
    expect(markdown).toContain("共 2 个对象");
    expect(markdown).toContain("| 表 | orders | 订单主表 | 120 | 2 |");
    expect(markdown).toContain("| 函数 | fn_discount | 计算折扣 | — | — |");
    expect(
      buildObjectInventoryMarkdown([{ name: "a|b", objectType: "TABLE", comment: "x|y" }], {
        connName: "c",
        database: "d",
      }),
    ).toContain("| 表 | a\\|b | x\\|y | — | — |");
  });
});

describe("ObjectBrowserModal 交互", () => {
  it("支持列表/网格视图切换、类型筛选、关键字搜索与排序", () => {
    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole("dialog", { name: "对象浏览器" })).toBeInTheDocument();
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全部 8" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.queryByTestId("object-row-TABLE:orders")).not.toBeInTheDocument();
    expect(screen.getByTestId("object-card-TABLE:orders")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    expect(screen.getByTestId("object-row-TABLE:orders")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "例程 2" }));
    expect(screen.getByTestId("object-row-FUNCTION:fn_discount")).toBeInTheDocument();
    expect(screen.getByTestId("object-row-PROCEDURE:sp_refresh")).toBeInTheDocument();
    expect(screen.queryByTestId("object-row-TABLE:orders")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("搜索对象名称或注释"), {
      target: { value: "refresh" },
    });
    expect(screen.getByTestId("object-row-PROCEDURE:sp_refresh")).toBeInTheDocument();
    expect(screen.queryByTestId("object-row-FUNCTION:fn_discount")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部 8" }));
    fireEvent.change(screen.getByLabelText("搜索对象名称或注释"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("排序方式"), { target: { value: "rows:desc" } });
    const rows = screen.getAllByTestId(/^object-row-/);
    expect(rows[0]).toHaveTextContent("orders");
    expect(rows[1]).toHaveTextContent("users");
  });

  it("支持多选、全选当前筛选结果与批量只读复制", async () => {
    const onCopyText = vi.fn().mockResolvedValue(undefined);
    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        onCopyText={onCopyText}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 orders" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 fn_discount" }));
    expect(screen.getByText("已选 2 / 当前 8")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "复制选中名称" }));
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith("orders\nfn_discount", "选中对象名称");
    });

    fireEvent.click(screen.getByRole("button", { name: "复制选中定义" }));
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith(
        "-- TABLE orders\nCREATE TABLE orders (id BIGINT PRIMARY KEY);\n\n" +
          "-- FUNCTION fn_discount\nCREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;",
        "选中对象定义",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "导出 Markdown 清单" }));
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith(
        expect.stringContaining("| 表 | orders | 订单主表 | 120 | 2 |"),
        "对象清单（Markdown）",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "表 2" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "全选当前筛选结果" }));
    expect(screen.getByRole("checkbox", { name: "选择 orders" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 users" })).toBeChecked();
    expect(screen.getByText("已选 3 / 当前 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "全选当前筛选结果" }));
    expect(screen.getByRole("checkbox", { name: "选择 orders" })).not.toBeChecked();
    expect(screen.getByText("已选 1 / 当前 2")).toBeInTheDocument();
  });

  it("单击展示字段/索引/外键/DDL 详情，双击表或视图回调 onOpenTable", async () => {
    const onOpenTable = vi.fn();
    const onCopyText = vi.fn().mockResolvedValue(undefined);
    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        onCopyText={onCopyText}
        onOpenTable={onOpenTable}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("字段 (2)")).toBeInTheDocument();
    expect(screen.getByText("索引 (2)")).toBeInTheDocument();
    expect(screen.getByText("外键 (1)")).toBeInTheDocument();
    expect(screen.getByText("CREATE TABLE orders (id BIGINT PRIMARY KEY);")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("object-row-FUNCTION:fn_discount"));
    expect(
      screen.getByText("CREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;"),
    ).toBeInTheDocument();
    fireEvent.doubleClick(screen.getByTestId("object-row-FUNCTION:fn_discount"));
    expect(onOpenTable).not.toHaveBeenCalled();

    fireEvent.doubleClick(screen.getByTestId("object-row-TABLE:orders"));
    expect(onOpenTable).toHaveBeenCalledWith("orders");
    fireEvent.doubleClick(screen.getByTestId("object-row-VIEW:v_orders"));
    expect(onOpenTable).toHaveBeenCalledWith("v_orders");

    fireEvent.click(screen.getByRole("button", { name: "复制定义" }));
    expect(onCopyText).toHaveBeenCalledWith(
      "CREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;",
      "「fn_discount」定义",
    );
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已复制「fn_discount」定义");
    });
  });

  it("支持 Esc 与点击遮罩关闭", () => {
    const onClose = vi.fn();
    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = screen.getByRole("dialog", { name: "对象浏览器" }).parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop as HTMLElement);
    fireEvent.click(backdrop as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
