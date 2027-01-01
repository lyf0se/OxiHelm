import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SchemaContextMenu } from "./SchemaContextMenu";
import { SchemaTree } from "./SchemaTree";
import { oxiBridge } from "../../lib/bridge";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { loadSchemaTreePrefs, matchesTableNameFilters, toggleSchemaPin } from "./schemaTreePrefs";
import { parseSchemaDragPayload, SCHEMA_DRAG_MIME } from "./schemaDrag";
import type { ConnectionSummary, DbObjectNode, DbSchemaTree, DbTableStructure } from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";

const CONN: ConnectionSummary = {
  id: "mysql-tree-nav",
  name: "测试 MySQL",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop",
  color: "#00618A",
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const OBJECTS: DbObjectNode[] = [
  {
    name: "fn_discount",
    objectType: "FUNCTION",
    definition: "CREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x;",
    comment: null,
  },
  {
    name: "trg_orders_ai",
    objectType: "TRIGGER",
    parentTable: "orders",
    definition: "CREATE TRIGGER trg_orders_ai AFTER INSERT ON orders FOR EACH ROW ...",
    comment: null,
  },
  {
    name: "seq_order_no",
    objectType: "SEQUENCE",
    definition: "CREATE SEQUENCE seq_order_no START WITH 1;",
    comment: null,
  },
];

const TREE: DbSchemaTree = {
  databases: [
    {
      name: "mysql",
      tables: [{ name: "user", tableType: "TABLE", rowEstimate: 1, comment: null }],
      objects: [],
    },
    {
      name: "shop",
      tables: [
        { name: "orders", tableType: "TABLE", rowEstimate: 10, comment: null },
        { name: "order_items", tableType: "TABLE", rowEstimate: 20, comment: null },
        { name: "tmp_log", tableType: "TABLE", rowEstimate: 5, comment: null },
        { name: "v_orders", tableType: "VIEW", rowEstimate: null, comment: null },
      ],
      objects: OBJECTS,
    },
  ],
};

const STRUCTURE: DbTableStructure = {
  database: "shop",
  table: "orders",
  columns: [
    { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "amount", dataType: "decimal(10,2)", nullable: true, isPrimaryKey: false },
  ],
  indexes: [
    { name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true },
    { name: "idx_orders_amount", columns: ["amount"], isUnique: false, isPrimary: false },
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
};

const DB_KEY = `${CONN.id}::shop`;

interface HarnessProps {
  expandedDb?: boolean;
  onNewQueryInDatabase?: (conn: ConnectionSummary, database: string, sql?: string) => void;
  onCopyText?: (text: string, label: string) => Promise<void>;
  onOpenAnalysis?: (
    kind: "docs" | "lineage" | "objects" | "transfer" | "backup",
    conn: ConnectionSummary,
    database: string,
    tableName?: string,
  ) => void;
}

function TreeHarness({
  expandedDb = true,
  onNewQueryInDatabase = vi.fn(),
  onCopyText = vi.fn().mockResolvedValue(undefined),
  onOpenAnalysis,
}: HarnessProps) {
  const [menu, setMenu] = useState<SchemaContextMenuState | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const openTableViewer = vi.fn();
  const [lastOpen, setLastOpen] = useState<string>("");
  const trackedOpen = (
    connArg: ConnectionSummary,
    dbArg: string,
    tableArg: string,
    typeArg?: string,
    modeArg?: "data" | "structure" | "ddl",
  ) => {
    openTableViewer(connArg, dbArg, tableArg, typeArg, modeArg);
    setLastOpen([dbArg, tableArg, typeArg ?? "", modeArg ?? ""].join("|"));
  };
  const [lastDef, setLastDef] = useState<string>("");
  const openObjectDefinition = vi.fn((_c: ConnectionSummary, db: string, obj: DbObjectNode) => {
    setLastDef(`${db}|${obj.name}`);
  });
  return (
    <>
      <SchemaTree
        conn={CONN}
        onSelectConnection={() => {}}
        schemasByConn={{ [CONN.id]: TREE }}
        loadedDbs={{ [DB_KEY]: true }}
        loadingDbs={{}}
        expandedDbs={expandedDb ? { [DB_KEY]: true } : {}}
        expandedGroups={expandedGroups}
        activeDbByConn={{ [CONN.id]: "shop" }}
        setActiveDbByConn={() => {}}
        dbPrefs={DEFAULT_DB_PREFS}
        connection={CONN}
        activeTab={null}
        toggleDatabase={async () => {}}
        toggleGroup={(key) => setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }))}
        openTableViewer={trackedOpen}
        onOpenObjectDefinition={openObjectDefinition}
        setSchemaContextMenu={setMenu}
      />
      <div data-testid="last-open">{lastOpen}</div>
      <div data-testid="last-object-def">{lastDef}</div>
      {menu && (
        <SchemaContextMenu
          menu={menu}
          setMenu={setMenu}
          onOpenTableViewer={trackedOpen}
          onRefreshDatabase={async () => {}}
          onNewQueryInDatabase={onNewQueryInDatabase}
          onOpenSqlIo={vi.fn()}
          onRunDangerSql={async () => {}}
          onCopyText={onCopyText}
          onOpenAnalysis={onOpenAnalysis}
        />
      )}
    </>
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("P1-2 对象树搜索 / 过滤 / 固定 / 隐藏系统库", () => {
  it("隐藏系统库开关持久化并只隐藏系统库节点", () => {
    render(<TreeHarness />);
    expect(screen.getByText("mysql")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("隐藏系统库"));
    expect(screen.queryByText("mysql")).not.toBeInTheDocument();
    expect(screen.getByText("shop")).toBeInTheDocument();
    expect(loadSchemaTreePrefs(CONN.id).hideSystemDbs).toBe(true);
  });

  it("表名包含/排除通配规则实时过滤表与视图并持久化", () => {
    expect(matchesTableNameFilters("orders", "", "")).toBe(true);
    expect(matchesTableNameFilters("orders_bak", "order*", "*_bak")).toBe(false);
    expect(matchesTableNameFilters("user_log", "order*", "")).toBe(false);
    expect(matchesTableNameFilters("user_log", "", "tmp_*;*_bak")).toBe(true);

    render(<TreeHarness />);
    fireEvent.click(screen.getByLabelText("表名过滤规则"));
    fireEvent.change(screen.getByLabelText("包含表名规则"), { target: { value: "order*" } });
    expect(screen.getByRole("button", { name: /orders/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tmp_log/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("排除表名规则"), { target: { value: "order_items" } });
    expect(screen.queryByRole("button", { name: /order_items/ })).not.toBeInTheDocument();
    expect(loadSchemaTreePrefs(CONN.id).includePatterns).toBe("order*");
    expect(loadSchemaTreePrefs(CONN.id).excludePatterns).toBe("order_items");
  });

  it("树内搜索命中折叠中的库/表/对象并自动展开，清空后恢复", () => {
    render(<TreeHarness expandedDb={false} />);
    expect(screen.queryByRole("button", { name: /orders/ })).not.toBeInTheDocument();
    const input = screen.getByLabelText("搜索对象树");
    fireEvent.change(input, { target: { value: "orders" } });
    expect(screen.getByRole("button", { name: "orders" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "v_orders" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "tmp_log" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "fn_discount" } });
    expect(screen.getByRole("button", { name: "fn_discount" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "orders" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "no_such_object_xyz" } });
    expect(screen.getByText(/未找到匹配节点/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("清空对象树搜索"));
    expect(screen.queryByRole("button", { name: "orders" })).not.toBeInTheDocument();
  });

  it("固定表后对象树顶部展示固定区并可点击打开", () => {
    toggleSchemaPin(CONN.id, "shop.orders");
    render(<TreeHarness />);
    expect(screen.getByText("固定")).toBeInTheDocument();
    const pinned = screen.getByText("shop.orders");
    fireEvent.click(pinned);
    expect(screen.getByTestId("last-open")).toHaveTextContent("shop|orders|TABLE");
    toggleSchemaPin(CONN.id, "shop.orders");
  });
});

describe("P1-2 表下子节点与拖拽", () => {
  it("展开表节点懒加载字段/索引/外键/触发器，点击字段直达结构定位，点击触发器打开定义", async () => {
    const spy = vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(STRUCTURE);
    render(<TreeHarness />);
    const toggle = document.querySelector('[data-table-toggle="orders"]') as HTMLElement;
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith(CONN.id, "shop", "orders");
    });
    await waitFor(() => {
      expect(screen.getByText("idx_orders_amount")).toBeInTheDocument();
    });
    expect(screen.getByText("fk_orders_user")).toBeInTheDocument();
    expect(document.querySelector('[data-column-node="amount"]')).not.toBeNull();
    // 触发器子节点来自对象树元数据 parentTable 严格匹配
    const triggerChild = document.querySelector('[data-schema-table-row="mysql-tree-nav::shop::orders"]');
    expect(triggerChild?.textContent).toContain("trg_orders_ai");

    const amountCol = document.querySelector('[data-column-node="amount"]') as HTMLElement;
    fireEvent.click(amountCol);
    expect(screen.getByTestId("last-open")).toHaveTextContent("shop|orders|TABLE|structure");

    const triggerButtons = screen.getAllByText("trg_orders_ai");
    fireEvent.click(triggerButtons[triggerButtons.length - 1]);
    expect(screen.getByTestId("last-object-def")).toHaveTextContent("shop|trg_orders_ai");
  });

  it("表 / 字段 / 库节点拖拽写入 text/plain 与结构化载荷", async () => {
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(STRUCTURE);
    render(<TreeHarness />);
    const tableBtn = screen.getByRole("button", { name: /orders/ });
    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      setData: (type: string, data: string) => store.set(type, data),
      getData: (type: string) => store.get(type) ?? "",
    };
    fireEvent.dragStart(tableBtn, { dataTransfer });
    expect(store.get("text/plain")).toBe("orders");
    expect(parseSchemaDragPayload(store.get(SCHEMA_DRAG_MIME) ?? "")).toMatchObject({
      kind: "table",
      text: "orders",
      database: "shop",
      table: "orders",
    });

    fireEvent.click(document.querySelector('[data-table-toggle="orders"]') as HTMLElement);
    await waitFor(() => {
      expect(document.querySelector('[data-column-node="amount"]')).not.toBeNull();
    });
    store.clear();
    fireEvent.dragStart(document.querySelector('[data-column-node="amount"]') as HTMLElement, {
      dataTransfer,
    });
    expect(store.get("text/plain")).toBe("amount");
    expect(parseSchemaDragPayload(store.get(SCHEMA_DRAG_MIME) ?? "")).toMatchObject({
      kind: "column",
      column: "amount",
    });
  });
});

describe("P1-2 对象/表右键菜单补齐", () => {
  it("例程/触发器对象右键菜单可生成模板、复制限定名与固定", () => {
    const onNewQueryInDatabase = vi.fn();
    const onCopyText = vi.fn().mockResolvedValue(undefined);
    render(
      <TreeHarness onNewQueryInDatabase={onNewQueryInDatabase} onCopyText={onCopyText} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "函数 1" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /fn_discount/ }));
    expect(screen.getByRole("menu", { name: "数据库对象右键菜单" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "生成 SQL 模板" }));
    expect(onNewQueryInDatabase).toHaveBeenCalledWith(CONN, "shop", "SELECT fn_discount();");

    fireEvent.click(screen.getByRole("button", { name: "触发器 1" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /trg_orders_ai/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制限定名（跨库粘贴）" }));
    expect(onCopyText).toHaveBeenCalledWith("shop.trg_orders_ai", "限定对象名");

    fireEvent.click(screen.getByRole("button", { name: "序列 1" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /seq_order_no/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定到对象树" }));
    expect(loadSchemaTreePrefs(CONN.id).pinned).toContain("shop.obj:SEQUENCE:seq_order_no");
    expect(screen.getByText("shop.seq_order_no")).toBeInTheDocument();
  });

  it("表右键生成 UPDATE/DELETE 模板并跳转文档/血缘/备份；库右键可固定", () => {
    const onNewQueryInDatabase = vi.fn();
    const onOpenAnalysis = vi.fn();
    render(
      <TreeHarness onNewQueryInDatabase={onNewQueryInDatabase} onOpenAnalysis={onOpenAnalysis} />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /orders/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "生成 UPDATE 模板" }));
    expect(onNewQueryInDatabase).toHaveBeenLastCalledWith(
      CONN,
      "shop",
      expect.stringContaining("UPDATE `shop`.`orders`"),
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /orders/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "生成 DELETE 模板" }));
    expect(onNewQueryInDatabase).toHaveBeenLastCalledWith(
      CONN,
      "shop",
      expect.stringContaining("DELETE FROM `shop`.`orders`"),
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /orders/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "查看字段血缘" }));
    expect(onOpenAnalysis).toHaveBeenLastCalledWith("lineage", CONN, "shop", "orders");

    fireEvent.contextMenu(screen.getByRole("button", { name: /orders/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "配置定时备份" }));
    expect(onOpenAnalysis).toHaveBeenLastCalledWith("backup", CONN, "shop");

    fireEvent.contextMenu(screen.getByText("shop"));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定到对象树" }));
    expect(loadSchemaTreePrefs(CONN.id).pinned).toContain("shop");
  });
});

describe("P1-2 搜索模式下分组可折叠", () => {
  it("搜索命中自动展开的分组仍可手动折叠与重新展开", () => {
    render(<TreeHarness expandedDb={false} />);
    fireEvent.change(screen.getByLabelText("搜索对象树"), { target: { value: "orders" } });
    expect(screen.getByRole("button", { name: "orders" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "表 1" }));
    expect(screen.queryByRole("button", { name: "orders" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "表 1" }));
    expect(screen.getByRole("button", { name: "orders" })).toBeInTheDocument();
  });
});
