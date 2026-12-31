import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevWorkbench } from "../DevWorkbench";
import { SchemaContextMenu } from "./SchemaContextMenu";
import { buildRenameObjectSql, validateRenameTarget } from "./renameSchemaObject";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbQueryResult } from "../../types/oxihelm";

const MYSQL_CONN: ConnectionSummary = {
  id: "mysql-rename-test",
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

const PG_CONN: ConnectionSummary = {
  ...MYSQL_CONN,
  id: "pg-rename-test",
  name: "测试 PG",
  kind: "postgres",
  port: 5432,
  database: "app",
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("M2.1 表/视图重命名（L1）多方言 DDL 生成", () => {
  it("按 MySQL / PostgreSQL / SQLite / SQL Server 方言生成安全重命名语句", () => {
    expect(
      buildRenameObjectSql({
        kind: "mysql",
        database: "shop",
        tableName: "orders",
        newName: "orders_v2",
        isView: false,
      }),
    ).toBe("RENAME TABLE `shop`.`orders` TO `shop`.`orders_v2`;");

    expect(
      buildRenameObjectSql({
        kind: "mysql",
        database: "shop",
        tableName: "v_orders",
        newName: "v_orders_v2",
        isView: true,
      }),
    ).toBe("RENAME TABLE `shop`.`v_orders` TO `shop`.`v_orders_v2`;");

    expect(
      buildRenameObjectSql({
        kind: "postgres",
        database: "app",
        tableName: "public.orders",
        newName: "orders_v2",
        isView: false,
      }),
    ).toBe('ALTER TABLE "public"."orders" RENAME TO "orders_v2";');

    expect(
      buildRenameObjectSql({
        kind: "postgres",
        database: "app",
        tableName: "orders_view",
        newName: "orders_view_v2",
        isView: true,
      }),
    ).toBe('ALTER VIEW "orders_view" RENAME TO "orders_view_v2";');

    expect(
      buildRenameObjectSql({
        kind: "sqlite",
        database: "main",
        tableName: "orders",
        newName: "orders_v2",
        isView: false,
      }),
    ).toBe('ALTER TABLE "orders" RENAME TO "orders_v2";');

    expect(
      buildRenameObjectSql({
        kind: "sqlserver",
        database: "app",
        tableName: "orders",
        newName: "orders_v2",
        isView: true,
      }),
    ).toBe("EXEC sp_rename N'orders', N'orders_v2', 'OBJECT';");
  });

  it("对特殊标识符按方言转义并拦截注入字符与 SQLite 视图重命名", () => {
    expect(
      buildRenameObjectSql({
        kind: "mysql",
        database: "shop",
        tableName: "we`ird",
        newName: "new`name",
        isView: false,
      }),
    ).toBe("RENAME TABLE `shop`.`we``ird` TO `shop`.`new``name`;");

    expect(
      buildRenameObjectSql({
        kind: "postgres",
        database: "app",
        tableName: 'we"ird',
        newName: 'new"name',
        isView: false,
      }),
    ).toBe('ALTER TABLE "we""ird" RENAME TO "new""name";');

    expect(
      buildRenameObjectSql({
        kind: "sqlserver",
        database: "app",
        tableName: "we]ird",
        newName: "o'brien",
        isView: false,
      }),
    ).toBe("EXEC sp_rename N'we]ird', N'o''brien', 'OBJECT';");

    expect(validateRenameTarget("orders; DROP TABLE users", "orders")).toContain("不能包含");
    expect(() =>
      buildRenameObjectSql({
        kind: "sqlite",
        database: "main",
        tableName: "v_orders",
        newName: "v_orders_v2",
        isView: true,
      }),
    ).toThrow("SQLite 不支持直接重命名视图");
  });
});

describe("SchemaContextMenu 内联重命名交互", () => {
  it("表菜单点击重命名（L1）后提交新名称并回调", async () => {
    const onRenameObject = vi.fn().mockResolvedValue(undefined);
    const setMenu = vi.fn();
    render(
      <SchemaContextMenu
        menu={{
          x: 100,
          y: 120,
          conn: MYSQL_CONN,
          target: {
            kind: "table",
            database: "shop",
            tableName: "orders",
            tableType: "TABLE",
          },
        }}
        setMenu={setMenu}
        onOpenTableViewer={vi.fn()}
        onRefreshDatabase={vi.fn().mockResolvedValue(undefined)}
        onNewQueryInDatabase={vi.fn()}
        onOpenSqlIo={vi.fn()}
        onRunDangerSql={vi.fn().mockResolvedValue(undefined)}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRenameObject={onRenameObject}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "重命名表（L1）" }));
    fireEvent.change(screen.getByLabelText("新表名"), { target: { value: "orders_v2" } });
    fireEvent.click(screen.getByRole("menuitem", { name: "确认重命名（L1）" }));

    await waitFor(() => {
      expect(onRenameObject).toHaveBeenCalledWith(
        MYSQL_CONN,
        "shop",
        "orders",
        "TABLE",
        "orders_v2",
      );
      expect(setMenu).toHaveBeenCalledWith(null);
    });
  });

  it("视图菜单显示重命名视图（L1）并校验非法名称", () => {
    const onRenameObject = vi.fn().mockResolvedValue(undefined);
    render(
      <SchemaContextMenu
        menu={{
          x: 100,
          y: 120,
          conn: PG_CONN,
          target: {
            kind: "table",
            database: "app",
            tableName: "v_orders",
            tableType: "VIEW",
          },
        }}
        setMenu={vi.fn()}
        onOpenTableViewer={vi.fn()}
        onRefreshDatabase={vi.fn().mockResolvedValue(undefined)}
        onNewQueryInDatabase={vi.fn()}
        onOpenSqlIo={vi.fn()}
        onRunDangerSql={vi.fn().mockResolvedValue(undefined)}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRenameObject={onRenameObject}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "重命名视图（L1）" }));
    fireEvent.change(screen.getByLabelText("新视图名"), {
      target: { value: "bad; DROP TABLE users" },
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "确认重命名（L1）" }));
    expect(screen.getByRole("alert")).toHaveTextContent("不能包含");
    expect(onRenameObject).not.toHaveBeenCalled();
  });
});

describe("DevWorkbench 重命名表经 oxihelm-core 风控确认执行", () => {
  it("右键重命名后弹出 L1 风控确认，确认后执行 RENAME 并同步标签名", async () => {
    const executedSqls: string[] = [];
    const assessedSqls: string[] = [];
    vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
      ok: true,
      serverVersion: "PostgreSQL 18.6",
      elapsedMs: 2,
      message: "ok",
    });
    vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
      databases: [
        {
          name: "app",
          tables: [{ name: "users", tableType: "TABLE", rowEstimate: 1, comment: null }],
        },
      ],
    });
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockResolvedValue([
      { name: "users_v2", tableType: "TABLE", rowEstimate: 1, comment: null },
    ]);
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue({
      database: "app",
      table: "users",
      columns: [
        {
          name: "id",
          dataType: "integer",
          nullable: false,
          isPrimaryKey: true,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      ddl: null,
    });
    vi.spyOn(oxiBridge, "assessCommandRisk").mockImplementation(async (req) => {
      assessedSqls.push(req.command);
      const isRead = req.command.trim().toUpperCase().startsWith("SELECT");
      return {
        level: isRead ? "l0_read_only" : "l1_write_change",
        summary: isRead ? "只读查询" : "变更需确认",
        reasons: isRead ? [] : ["结构变更"],
        requiresConfirmation: !isRead,
        requiredConfirmPhrase: null,
        detectedActions: isRead ? ["SELECT"] : ["ALTER"],
      };
    });
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation(async (input) => {
      executedSqls.push(input.sql);
      const res: DbQueryResult = {
        columns: ["id"],
        rows: [[1]],
        affectedRows: input.sql.toUpperCase().includes("RENAME") ? 1 : 0,
        elapsedMs: 2,
        truncated: false,
        message: "ok",
      };
      return res;
    });

    render(
      <DevWorkbench
        connections={[PG_CONN]}
        selectedConnId={PG_CONN.id}
        openRequest={{ connId: PG_CONN.id, tick: 1 }}
        onSelectConnection={() => {}}
        onOpenNewConnection={() => {}}
        onEditConnection={() => {}}
        onDeleteConnection={() => {}}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.contextMenu(await screen.findByRole("button", { name: /users/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名表（L1）" }));
    fireEvent.change(screen.getByLabelText("新表名"), { target: { value: "users_v2" } });
    fireEvent.click(screen.getByRole("menuitem", { name: "确认重命名（L1）" }));

    const confirmBtn = await screen.findByRole("button", { name: "确认执行变更" });
    expect(assessedSqls).toContain('ALTER TABLE "users" RENAME TO "users_v2";');
    expect(executedSqls).not.toContain('ALTER TABLE "users" RENAME TO "users_v2";');

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(executedSqls).toContain('ALTER TABLE "users" RENAME TO "users_v2";');
      expect(screen.getByRole("button", { name: /users_v2/ })).toBeInTheDocument();
    });
  });
});
