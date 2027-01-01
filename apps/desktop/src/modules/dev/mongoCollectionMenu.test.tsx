import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoPanel } from "./MongoPanel";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbSchemaTree } from "../../types/oxihelm";

const CONN: ConnectionSummary = {
  id: "conn-mongo-menu",
  name: "测试 MongoDB",
  kind: "mongodb",
  env: "dev",
  host: "127.0.0.1",
  port: 27017,
  username: null,
  database: "shop",
  color: null,
  notes: null,
  hasSecret: false,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const SCHEMA: DbSchemaTree = {
  databases: [
    {
      name: "shop",
      tables: [
        { name: "orders", tableType: "COLLECTION", rowEstimate: 2, comment: null },
        { name: "users", tableType: "COLLECTION", rowEstimate: 1, comment: null },
      ],
    },
  ],
};

function mockReadOnlyBridges() {
  vi.spyOn(oxiBridge, "mongoQueryDocuments").mockResolvedValue({
    database: "shop",
    collection: "orders",
    documents: [],
    inferredFields: [],
    totalCount: 0,
    page: 1,
    pageSize: 25,
    elapsedMs: 1,
    message: "ok",
  });
  vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue({
    database: "shop",
    table: "orders",
    columns: [],
    indexes: [],
    foreignKeys: [],
    ddl: null,
  });
  vi.spyOn(oxiBridge, "mongoListIndexes").mockResolvedValue([]);
}

function renderPanel() {
  const onCopyText = vi.fn().mockResolvedValue(undefined);
  render(
    <MongoPanel
      connection={CONN}
      schema={SCHEMA}
      testInfo={null}
      testing={false}
      selectedTarget={{ database: "shop", collection: "orders" }}
      onSelectTarget={vi.fn()}
      onReconnect={vi.fn().mockResolvedValue(undefined)}
      onCopyText={onCopyText}
      onNotify={vi.fn()}
      onRequestRisk={vi.fn()}
    />,
  );
  return { onCopyText };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P1-2 MongoDB 集合右键菜单", () => {
  it("右键集合下拉打开菜单，支持复制集合名 / 限定名 / Esc 与外部点击关闭，且不提供删除集合", async () => {
    mockReadOnlyBridges();
    const { onCopyText } = renderPanel();
    await waitFor(() => expect(oxiBridge.mongoQueryDocuments).toHaveBeenCalled());

    const select = screen.getByLabelText("选择 MongoDB 集合");
    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    const menu = screen.getByRole("menu", { name: "集合右键菜单" });
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveTextContent("shop.orders");
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "复制集合名",
      "复制限定名（跨库粘贴）",
      "查看索引 / 字段与索引",
      "在聚合管道中使用",
    ]);
    expect(screen.queryByRole("menuitem", { name: /删除/ })).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "复制集合名" }));
    expect(onCopyText).toHaveBeenCalledWith("orders", "集合名");
    expect(screen.queryByRole("menu", { name: "集合右键菜单" })).toBeNull();

    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制限定名（跨库粘贴）" }));
    expect(onCopyText).toHaveBeenLastCalledWith("shop.orders", "限定名");

    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "集合右键菜单" })).toBeNull();

    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    expect(screen.getByRole("menu", { name: "集合右键菜单" })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu", { name: "集合右键菜单" })).toBeNull();
  });

  it("「查看索引 / 字段与索引」与「在聚合管道中使用」切到结构视图并定位到管理工具", async () => {
    mockReadOnlyBridges();
    renderPanel();
    await waitFor(() => expect(oxiBridge.mongoQueryDocuments).toHaveBeenCalled());
    const select = screen.getByLabelText("选择 MongoDB 集合");

    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "查看索引 / 字段与索引" }));
    await waitFor(() => {
      expect(screen.getByText("聚合管道（只读，禁止 $out/$merge）")).toBeInTheDocument();
    });
    expect(oxiBridge.dbTableStructure).toHaveBeenCalledWith(CONN.id, "shop", "orders");

    fireEvent.contextMenu(select, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "在聚合管道中使用" }));
    const pipeline = screen.getByLabelText("MongoDB 聚合管道 JSON");
    expect(pipeline).toHaveAttribute("id", "mongo-aggregate-pipeline");
    await waitFor(() => expect(document.activeElement).toBe(pipeline));
  });
});
