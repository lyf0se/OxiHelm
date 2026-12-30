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
});
