import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FieldLineageModal } from "./FieldLineageModal";
import { areColumnTypesCompatible, buildFieldLineage, buildTableImpact } from "./fieldLineage";
import type { DbTableStructure } from "../../types/oxihelm";

const usersTable: DbTableStructure = {
  database: "shop",
  table: "Users",
  columns: [
    { name: "Id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "Email", dataType: "VARCHAR(120)", nullable: false, isPrimaryKey: false },
    { name: "CreatedAt", dataType: "datetime", nullable: false, isPrimaryKey: false },
  ],
  foreignKeys: [],
};

const ordersTable: DbTableStructure = {
  database: "shop",
  table: "Orders",
  columns: [
    { name: "Id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "user_id", dataType: "BIGINT UNSIGNED", nullable: false, isPrimaryKey: false },
    { name: "Email", dataType: "varchar(80)", nullable: true, isPrimaryKey: false },
    { name: "CreatedAt", dataType: "timestamp", nullable: false, isPrimaryKey: false },
  ],
  foreignKeys: [
    {
      name: "fk_orders_user",
      columns: ["user_id"],
      referencedTable: "users",
      referencedColumns: ["id"],
      onDelete: "CASCADE",
      onUpdate: "RESTRICT",
    },
  ],
  ddl: "CREATE TABLE `Orders` (`Id` bigint, `user_id` bigint unsigned, CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `Users` (`Id`) ON DELETE CASCADE ON UPDATE RESTRICT);",
};

const orderItemsTable: DbTableStructure = {
  database: "shop",
  table: "OrderItems",
  columns: [
    { name: "Id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "order_id", dataType: "bigint", nullable: false, isPrimaryKey: false },
  ],
  foreignKeys: [
    {
      name: "fk_items_order",
      columns: ["order_id"],
      referencedTable: "Orders",
      referencedColumns: ["Id"],
      onDelete: "CASCADE",
    },
  ],
};

const shipmentsTable: DbTableStructure = {
  database: "shop",
  table: "Shipments",
  columns: [
    { name: "Id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "item_id", dataType: "bigint", nullable: false, isPrimaryKey: false },
  ],
  foreignKeys: [
    {
      name: "fk_shipments_item",
      columns: ["item_id"],
      referencedTable: "OrderItems",
      referencedColumns: ["Id"],
    },
  ],
};

describe("P1-11 字段血缘与表依赖影响分析", () => {
  it("外键精确血缘：保留原始名称、大小写不敏感，并携带约束名与 ON DELETE/UPDATE", () => {
    const graph = buildFieldLineage([ordersTable, usersTable]);
    expect(graph.nodes.map((n) => n.table)).toEqual(["Orders", "Users"]);

    const fkRelations = graph.relations.filter((r) => r.confidence === "foreignKey");
    expect(fkRelations).toHaveLength(1);
    expect(fkRelations[0]).toMatchObject({
      sourceTable: "Orders",
      sourceColumn: "user_id",
      sourceDataType: "BIGINT UNSIGNED",
      targetTable: "Users",
      targetColumn: "Id",
      targetDataType: "bigint",
      constraintName: "fk_orders_user",
      onDelete: "CASCADE",
      onUpdate: "RESTRICT",
      evidenceSource: "foreignKeys",
    });
    expect(fkRelations[0].evidence).toContain("fk_orders_user");
    expect(fkRelations[0].evidence).toContain("ON DELETE CASCADE");
    expect(fkRelations[0].evidence).toContain("ON UPDATE RESTRICT");
  });

  it("DDL 兜底提取外键，且不与元数据外键重复", () => {
    const withoutFkMeta: DbTableStructure = { ...ordersTable, foreignKeys: undefined };
    const fromDdl = buildFieldLineage([withoutFkMeta, usersTable]).relations.filter(
      (r) => r.confidence === "foreignKey",
    );
    expect(fromDdl).toHaveLength(1);
    expect(fromDdl[0]).toMatchObject({
      evidenceSource: "ddl",
      constraintName: "fk_orders_user",
      sourceColumn: "user_id",
      targetTable: "Users",
      targetColumn: "Id",
      onDelete: "CASCADE",
      onUpdate: "RESTRICT",
    });

    const combined = buildFieldLineage([ordersTable, usersTable]).relations.filter(
      (r) => r.confidence === "foreignKey",
    );
    expect(combined).toHaveLength(1);
    expect(combined[0].evidenceSource).toBe("foreignKeys");
  });

  it("同名列推测：仅类型兼容，且与外键关系去重（含反向去重）", () => {
    expect(areColumnTypesCompatible("varchar(32)", "TEXT")).toBe(true);
    expect(areColumnTypesCompatible("int(11) unsigned", "bigint")).toBe(true);
    expect(areColumnTypesCompatible("varchar(32)", "bigint")).toBe(false);

    const graph = buildFieldLineage([ordersTable, usersTable]);
    const sameName = graph.relations.filter((r) => r.confidence === "sameName");
    const pairs = sameName.map((r) => `${r.sourceTable}.${r.sourceColumn}->${r.targetTable}.${r.targetColumn}`);
    expect(pairs).toContain("Users.Email->Orders.Email");
    expect(pairs).toContain("Orders.Email->Users.Email");
    expect(pairs).toContain("Users.CreatedAt->Orders.CreatedAt");
    expect(sameName.every((r) => r.sourceColumn.toLowerCase() === r.targetColumn.toLowerCase())).toBe(true);
    // user_id 与 id 不同名，不应作为同名推测出现
    expect(sameName.some((r) => r.sourceColumn.toLowerCase() === "user_id")).toBe(false);

    // 外键本身恰好同名时，正向与反向的同名推测均被去除
    const authTable: DbTableStructure = {
      database: "shop",
      table: "Auth",
      columns: [
        { name: "id", dataType: "int", nullable: false, isPrimaryKey: true },
        { name: "code", dataType: "varchar(20)", nullable: false, isPrimaryKey: false },
        { name: "label", dataType: "varchar(20)", nullable: true, isPrimaryKey: false },
      ],
    };
    const profileTable: DbTableStructure = {
      database: "shop",
      table: "Profile",
      columns: [
        { name: "id", dataType: "int", nullable: false, isPrimaryKey: true },
        { name: "code", dataType: "varchar(30)", nullable: false, isPrimaryKey: false },
        { name: "label", dataType: "bigint", nullable: true, isPrimaryKey: false },
      ],
      foreignKeys: [
        {
          name: "fk_profile_code",
          columns: ["code"],
          referencedTable: "Auth",
          referencedColumns: ["code"],
        },
      ],
    };
    const dedupGraph = buildFieldLineage([authTable, profileTable]);
    expect(dedupGraph.relations.filter((r) => r.confidence === "foreignKey")).toHaveLength(1);
    const dedupPairs = dedupGraph.relations
      .filter((r) => r.confidence === "sameName")
      .map((r) => `${r.sourceTable}.${r.sourceColumn}->${r.targetTable}.${r.targetColumn}`);
    expect(dedupPairs).toEqual(["Auth.id->Profile.id", "Profile.id->Auth.id"]);
    // label 类型不兼容（varchar vs bigint），不应生成推测
    expect(dedupPairs.some((p) => p.includes("label"))).toBe(false);
  });

  it("递归下游影响与防环：上游为直接依赖，下游按层级传递且循环不无限递归", () => {
    const tables = [usersTable, ordersTable, orderItemsTable, shipmentsTable];
    const { relations } = buildFieldLineage(tables);
    const fkRelations = relations.filter((r) => r.confidence === "foreignKey");

    // 影响评估聚焦确定外键链路（同名推测作为潜在提示可另行传入）
    const usersImpact = buildTableImpact("uSeRs", fkRelations);
    expect(usersImpact.table).toBe("Users");
    expect(usersImpact.upstream).toHaveLength(0);
    expect(usersImpact.downstream.map((e) => e.table)).toEqual([
      "Orders",
      "OrderItems",
      "Shipments",
    ]);
    expect(usersImpact.downstream.map((e) => e.depth)).toEqual([1, 2, 3]);
    expect(usersImpact.downstream[2].path).toEqual(["Users", "Orders", "OrderItems", "Shipments"]);
    expect(usersImpact.downstream[2].transitive).toBe(true);
    expect(usersImpact.downstream[2].confidence).toBe("foreignKey");
    expect(usersImpact.hasCycle).toBe(false);

    const itemsImpact = buildTableImpact("OrderItems", fkRelations);
    expect(itemsImpact.upstream.map((e) => e.table)).toEqual(["Orders"]);
    expect(itemsImpact.downstream.map((e) => e.table)).toEqual(["Shipments"]);

    // 传入全部关系时，同名推测同样参与影响传播并保留置信度
    const allRelationsImpact = buildTableImpact("Users", relations);
    expect(allRelationsImpact.downstream.map((e) => e.table)).toContain("Orders");
    expect(allRelationsImpact.downstream.some((e) => e.confidence === "sameName")).toBe(true);

    // 构造 B ↔ C 双向外键环，外加 A ← B
    const tableA: DbTableStructure = {
      database: "db",
      table: "A",
      columns: [{ name: "id", dataType: "int", nullable: false, isPrimaryKey: true }],
    };
    const tableB: DbTableStructure = {
      database: "db",
      table: "B",
      columns: [
        { name: "id", dataType: "int", nullable: false, isPrimaryKey: true },
        { name: "a_id", dataType: "int", nullable: false, isPrimaryKey: false },
        { name: "c_id", dataType: "int", nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [
        { name: "fk_b_a", columns: ["a_id"], referencedTable: "A", referencedColumns: ["id"] },
        { name: "fk_b_c", columns: ["c_id"], referencedTable: "C", referencedColumns: ["id"] },
      ],
    };
    const tableC: DbTableStructure = {
      database: "db",
      table: "C",
      columns: [
        { name: "id", dataType: "int", nullable: false, isPrimaryKey: true },
        { name: "b_id", dataType: "int", nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [
        { name: "fk_c_b", columns: ["b_id"], referencedTable: "B", referencedColumns: ["id"] },
      ],
    };
    const cyclic = buildFieldLineage([tableA, tableB, tableC]);
    const cyclicFks = cyclic.relations.filter((r) => r.confidence === "foreignKey");
    const aImpact = buildTableImpact("a", cyclicFks);
    expect(aImpact.downstream.map((e) => e.table)).toEqual(["B", "C"]);
    expect(aImpact.hasCycle).toBe(true);
    const bImpact = buildTableImpact("B", cyclicFks);
    expect(bImpact.downstream.map((e) => e.table)).toEqual(["C"]);
    expect(bImpact.hasCycle).toBe(true);
  });

  it("弹窗展示上下游与字段血缘，支持表名搜索筛选、置信度筛选、跳转回调与 Esc/遮罩关闭", () => {
    const onClose = vi.fn();
    const onJumpToTable = vi.fn();
    const tables = [usersTable, ordersTable, orderItemsTable];

    render(
      <FieldLineageModal
        connName="dev_mysql"
        database="shop"
        tables={tables}
        focusTable="orders"
        onClose={onClose}
        onJumpToTable={onJumpToTable}
      />,
    );

    expect(screen.getByRole("dialog", { name: "字段血缘与表依赖影响分析" })).toBeInTheDocument();
    expect(screen.getByText("dev_mysql / shop")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择表 Orders" })).toHaveClass("bg-accent-soft");
    const upstreamRegion = screen.getByRole("region", { name: "上游依赖" });
    const downstreamRegion = screen.getByRole("region", { name: "下游影响" });
    expect(within(upstreamRegion).getByRole("button", { name: "跳转表 Users" })).toBeInTheDocument();
    expect(
      within(downstreamRegion).getByRole("button", { name: "跳转表 OrderItems" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Orders.user_id")).toBeInTheDocument();
    expect(
      screen.getAllByText(/fk_orders_user · ON DELETE CASCADE · ON UPDATE RESTRICT/).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("确定 · 外键").length).toBeGreaterThan(0);
    expect(screen.getAllByText("可能 · 同名").length).toBeGreaterThan(0);

    // 表名搜索筛选
    fireEvent.change(screen.getByLabelText("搜索表名"), { target: { value: "orderitems" } });
    expect(screen.getByRole("button", { name: "选择表 OrderItems" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择表 Users" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择表 Orders" })).not.toBeInTheDocument();

    // 切换选中表并验证跳转回调
    fireEvent.click(screen.getByRole("button", { name: "选择表 OrderItems" }));
    fireEvent.click(
      within(screen.getByRole("region", { name: "上游依赖" })).getByRole("button", {
        name: "跳转表 Orders",
      }),
    );
    expect(onJumpToTable).toHaveBeenCalledWith("Orders");
    fireEvent.click(screen.getByRole("button", { name: "跳转到 OrderItems 表数据" }));
    expect(onJumpToTable).toHaveBeenCalledWith("OrderItems");

    // 仅看确定外键时，同名推测徽标消失
    fireEvent.click(screen.getByRole("button", { name: "仅确定外键" }));
    expect(screen.queryByText("可能 · 同名")).not.toBeInTheDocument();
    expect(screen.getAllByText("确定 · 外键").length).toBeGreaterThan(0);

    // Esc 关闭
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点击遮罩关闭弹窗，点击弹窗内部不关闭", () => {
    const onClose = vi.fn();
    render(
      <FieldLineageModal
        connName="dev_mysql"
        database="shop"
        tables={[usersTable]}
        onClose={onClose}
      />,
    );
    const backdrop = screen.getByRole("dialog").parentElement;
    expect(backdrop).not.toBeNull();
    if (!backdrop) return;

    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 内部点击不应触发关闭
    fireEvent.mouseDown(screen.getByRole("dialog"));
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
