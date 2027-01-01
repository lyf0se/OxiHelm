import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildCmSchema } from "./cmSchema";
import { identifierChainAt, resolveTableRefFromSchema, splitQualifiedIdentifier } from "./sqlIdentifierAt";
import { filterTableTriggers, matchesTriggerParent } from "./schemaTriggerMatch";
import { SchemaTableRow } from "./SchemaTableRow";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import type { DevTab } from "./helpers";
import type {
  ConnectionSummary,
  DbColumnMeta,
  DbObjectNode,
  DbSchemaTree,
  DbTableStructure,
} from "../../types/oxihelm";

function col(name: string, dataType: string): DbColumnMeta {
  return { name, dataType, nullable: true, isPrimaryKey: false };
}

const SCHEMA: DbSchemaTree = {
  databases: [
    {
      name: "sales",
      tables: [
        { name: "orders", tableType: "TABLE", rowEstimate: 10, comment: null },
        { name: "customers", tableType: "TABLE", rowEstimate: 5, comment: null },
      ],
    },
    {
      name: "public",
      tables: [{ name: "orders", tableType: "TABLE", rowEstimate: 20, comment: null }],
    },
  ],
};

function openedTab(tableName: string, database: string, columns: DbColumnMeta[]): DevTab {
  const structure: DbTableStructure = { database, table: tableName, columns, ddl: null };
  return {
    id: `t-${database}-${tableName}`,
    kind: "table",
    title: tableName,
    database,
    tableName,
    whereClause: "",
    orderByClause: "",
    page: 1,
    pageSize: 100,
    viewMode: "data",
    result: null,
    structure,
    loading: false,
    loadingStructure: false,
    lastSql: "",
  };
}

type CompletionShape = { label: string; detail?: string }[];
type NsRoot = Record<string, unknown>;

function dbTables(ns: NsRoot, db: string): Record<string, CompletionShape> {
  return ns[db] as Record<string, CompletionShape>;
}

describe("P1-2 buildCmSchema 跨 schema 同名表补全隔离", () => {
  it("活跃 schema(sales) 的 orders 提升到顶层且不被 public.orders 覆盖，限定补全各取所属列", () => {
    const ns = buildCmSchema(SCHEMA, [], "sales", {
      sales: { orders: [col("total", "numeric(12,2)")] },
      public: { orders: [col("note", "text")] },
    }) as unknown as NsRoot;
    const salesOrders = dbTables(ns, "sales").orders;
    const publicOrders = dbTables(ns, "public").orders;
    expect(salesOrders.map((c) => c.label)).toEqual(["total"]);
    expect(salesOrders[0].detail).toBe("numeric(12,2)");
    expect(publicOrders.map((c) => c.label)).toEqual(["note"]);
    expect(publicOrders[0].detail).toBe("text");
    // 顶层无限定补全仅来自活跃 schema，而不是被后遍历的 public 同名表覆盖
    expect((ns.orders as CompletionShape).map((c) => c.label)).toEqual(["total"]);
  });

  it("已打开标签页结构只作用于所属 schema 的同名表，不串到其它 schema", () => {
    const openedPublic = openedTab("orders", "public", [col("pk", "bigint")]);
    const ns = buildCmSchema(
      SCHEMA,
      [openedPublic],
      "sales",
      {
        sales: { orders: [col("total", "numeric")] },
        public: { orders: [col("note", "text")] },
      },
    ) as unknown as NsRoot;
    expect(dbTables(ns, "public").orders.map((c) => c.label)).toEqual(["pk", "note"]);
    expect(dbTables(ns, "sales").orders.map((c) => c.label)).toEqual(["total"]);
    expect((ns.orders as CompletionShape).map((c) => c.label)).toEqual(["total"]);
  });

  it("活跃库为 public 时顶层提升 public.orders", () => {
    const ns = buildCmSchema(SCHEMA, [], "public", {
      sales: { orders: [col("total", "numeric")] },
      public: { orders: [col("note", "text")] },
    }) as unknown as NsRoot;
    expect((ns.orders as CompletionShape).map((c) => c.label)).toEqual(["note"]);
    expect(dbTables(ns, "sales").orders.map((c) => c.label)).toEqual(["total"]);
  });
});

describe("P1-2 sqlIdentifierAt 限定表解析与引号标识符", () => {
  const ns = buildCmSchema(SCHEMA, [], "sales", {
    sales: { orders: [col("total", "numeric")] },
    public: { orders: [col("note", "text")] },
  });

  it("schema.table / schema.table.column / table.column 解析一致，未知 schema 不回退顶层同名表", () => {
    expect(resolveTableRefFromSchema(ns, ["sales", "orders"])).toEqual({
      database: "sales",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["sales", "orders", "total"])).toEqual({
      database: "sales",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["public", "orders", "note"])).toEqual({
      database: "public",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["orders"])).toEqual({ database: null, table: "orders" });
    expect(resolveTableRefFromSchema(ns, ["orders", "total"])).toEqual({
      database: null,
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["other", "orders"])).toBeNull();
    expect(resolveTableRefFromSchema(ns, ["other", "orders", "x"])).toBeNull();
    expect(resolveTableRefFromSchema(ns, ["sales", "missing"])).toBeNull();
  });

  it("点分链解析支持双引号/反引号/方括号与带点号的引号标识符，不误识别字符串字面量", () => {
    const sql = 'SELECT "sales"."orders"."total" FROM `sales`.`orders` JOIN [dbo].[orders] ON 1=1 WHERE note = \'sales.orders\'';
    const idxQuoted = sql.indexOf('"sales"."orders"');
    expect(identifierChainAt(sql, idxQuoted + 2)).toEqual(["sales", "orders", "total"]);
    expect(identifierChainAt(sql, idxQuoted + 12)).toEqual(["sales", "orders", "total"]);
    const idxBacktick = sql.indexOf("`sales`.`orders`");
    expect(identifierChainAt(sql, idxBacktick + 3)).toEqual(["sales", "orders"]);
    const idxBracket = sql.indexOf("[dbo].[orders]");
    expect(identifierChainAt(sql, idxBracket + 2)).toEqual(["dbo", "orders"]);
    // 字符串字面量内部的点分文本不产生标识符链
    const idxLiteral = sql.indexOf("'sales.orders'") + 3;
    expect(identifierChainAt(sql, idxLiteral)).toEqual([]);

    // 引号内的点号不拆段
    expect(splitQualifiedIdentifier('"my.schema"."my.table"')).toEqual([
      "my.schema",
      "my.table",
    ]);
    const dottedNs = {
      "my.schema": { "my.table": [{ label: "id" }] },
    } as unknown as Parameters<typeof resolveTableRefFromSchema>[0];
    expect(resolveTableRefFromSchema(dottedNs, ["my.schema", "my.table"])).toEqual({
      database: "my.schema",
      table: "my.table",
    });
    const quotedSql = 'SELECT * FROM "my.schema"."my.table"';
    expect(identifierChainAt(quotedSql, quotedSql.indexOf('"my.table"') + 4)).toEqual([
      "my.schema",
      "my.table",
    ]);
    // 双写引号转义还原
    expect(splitQualifiedIdentifier('"a""b"."c"')).toEqual(['a"b', "c"]);
  });
});

describe("P1-2 PG 触发器 parent_table 限定名匹配（public / sales 同名表不串）", () => {
  const trigger = (name: string, parentTable?: string | null, definition?: string | null): DbObjectNode => ({
    name,
    objectType: "TRIGGER",
    parentTable,
    definition,
    comment: null,
  });

  it("_ADR 规则：限定表名要求 schema 精确一致；裸表名（PG public）只匹配 public.<table> 或裸 <table>", () => {
    // public schema 在对象树中折叠显示为裸名 orders
    expect(matchesTriggerParent("shop", "orders", "public.orders")).toBe(true);
    expect(matchesTriggerParent("shop", "orders", "orders")).toBe(true);
    expect(matchesTriggerParent("shop", "orders", "sales.orders")).toBe(false);
    // 非 public schema 展示为 sales.orders，仅匹配 sales.orders
    expect(matchesTriggerParent("shop", "sales.orders", "sales.orders")).toBe(true);
    expect(matchesTriggerParent("shop", "sales.orders", "public.orders")).toBe(false);
    expect(matchesTriggerParent("shop", "sales.orders", "orders")).toBe(false);
    expect(matchesTriggerParent("shop", "sales.orders", "`sales`.`orders`")).toBe(true);
    // MySQL 触发器 parentTable 可能携带库名；任何引擎的裸名数据库限定也接受
    expect(matchesTriggerParent("shop", "orders", "shop.orders")).toBe(true);
    expect(matchesTriggerParent("shop", "orders", "other.orders")).toBe(false);
    // SQL Server dbo 折叠
    expect(matchesTriggerParent("app", "orders", "dbo.orders")).toBe(true);
    // 大小写不敏感
    expect(matchesTriggerParent("shop", "Sales.Orders", "sales.orders")).toBe(true);
  });

  it("parentTable 缺失时回退定义文本 ON [schema.]table 词边界解析", () => {
    expect(
      matchesTriggerParent(
        "shop",
        "orders",
        null,
        "CREATE TRIGGER trg AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION f()",
      ),
    ).toBe(true);
    expect(
      matchesTriggerParent(
        "shop",
        "orders",
        null,
        "CREATE TRIGGER trg AFTER INSERT ON sales.orders FOR EACH ROW EXECUTE FUNCTION f()",
      ),
    ).toBe(false);
    expect(
      matchesTriggerParent("shop", "orders", null, "CREATE TRIGGER trg AFTER INSERT ON orders_audit FOR EACH ROW"),
    ).toBe(false);
  });

  it("filterTableTriggers 仅保留归属当前表的触发器（sales.orders 与 public.orders 互不串）", () => {
    const objects = [
      trigger("trg_public", "public.orders"),
      trigger("trg_sales", "sales.orders"),
      trigger("fn_noise", "orders"), // 非 TRIGGER 不在结果中
    ].map((obj) => (obj.name === "fn_noise" ? { ...obj, objectType: "FUNCTION" } : obj));
    expect(filterTableTriggers("shop", "orders", objects).map((o) => o.name)).toEqual([
      "trg_public",
    ]);
    expect(filterTableTriggers("shop", "sales.orders", objects).map((o) => o.name)).toEqual([
      "trg_sales",
    ]);
  });
});

describe("P1-2 SchemaTableRow 触发器子节点与 MongoDB 菜单抑制", () => {
  const conn = (kind: ConnectionSummary["kind"]): ConnectionSummary => ({
    id: `conn-${kind}`,
    name: kind,
    kind,
    env: "dev",
    host: "127.0.0.1",
    port: 0,
    username: null,
    database: "shop",
    color: null,
    notes: null,
    hasSecret: true,
    createdAt: "2026-12-31T00:00:00Z",
    updatedAt: "2026-12-31T00:00:00Z",
  });

  it("public.orders 展开子节点只显示 public 触发器，不显示 sales.orders 的同名表触发器", async () => {
    const objects: DbObjectNode[] = [
      { name: "trg_public_only", objectType: "TRIGGER", parentTable: "public.orders", comment: null },
      { name: "trg_sales_only", objectType: "TRIGGER", parentTable: "sales.orders", comment: null },
    ];
    render(
      <SchemaTableRow
        conn={conn("postgres")}
        database="shop"
        dbKey="conn-postgres::shop"
        tbl={{ name: "orders", tableType: "TABLE", rowEstimate: 1, comment: null }}
        isView={false}
        dbObjects={objects}
        expanded
        isTabActive={false}
        dbPrefs={DEFAULT_DB_PREFS}
        onToggleChildren={vi.fn()}
        openTableViewer={vi.fn()}
        onOpenTrigger={vi.fn()}
        setSchemaContextMenu={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("trg_public_only")).toBeInTheDocument();
    });
    expect(screen.queryByText("trg_sales_only")).toBeNull();
  });

  it("MongoDB 集合节点右键不触发 SQL 表菜单；SQL 引擎表节点保持原有右键菜单", () => {
    const setMenu = vi.fn();
    const renderRow = (kind: ConnectionSummary["kind"]) => (
      <SchemaTableRow
        conn={conn(kind)}
        database="app"
        dbKey={`conn-${kind}::app`}
        tbl={{ name: "users", tableType: "TABLE", rowEstimate: 1, comment: null }}
        isView={false}
        dbObjects={[]}
        expanded={false}
        isTabActive={false}
        dbPrefs={DEFAULT_DB_PREFS}
        onToggleChildren={vi.fn()}
        openTableViewer={vi.fn()}
        onOpenTrigger={vi.fn()}
        setSchemaContextMenu={setMenu}
      />
    );
    const { rerender } = render(renderRow("mongodb"));
    fireEvent.contextMenu(screen.getByRole("button", { name: /users/ }));
    expect(setMenu).not.toHaveBeenCalled();

    rerender(renderRow("mysql"));
    fireEvent.contextMenu(screen.getByRole("button", { name: /users/ }));
    expect(setMenu).toHaveBeenCalledTimes(1);
    expect(setMenu.mock.calls[0][0]).toMatchObject({
      target: { kind: "table", database: "app", tableName: "users" },
    });
  });
});
