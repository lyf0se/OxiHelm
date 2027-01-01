import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TableDesignerModal } from "./TableDesignerModal";
import type { ConnectionSummary } from "../../types/oxihelm";

const sampleMysql: ConnectionSummary = {
  id: "mysql-1",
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

describe("M2.2 TableDesignerModal 可视化建表与改表交互", () => {
  it("支持可视化新建表、添加字段与唯一索引并预览执行 DDL", async () => {
    const onExecuteDdl = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <TableDesignerModal
        mode="create"
        conn={sampleMysql}
        database="shop"
        onExecuteDdl={onExecuteDdl}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByLabelText("表名"), { target: { value: "products" } });
    fireEvent.click(screen.getByRole("button", { name: "添加字段" }));
    fireEvent.change(screen.getByLabelText("字段 2 名称"), { target: { value: "sku" } });
    fireEvent.change(screen.getByLabelText("字段 2 类型"), { target: { value: "VARCHAR(64)" } });

    fireEvent.click(screen.getByRole("button", { name: /索引/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加索引" }));
    fireEvent.click(screen.getByRole("button", { name: "sku" }));
    fireEvent.click(screen.getByRole("button", { name: "执行建表" }));

    await waitFor(() => {
      expect(onExecuteDdl).toHaveBeenCalledWith(
        sampleMysql,
        "shop",
        expect.arrayContaining([
          expect.stringContaining("CREATE TABLE `shop`.`products`"),
          expect.stringContaining("CREATE INDEX"),
        ]),
        "products",
      );
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("外键页签支持新增外键并随 CREATE TABLE 生成表级约束", async () => {
    const onExecuteDdl = vi.fn().mockResolvedValue(undefined);
    render(
      <TableDesignerModal
        mode="create"
        conn={sampleMysql}
        database="shop"
        onExecuteDdl={onExecuteDdl}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("表名"), { target: { value: "orders" } });
    fireEvent.click(screen.getByRole("button", { name: /外键/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加外键" }));
    fireEvent.change(screen.getByLabelText("外键 1 约束名"), {
      target: { value: "fk_orders_user" },
    });
    fireEvent.change(screen.getByLabelText("外键 1 目标表"), { target: { value: "users" } });
    fireEvent.change(screen.getByLabelText("外键 1 目标列"), { target: { value: "id" } });
    fireEvent.change(screen.getByLabelText("外键 1 ON DELETE"), {
      target: { value: "CASCADE" },
    });

    expect(screen.getByText(/CONSTRAINT `fk_orders_user` FOREIGN KEY/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "执行建表" }));
    await waitFor(() => {
      expect(onExecuteDdl).toHaveBeenCalledWith(
        sampleMysql,
        "shop",
        expect.arrayContaining([
          expect.stringContaining(
            "CONSTRAINT `fk_orders_user` FOREIGN KEY (`id`) REFERENCES `users` (`id`) ON DELETE CASCADE",
          ),
        ]),
        "orders",
      );
    });
  });

  it("alter 模式从表结构预填外键草稿，修改后生成 DROP + ADD", async () => {
    const onExecuteDdl = vi.fn().mockResolvedValue(undefined);
    const structure = {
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
        {
          name: "user_id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: false,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      indexes: [],
      foreignKeys: [
        {
          name: "fk_orders_user",
          columns: ["user_id"],
          referencedTable: "users",
          referencedColumns: ["id"],
          onDelete: "RESTRICT",
          onUpdate: "NO ACTION",
        },
      ],
      ddl: null,
    };

    render(
      <TableDesignerModal
        mode="alter"
        conn={sampleMysql}
        database="shop"
        initialStructure={structure}
        onExecuteDdl={onExecuteDdl}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /外键/ }));
    expect(screen.getByLabelText("外键 1 约束名")).toHaveValue("fk_orders_user");
    expect(screen.getByLabelText("外键 1 目标表")).toHaveValue("users");
    fireEvent.change(screen.getByLabelText("外键 1 ON DELETE"), {
      target: { value: "CASCADE" },
    });

    fireEvent.click(screen.getByRole("button", { name: "应用结构变更" }));
    await waitFor(() => {
      expect(onExecuteDdl).toHaveBeenCalledWith(
        sampleMysql,
        "shop",
        [
          "ALTER TABLE `shop`.`orders` DROP FOREIGN KEY `fk_orders_user`;",
          "ALTER TABLE `shop`.`orders` ADD CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;",
        ],
        "orders",
      );
    });
  });

  it("SQLite alter 模式禁用外键写操作并提示重建表", () => {
    const sqliteConn: ConnectionSummary = { ...sampleMysql, id: "sqlite-1", kind: "sqlite" };
    const structure = {
      database: "main",
      table: "orders",
      columns: [
        {
          name: "id",
          dataType: "INTEGER",
          nullable: false,
          isPrimaryKey: true,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      indexes: [],
      foreignKeys: [],
      ddl: null,
    };
    render(
      <TableDesignerModal
        mode="alter"
        conn={sqliteConn}
        database="main"
        initialStructure={structure}
        onExecuteDdl={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /外键/ }));
    expect(screen.getByText(/SQLite 不支持直接修改外键，请重建表/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加外键" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "应用结构变更" })).toBeDisabled();
  });
});

describe("P1-4 表设计器保存前 DDL 行级 diff 高亮", () => {
  it("alter 模式展示原始 DDL → 生成 DDL 的删除/新增高亮，可切换原文并复制完整 DDL", async () => {
    const structure = {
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
        {
          name: "user_id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: false,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      indexes: [],
      foreignKeys: [
        {
          name: "fk_orders_user",
          columns: ["user_id"],
          referencedTable: "users",
          referencedColumns: ["id"],
          onDelete: "RESTRICT",
          onUpdate: "NO ACTION",
        },
      ],
      ddl: [
        "CREATE TABLE `shop`.`orders` (",
        "  `id` bigint NOT NULL,",
        "  `user_id` bigint NOT NULL,",
        "  CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT",
        ");",
      ].join("\n"),
    };
    const onCopyText = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <TableDesignerModal
        mode="alter"
        conn={sampleMysql}
        database="shop"
        initialStructure={structure}
        onExecuteDdl={vi.fn()}
        onCopyText={onCopyText}
        onClose={vi.fn()}
      />,
    );

    // 尚未修改结构时无待执行 DDL
    expect(screen.getByText(/当前未检测到结构变更/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /外键/ }));
    fireEvent.change(screen.getByLabelText("外键 1 ON DELETE"), { target: { value: "CASCADE" } });

    expect(screen.getByText(/保存前 DDL 变更对比/)).toBeInTheDocument();
    expect(screen.getByText(/\/ -\d+ 行/)).toBeInTheDocument();
    const removed = container.querySelectorAll('[data-diff-kind="removed"]');
    const added = container.querySelectorAll('[data-diff-kind="added"]');
    expect(removed.length).toBe(5);
    // 两条 ALTER 语句之间的空行分隔符同样计入新增行
    expect(added.length).toBe(3);
    expect(added[0].textContent).toContain("ALTER TABLE `shop`.`orders` DROP FOREIGN KEY");
    expect(added[2].textContent).toContain("ADD CONSTRAINT `fk_orders_user` FOREIGN KEY");
    expect(container.querySelector('[data-diff-kind="removed"]')?.textContent).toContain(
      "CREATE TABLE `shop`.`orders`",
    );
    // 原始 DDL 删除行与新增行分别着色
    expect(removed[0].className).toContain("text-red-300");
    expect(added[0].className).toContain("text-emerald-300");

    // 切换原文视图：diff 行隐藏，完整 DDL 原文可见
    fireEvent.click(screen.getByRole("tab", { name: "原文" }));
    expect(container.querySelectorAll('[data-diff-kind]').length).toBe(0);
    expect(screen.getByText(/ADD CONSTRAINT `fk_orders_user` FOREIGN KEY/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /复制 DDL/ }));
    expect(onCopyText).toHaveBeenCalledWith(
      expect.stringContaining("ALTER TABLE `shop`.`orders` DROP FOREIGN KEY `fk_orders_user`;"),
      "变更 DDL",
    );
  });
});
