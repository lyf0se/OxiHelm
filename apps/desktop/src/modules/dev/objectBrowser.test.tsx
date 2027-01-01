import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectBrowserModal } from "./ObjectBrowserModal";
import { oxiBridge } from "../../lib/bridge";
import {
  buildBatchCopyText,
  buildBatchDefinitionText,
  buildBatchSqlExport,
  buildBatchSqlExportFilename,
  buildDropObjectSql,
  buildObjectInventoryMarkdown,
  buildObjectSummary,
  collectObjects,
  filterObjects,
  objectIdentity,
  planBatchDrop,
} from "./objectBrowser";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbTableStructure,
} from "../../types/oxihelm";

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


describe("P2-3 对象浏览器批量删除与 SQL 文件导出", () => {
  const mysqlConn: ConnectionSummary = {
    id: "conn-mysql",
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

  it("PostgreSQL 触发器 DROP 携带 ON 所属表；缺少 parentTable 时显式跳过", () => {
    const schema: DbDatabaseNode = {
      name: "public",
      tables: [],
      objects: [
        {
          name: "trg_audit",
          objectType: "TRIGGER",
          parentTable: "public.orders",
          definition: "CREATE TRIGGER trg_audit AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION fn();",
        },
        { name: "trg_orphan", objectType: "TRIGGER", definition: "CREATE TRIGGER trg_orphan ..." },
      ],
    };
    const items = collectObjects(schema);
    const trigger = items.find((item) => item.name === "trg_audit");
    expect(trigger?.parentTable).toBe("public.orders");
    expect(trigger && buildDropObjectSql("postgres", "public", trigger)).toBe(
      'DROP TRIGGER "trg_audit" ON "public"."orders";',
    );
    const orphan = items.find((item) => item.name === "trg_orphan");
    expect(orphan && buildDropObjectSql("postgres", "public", orphan)).toBeNull();
    const plan = planBatchDrop("postgres", "public", orphan ? [orphan] : []);
    expect(plan.statements).toHaveLength(0);
    expect(plan.skipped[0].reason).toContain("所属表");
    expect(plan.skipped[0].reason).toContain("DROP TRIGGER");
  });

  it("buildDropObjectSql 按方言与对象类型生成 DROP，不支持项显式返回 null", () => {
    expect(buildDropObjectSql("mysql", "shop", { name: "orders", objectType: "TABLE" })).toBe(
      "DROP TABLE `shop`.`orders`;",
    );
    expect(buildDropObjectSql("postgres", "public", { name: "public.v_orders", objectType: "VIEW" })).toBe(
      'DROP VIEW "public"."v_orders";',
    );
    expect(buildDropObjectSql("sqlserver", "dbo", { name: "dbo.trg_audit", objectType: "TRIGGER" })).toBe(
      "DROP TRIGGER [dbo].[trg_audit];",
    );
    expect(buildDropObjectSql("mysql", "shop", { name: "fn_discount", objectType: "FUNCTION" })).toBe(
      "DROP FUNCTION `shop`.`fn_discount`;",
    );
    expect(buildDropObjectSql("mysql", "shop", { name: "ev_cleanup", objectType: "EVENT" })).toBe(
      "DROP EVENT `shop`.`ev_cleanup`;",
    );
    expect(buildDropObjectSql("mariadb", "shop", { name: "seq_order_no", objectType: "SEQUENCE" })).toBe(
      "DROP SEQUENCE `shop`.`seq_order_no`;",
    );
    // 不支持组合显式拒绝（绝不静默生成非法 SQL）
    expect(buildDropObjectSql("sqlite", "main", { name: "fn_x", objectType: "FUNCTION" })).toBeNull();
    expect(buildDropObjectSql("mysql", "shop", { name: "seq_order_no", objectType: "SEQUENCE" })).toBeNull();
    expect(buildDropObjectSql("postgres", "public", { name: "ev_cleanup", objectType: "EVENT" })).toBeNull();
    expect(buildDropObjectSql("redis", "0", { name: "k", objectType: "TABLE" })).toBeNull();
  });

  it("planBatchDrop 保留顺序并标注跳过原因；buildBatchSqlExport 拼装可执行定义与占位说明", () => {
    const items = collectObjects(SCHEMA, STRUCTURES);
    const plan = planBatchDrop("sqlite", "main", items);
    expect(plan.statements.map((stmt) => stmt.sql)).toContain('DROP TABLE "orders";');
    expect(plan.statements.map((stmt) => stmt.sql)).toContain('DROP TRIGGER "trg_orders_ai";');
    const skippedNames = plan.skipped.map((item) => item.name);
    expect(skippedNames).toContain("fn_discount");
    expect(skippedNames).toContain("ev_cleanup");
    expect(skippedNames).toContain("seq_order_no");
    expect(plan.skipped.every((item) => item.reason.includes("不支持"))).toBe(true);

    const exported = buildBatchSqlExport([
      { name: "orders", objectType: "TABLE", ddl: "CREATE TABLE orders (id INT)" },
      { name: "v_orders", objectType: "VIEW", ddl: "CREATE VIEW v_orders AS SELECT 1;" },
      { name: "fn_discount", objectType: "FUNCTION", ddl: null },
    ]);
    expect(exported).toContain("-- OxiHelm 对象批量导出");
    expect(exported).toContain("-- 对象数量：3");
    expect(exported).toContain("-- TABLE orders\nCREATE TABLE orders (id INT);");
    expect(exported).toContain("-- VIEW v_orders\nCREATE VIEW v_orders AS SELECT 1;");
    expect(exported).toContain("-- FUNCTION fn_discount\n-- 暂无 DDL / 定义文本");
    expect(buildBatchSqlExportFilename("测试/MySQL", "shop prod")).toBe(
      "oxihelm_objects_MySQL_shop_prod.sql",
    );
  });

  it("导出 SQL 文件：选中对象优先生成下载，未选中时导出当前筛选结果", () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:objects-mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    let downloaded = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = this.download;
    });

    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        connection={mysqlConn}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 orders" }));
    fireEvent.click(screen.getByRole("button", { name: /导出 SQL 文件/ }));
    expect(downloaded).toBe("oxihelm_objects_MySQL_shop.sql");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob.type).toContain("text/plain");
    expect(screen.getByRole("status")).toHaveTextContent("已导出 SQL 文件：oxihelm_objects_MySQL_shop.sql（1 个对象）");
  });

  it("批量删除：一次性风控确认后逐对象执行，单对象失败不中断其余对象并仅移除成功项", async () => {
    const riskSpy = vi.spyOn(oxiBridge, "assessCommandRisk").mockResolvedValue({
      level: "l2_destructive",
      summary: "DROP 高危",
      reasons: [],
      requiresConfirmation: true,
      requiredConfirmPhrase: "测试 MySQL",
      detectedActions: ["DROP"],
    });
    const execSpy = vi
      .spyOn(oxiBridge, "dbExecuteQuery")
      .mockResolvedValueOnce({
        columns: [],
        rows: [],
        affectedRows: 0,
        elapsedMs: 1,
        truncated: false,
        message: "ok",
      })
      .mockRejectedValueOnce(new Error("permission denied"));
    const onRequestRisk = vi.fn(
      (
        _req: unknown,
        _assessment: unknown,
        run: (phrase?: string) => Promise<void>,
      ) => {
        void run("测试 MySQL");
      },
    );

    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        connection={mysqlConn}
        onRequestRisk={onRequestRisk}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 orders" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 v_orders" }));
    fireEvent.click(screen.getByRole("button", { name: /删除选中对象/ }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("批量删除完成：成功 1，失败 1");
    });
    expect(riskSpy).toHaveBeenCalledTimes(1);
    expect(riskSpy).toHaveBeenCalledWith({
      domain: "sql",
      command: "DROP TABLE `shop`.`orders`;\nDROP VIEW `shop`.`v_orders`;",
      env: "dev",
      targetName: "测试 MySQL",
    });
    expect(onRequestRisk).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy).toHaveBeenNthCalledWith(1, {
      connectionId: "conn-mysql",
      database: "shop",
      sql: "DROP TABLE `shop`.`orders`;",
      confirmed: true,
      confirmPhrase: "测试 MySQL",
    });
    expect(execSpy).toHaveBeenNthCalledWith(2, {
      connectionId: "conn-mysql",
      database: "shop",
      sql: "DROP VIEW `shop`.`v_orders`;",
      confirmed: true,
      confirmPhrase: "测试 MySQL",
    });
    // 成功的 orders 从列表移除，失败的 v_orders 保留可见并报告原因
    expect(screen.queryByTestId("object-row-TABLE:orders")).not.toBeInTheDocument();
    expect(screen.getByTestId("object-row-VIEW:v_orders")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("v_orders（permission denied）");
  });

  it("只读连接禁用批量删除并阻止执行", () => {
    render(
      <ObjectBrowserModal
        connName="测试 MySQL"
        database="shop"
        schema={SCHEMA}
        structures={STRUCTURES}
        connection={{ ...mysqlConn, readOnly: true }}
        onRequestRisk={vi.fn()}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 orders" }));
    expect(screen.getByRole("button", { name: /删除选中对象/ })).toBeDisabled();
  });
});
