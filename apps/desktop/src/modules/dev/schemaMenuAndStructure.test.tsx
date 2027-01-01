import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SchemaContextMenu } from "./SchemaContextMenu";
import { TableStructureView } from "./TableStructureView";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary } from "../../types/oxihelm";

const sampleMysql: ConnectionSummary = {
  id: "mysql-1",
  name: "测试 MySQL",
  kind: "mysql",
  env: "prod",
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

describe("M2.1 表索引/外键结构视图与对象树右键菜单", () => {
  it("TableStructureView 完整展示字段、索引与外键约束", () => {
    const tab: TableViewerTab = {
      id: "t-orders",
      kind: "table",
      title: "orders",
      database: "shop",
      tableName: "orders",
      whereClause: "",
      orderByClause: "",
      page: 1,
      pageSize: 100,
      viewMode: "structure",
      result: null,
      loading: false,
      loadingStructure: false,
      lastSql: "",
      structure: {
        database: "shop",
        table: "orders",
        columns: [
          {
            name: "id",
            dataType: "bigint",
            nullable: false,
            isPrimaryKey: true,
            defaultValue: null,
            extra: "auto_increment",
            comment: "主键",
          },
          {
            name: "user_id",
            dataType: "bigint",
            nullable: false,
            isPrimaryKey: false,
            defaultValue: null,
            extra: null,
            comment: "下单用户",
          },
        ],
        indexes: [
          {
            name: "PRIMARY",
            columns: ["id"],
            isUnique: true,
            isPrimary: true,
            indexType: "BTREE",
          },
          {
            name: "idx_orders_user",
            columns: ["user_id"],
            isUnique: false,
            isPrimary: false,
            indexType: "BTREE",
          },
        ],
        foreignKeys: [
          {
            name: "fk_orders_user",
            columns: ["user_id"],
            referencedTable: "users",
            referencedColumns: ["id"],
            onUpdate: "RESTRICT",
            onDelete: "CASCADE",
          },
        ],
        ddl: "CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT);",
      },
    };

    render(<TableStructureView handleCopyText={vi.fn().mockResolvedValue(undefined)} tab={tab} />);
    expect(screen.getByText("索引（2）")).toBeInTheDocument();
    expect(screen.getByText("idx_orders_user")).toBeInTheDocument();
    expect(screen.getByText("外键约束（1）")).toBeInTheDocument();
    expect(screen.getByText("fk_orders_user")).toBeInTheDocument();
    expect(screen.getByText("users(id)")).toBeInTheDocument();
    expect(screen.getByText("CASCADE")).toBeInTheDocument();
    expect(screen.getByText("触发器（0）")).toBeInTheDocument();
  });

  it("TableStructureView 展示当前表关联触发器及定义并可复制", () => {
    const tab: TableViewerTab = {
      id: "t-orders",
      kind: "table",
      title: "orders",
      database: "shop",
      tableName: "orders",
      whereClause: "",
      orderByClause: "",
      page: 1,
      pageSize: 100,
      viewMode: "structure",
      result: null,
      loading: false,
      loadingStructure: false,
      lastSql: "",
      structure: {
        database: "shop",
        table: "orders",
        columns: [
          {
            name: "id",
            dataType: "bigint",
            nullable: false,
            isPrimaryKey: true,
            defaultValue: null,
            extra: "auto_increment",
            comment: null,
          },
        ],
        indexes: [],
        foreignKeys: [],
        ddl: null,
      },
    };
    const copy = vi.fn().mockResolvedValue(undefined);
    render(
      <TableStructureView
        handleCopyText={copy}
        tab={tab}
        triggers={[
          {
            name: "trg_orders_ai",
            objectType: "TRIGGER",
            parentTable: "orders",
            definition: "CREATE TRIGGER trg_orders_ai AFTER INSERT ON orders FOR EACH ROW ...",
          },
        ]}
      />,
    );
    expect(screen.getByText("触发器（1）")).toBeInTheDocument();
    expect(screen.getByText("trg_orders_ai")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制定义" }));
    expect(copy).toHaveBeenCalledWith(expect.stringContaining("CREATE TRIGGER trg_orders_ai"), "触发器定义");
  });

  it("SchemaContextMenu 支持表节点查看结构、生成 SELECT 与触发 L2 清空/删表", () => {
    const onOpenTableViewer = vi.fn();
    const onNewQueryInDatabase = vi.fn();
    const onRunDangerSql = vi.fn().mockResolvedValue(undefined);
    const setMenu = vi.fn();

    render(
      <SchemaContextMenu
        menu={{
          x: 100,
          y: 120,
          conn: sampleMysql,
          target: {
            kind: "table",
            database: "shop",
            tableName: "orders",
            tableType: "TABLE",
          },
        }}
        setMenu={setMenu}
        onOpenTableViewer={onOpenTableViewer}
        onRefreshDatabase={vi.fn().mockResolvedValue(undefined)}
        onNewQueryInDatabase={onNewQueryInDatabase}
        onOpenSqlIo={vi.fn()}
        onRunDangerSql={onRunDangerSql}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "查看表结构 / 索引 / 外键" }));
    expect(onOpenTableViewer).toHaveBeenCalledWith(sampleMysql, "shop", "orders", "TABLE", "structure");

    fireEvent.click(screen.getByRole("menuitem", { name: "生成 SELECT 查询" }));
    expect(onNewQueryInDatabase).toHaveBeenCalledWith(
      sampleMysql,
      "shop",
      "SELECT *\nFROM `shop`.`orders`\nLIMIT 100;",
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "清空表数据（L2）" }));
    expect(onRunDangerSql).toHaveBeenCalledWith(
      sampleMysql,
      "shop",
      "TRUNCATE TABLE `shop`.`orders`;",
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "删除表（L2）" }));
    expect(onRunDangerSql).toHaveBeenCalledWith(
      sampleMysql,
      "shop",
      "DROP TABLE `shop`.`orders`;",
    );
  });

  it("Oracle 连接不开放可视化建表/设计结构与数据导入入口（MySQL 对照仍开放）", () => {
    const oracleConn: ConnectionSummary = {
      ...sampleMysql,
      id: "oracle-1",
      name: "测试 Oracle",
      kind: "oracle",
      port: 1521,
      database: "ORCL",
    };
    const renderMenu = (conn: ConnectionSummary) =>
      render(
        <SchemaContextMenu
          menu={{
            x: 100,
            y: 120,
            conn,
            target: { kind: "table", database: "SCOTT", tableName: "EMP", tableType: "TABLE" },
          }}
          setMenu={vi.fn()}
          onOpenTableViewer={vi.fn()}
          onRefreshDatabase={vi.fn().mockResolvedValue(undefined)}
          onNewQueryInDatabase={vi.fn()}
          onOpenSqlIo={vi.fn()}
          onRunDangerSql={vi.fn().mockResolvedValue(undefined)}
          onCopyText={vi.fn().mockResolvedValue(undefined)}
          onCreateTable={vi.fn()}
          onDesignTable={vi.fn().mockResolvedValue(undefined)}
          onOpenDataImport={vi.fn()}
          onOpenErDiagram={vi.fn()}
          onOpenSchemaDiff={vi.fn()}
        />,
      );
    const { unmount } = renderMenu(oracleConn);
    expect(screen.queryByRole("menuitem", { name: "设计表结构（修改列/索引）" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "导入 CSV / JSON 数据" })).not.toBeInTheDocument();
    unmount();
    renderMenu(sampleMysql);
    expect(screen.getByRole("menuitem", { name: "设计表结构（修改列/索引）" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "导入 CSV / JSON 数据" })).toBeInTheDocument();
  });

});
