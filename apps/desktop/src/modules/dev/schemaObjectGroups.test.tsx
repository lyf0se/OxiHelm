import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevWorkbench } from "../DevWorkbench";
import { DbObjectDefinitionModal } from "./DbObjectDefinitionModal";
import { SchemaTree } from "./SchemaTree";
import { oxiBridge } from "../../lib/bridge";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import type { ConnectionSummary, DbDatabaseNode, DbObjectNode, DbSchemaTree } from "../../types/oxihelm";

const MYSQL_CONN: ConnectionSummary = {
  id: "mysql-objects-test",
  name: "测试 MySQL",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "main",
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
    definition: "CREATE FUNCTION fn_discount(x INT) RETURNS INT RETURN x * 0.9;",
    comment: "计算折扣",
  },
  {
    name: "sp_refresh",
    objectType: "PROCEDURE",
    definition: "CREATE PROCEDURE sp_refresh() BEGIN SELECT 1; END;",
    comment: "刷新缓存",
  },
  {
    name: "trg_orders_ai",
    objectType: "TRIGGER",
    definition: "CREATE TRIGGER trg_orders_ai AFTER INSERT ON orders FOR EACH ROW ...",
    comment: null,
  },
  {
    name: "seq_order_no",
    objectType: "SEQUENCE",
    definition: "CREATE SEQUENCE seq_order_no START WITH 1;",
    comment: "订单号序列",
  },
  {
    name: "ev_cleanup",
    objectType: "EVENT",
    definition: "CREATE EVENT ev_cleanup ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
    comment: null,
  },
];

const SHOP_DB: DbDatabaseNode = {
  name: "shop",
  tables: [
    { name: "orders", tableType: "TABLE", rowEstimate: 10, comment: null },
    { name: "v_orders", tableType: "VIEW", rowEstimate: null, comment: null },
  ],
  objects: OBJECTS,
};

const DB_KEY = `${MYSQL_CONN.id}::shop`;

interface TreeHarnessProps {
  db: DbDatabaseNode;
  onOpenObjectDefinition?: (conn: ConnectionSummary, database: string, obj: DbObjectNode) => void;
  initialExpandedGroups?: Record<string, boolean>;
}

function TreeHarness({
  db,
  onOpenObjectDefinition,
  initialExpandedGroups = { [`${DB_KEY}::tables`]: true },
}: TreeHarnessProps) {
  const [expandedGroups, setExpandedGroups] = useState(initialExpandedGroups);
  const toggleGroup = (groupKey: string) => {
    setExpandedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };
  const schemasByConn: Record<string, DbSchemaTree> = {
    [MYSQL_CONN.id]: { databases: [db] },
  };
  return (
    <>
      <SchemaTree
        conn={MYSQL_CONN}
        onSelectConnection={() => {}}
        schemasByConn={schemasByConn}
        loadedDbs={{ [DB_KEY]: true }}
        loadingDbs={{}}
        expandedDbs={{ [DB_KEY]: true }}
        expandedGroups={expandedGroups}
        activeDbByConn={{ [MYSQL_CONN.id]: "shop" }}
        setActiveDbByConn={() => {}}
        dbPrefs={DEFAULT_DB_PREFS}
        connection={MYSQL_CONN}
        activeTab={null}
        toggleDatabase={async () => {}}
        toggleGroup={toggleGroup}
        openTableViewer={() => {}}
        onOpenObjectDefinition={onOpenObjectDefinition}
        setSchemaContextMenu={() => {}}
      />
      <div data-testid="expanded-groups">{JSON.stringify(expandedGroups)}</div>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SchemaTree 多分组对象树", () => {
  it("渲染表/视图及 5 类对象分组，额外分组默认折叠", () => {
    render(<TreeHarness db={SHOP_DB} />);

    expect(screen.getByRole("button", { name: "表 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "视图 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "函数 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "存储过程 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "触发器 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "序列 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "事件 1" })).toBeInTheDocument();

    expect(screen.getByRole("button", { name: /orders/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /fn_discount/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /trg_orders_ai/ })).not.toBeInTheDocument();
  });

  it("展开分组复用 expandedGroups key 并点击对象节点回调 onOpenObjectDefinition", () => {
    const onOpenObjectDefinition = vi.fn();
    render(<TreeHarness db={SHOP_DB} onOpenObjectDefinition={onOpenObjectDefinition} />);

    fireEvent.click(screen.getByRole("button", { name: "触发器 1" }));
    expect(screen.getByTestId("expanded-groups")).toHaveTextContent(
      `"${DB_KEY}::objects::TRIGGER":true`,
    );

    const triggerNode = screen.getByRole("button", { name: /trg_orders_ai/ });
    fireEvent.click(triggerNode);
    expect(onOpenObjectDefinition).toHaveBeenCalledWith(MYSQL_CONN, "shop", OBJECTS[2]);

    fireEvent.click(screen.getByRole("button", { name: "函数 1" }));
    expect(screen.getByTestId("expanded-groups")).toHaveTextContent(
      `"${DB_KEY}::objects::FUNCTION":true`,
    );
    fireEvent.click(screen.getByRole("button", { name: /fn_discount/ }));
    expect(onOpenObjectDefinition).toHaveBeenCalledWith(MYSQL_CONN, "shop", OBJECTS[0]);
  });

  it("objects 缺省时向后兼容，仅展示空分组而不报错", () => {
    render(<TreeHarness db={{ name: "shop", tables: SHOP_DB.tables }} />);

    expect(screen.getByRole("button", { name: "表 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "视图 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "函数 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "存储过程 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "触发器 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "序列 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "事件 0" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "函数 0" }));
    expect(screen.getByText("暂无函数")).toBeInTheDocument();
  });
});

describe("DbObjectDefinitionModal 只读定义弹窗", () => {
  it("展示类型徽标、名称、注释与等宽定义代码块，并支持一键复制", () => {
    const onCopyText = vi.fn().mockResolvedValue(undefined);
    render(
      <DbObjectDefinitionModal
        conn={MYSQL_CONN}
        database="shop"
        object={OBJECTS[0]}
        onCopyText={onCopyText}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole("dialog", { name: "对象定义" })).toBeInTheDocument();
    expect(screen.getByText("函数")).toBeInTheDocument();
    expect(screen.getByText("fn_discount")).toBeInTheDocument();
    expect(screen.getByText("计算折扣")).toBeInTheDocument();
    const code = screen.getByText(OBJECTS[0].definition as string);
    expect(code.tagName).toBe("CODE");
    expect(code.parentElement?.className).toContain("font-mono");

    fireEvent.click(screen.getByRole("button", { name: "复制定义" }));
    expect(onCopyText).toHaveBeenCalledWith(OBJECTS[0].definition, "「fn_discount」定义");
  });

  it("无定义时显示友好空态且隐藏复制按钮", () => {
    render(
      <DbObjectDefinitionModal
        conn={MYSQL_CONN}
        database="shop"
        object={{ name: "trg_empty", objectType: "TRIGGER", definition: null, comment: null }}
        onCopyText={vi.fn()}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("触发器")).toBeInTheDocument();
    expect(screen.getByText("暂无注释")).toBeInTheDocument();
    expect(screen.getByText("该对象暂无可展示的定义文本")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制定义" })).not.toBeInTheDocument();
  });

  it("支持 Esc 与点击遮罩关闭", () => {
    const onClose = vi.fn();
    render(
      <DbObjectDefinitionModal
        conn={MYSQL_CONN}
        database="shop"
        object={OBJECTS[1]}
        onCopyText={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = screen.getByRole("dialog", { name: "对象定义" }).parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop as HTMLElement);
    fireEvent.click(backdrop as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("DevWorkbench 对象定义懒加载与弹窗联动", () => {
  it("展开库时调用 dbListDatabaseObjects 合并对象和表，点击对象打开定义弹窗", async () => {
    vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
      ok: true,
      serverVersion: "MySQL 8.0",
      elapsedMs: 2,
      message: "ok",
    });
    vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
      databases: [
        { name: "main", tables: [{ name: "dummy", tableType: "TABLE", rowEstimate: 1, comment: null }] },
        { name: "shop", tables: [] },
      ],
    });
    const objectsSpy = vi
      .spyOn(oxiBridge, "dbListDatabaseObjects")
      .mockResolvedValue(SHOP_DB);
    const tablesSpy = vi.spyOn(oxiBridge, "dbListDatabaseTables");

    render(
      <DevWorkbench
        connections={[MYSQL_CONN]}
        selectedConnId={MYSQL_CONN.id}
        openRequest={{ connId: MYSQL_CONN.id, tick: 1 }}
        onSelectConnection={() => {}}
        onOpenNewConnection={() => {}}
        onEditConnection={() => {}}
        onDeleteConnection={() => {}}
        onNotify={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "展开数据库 shop" }));
    await waitFor(() => {
      expect(objectsSpy).toHaveBeenCalledWith(MYSQL_CONN.id, "shop");
      expect(screen.getByRole("button", { name: "函数 1" })).toBeInTheDocument();
    });
    expect(tablesSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "函数 1" }));
    fireEvent.click(screen.getByRole("button", { name: /fn_discount/ }));

    expect(screen.getByRole("dialog", { name: "对象定义" })).toBeInTheDocument();
    expect(screen.getByText(OBJECTS[0].definition as string)).toBeInTheDocument();
  });

  it("dbListDatabaseObjects 失败时回退到 dbListDatabaseTables", async () => {
    vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
      ok: true,
      serverVersion: "MySQL 8.0",
      elapsedMs: 2,
      message: "ok",
    });
    vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
      databases: [
        { name: "main", tables: [{ name: "dummy", tableType: "TABLE", rowEstimate: 1, comment: null }] },
        { name: "shop", tables: [] },
      ],
    });
    vi.spyOn(oxiBridge, "dbListDatabaseObjects").mockRejectedValue(new Error("unsupported"));
    const tablesSpy = vi
      .spyOn(oxiBridge, "dbListDatabaseTables")
      .mockResolvedValue(SHOP_DB.tables);

    render(
      <DevWorkbench
        connections={[MYSQL_CONN]}
        selectedConnId={MYSQL_CONN.id}
        openRequest={{ connId: MYSQL_CONN.id, tick: 2 }}
        onSelectConnection={() => {}}
        onOpenNewConnection={() => {}}
        onEditConnection={() => {}}
        onDeleteConnection={() => {}}
        onNotify={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "展开数据库 shop" }));
    await waitFor(() => {
      expect(tablesSpy).toHaveBeenCalledWith(MYSQL_CONN.id, "shop");
      expect(screen.getByRole("button", { name: /orders/ })).toBeInTheDocument();
    });
    expect(screen.getAllByRole("button", { name: "函数 0" }).length).toBeGreaterThan(0);
  });
});
