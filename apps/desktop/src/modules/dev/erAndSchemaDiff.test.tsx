import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { buildExportableErSvg, computeErDiagramLayout } from "./erDiagramLayout";
import { ErDiagramModal } from "./ErDiagramModal";
import { computeSchemaDiff, generateMigrationSql } from "./schemaDiffEngine";
import { SchemaDiffModal } from "./SchemaDiffModal";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

const usersTable: DbTableStructure = {
  database: "shop",
  table: "users",
  columns: [
    { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "email", dataType: "varchar(120)", nullable: false, isPrimaryKey: false },
  ],
  indexes: [
    { name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true },
    { name: "uk_users_email", columns: ["email"], isUnique: true, isPrimary: false },
  ],
  foreignKeys: [],
  ddl: "CREATE TABLE `users` (`id` bigint PRIMARY KEY, `email` varchar(120) NOT NULL);",
};

const ordersTable: DbTableStructure = {
  database: "shop",
  table: "orders",
  columns: [
    { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
    { name: "user_id", dataType: "bigint", nullable: false, isPrimaryKey: false },
    { name: "status", dataType: "varchar(32)", nullable: false, isPrimaryKey: false },
  ],
  indexes: [
    { name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true },
    { name: "idx_orders_user", columns: ["user_id"], isUnique: false, isPrimary: false },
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
  ddl: null,
};

const isolatedAuditTable: DbTableStructure = {
  database: "shop",
  table: "audit_logs",
  columns: [{ name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true }],
  indexes: [],
  foreignKeys: [],
  ddl: null,
};

const devMysqlConn: ConnectionSummary = {
  id: "conn-dev",
  name: "dev_mysql",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop_dev",
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const prodMysqlConn: ConnectionSummary = {
  id: "conn-prod",
  name: "prod_mysql",
  kind: "mysql",
  env: "prod",
  host: "10.0.0.10",
  port: 3306,
  username: "root",
  database: "shop_prod",
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

describe("M3.2 ER 关系图（SVG）与 Schema Diff 结构对比", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("ER 图自动拓扑排布：父表靠左、子表靠右、生成外键贝塞尔连线与独立 SVG", () => {
    const layout = computeErDiagramLayout([ordersTable, usersTable, isolatedAuditTable]);
    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges).toHaveLength(1);

    const uNode = layout.nodes.find((n) => n.table === "users");
    const oNode = layout.nodes.find((n) => n.table === "orders");
    const aNode = layout.nodes.find((n) => n.table === "audit_logs");
    expect(uNode).toBeDefined();
    expect(oNode).toBeDefined();
    expect(aNode).toBeDefined();
    if (!uNode || !oNode || !aNode) return;

    expect(uNode.x).toBeLessThan(oNode.x);
    expect(aNode.degree).toBe(0);
    expect(layout.edges[0].fromTable).toBe("orders");
    expect(layout.edges[0].toTable).toBe("users");
    expect(layout.edges[0].pathD).toContain("M ");

    const svg = buildExportableErSvg(layout, "shop ER");
    expect(svg).toContain("<svg ");
    expect(svg).toContain("users");
    expect(svg).toContain("orders");
    expect(svg).toContain("user_id → id");
  });

  it("Schema Diff 精准检出增删改表/列/索引/外键并按安全顺序生成迁移 SQL", () => {
    const targetOrdersOld: DbTableStructure = {
      ...ordersTable,
      database: "shop_prod",
      columns: [
        { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
        { name: "user_id", dataType: "int", nullable: true, isPrimaryKey: false },
        { name: "legacy_col", dataType: "varchar(50)", nullable: true, isPrimaryKey: false },
      ],
      indexes: [{ name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true }],
      foreignKeys: [],
    };
    const targetExtraLegacy: DbTableStructure = {
      database: "shop_prod",
      table: "legacy_tmp",
      columns: [{ name: "id", dataType: "int", nullable: false, isPrimaryKey: true }],
      indexes: [],
      foreignKeys: [],
      ddl: null,
    };

    const report = computeSchemaDiff(
      [usersTable, ordersTable],
      [targetOrdersOld, targetExtraLegacy],
      "mysql",
      "shop_prod",
    );

    expect(report.tablesAdded).toBe(1); // users
    expect(report.tablesRemoved).toBe(1); // legacy_tmp
    expect(report.tablesModified).toBe(1); // orders
    expect(report.destructiveCount).toBeGreaterThanOrEqual(3); // 删表 + 改类型 + 删列

    const allIds = new Set(report.groups.flatMap((g) => g.items.map((i) => i.id)));
    const { script, executableStatements } = generateMigrationSql(report, allIds);
    expect(script).toContain("CREATE TABLE `users`");
    expect(script).toContain("ADD COLUMN `status`");
    expect(script).toContain("MODIFY COLUMN `user_id` bigint NOT NULL");
    expect(script).toContain("CREATE INDEX `idx_orders_user`");
    expect(script).toContain("ADD CONSTRAINT `fk_orders_user`");
    expect(script).toContain("DROP COLUMN `legacy_col`");
    expect(script).toContain("DROP TABLE `shop_prod`.`legacy_tmp`");

    // 验证执行顺序：建表一定在删表之前
    const createIdx = executableStatements.findIndex((s) => s.startsWith("CREATE TABLE"));
    const dropIdx = executableStatements.findIndex((s) => s.startsWith("DROP TABLE"));
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(createIdx);
  });

  it("ErDiagramModal 支持加载库表、筛选仅看关联表与定位打开表", async () => {
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockResolvedValue([
      { name: "users", tableType: "TABLE" },
      { name: "orders", tableType: "TABLE" },
      { name: "audit_logs", tableType: "TABLE" },
    ]);
    vi.spyOn(oxiBridge, "dbTableStructure").mockImplementation(async (_cid, _db, tbl) => {
      if (tbl === "users") return usersTable;
      if (tbl === "orders") return ordersTable;
      return isolatedAuditTable;
    });

    const onLocateTable = vi.fn();
    const onClose = vi.fn();

    render(
      <ErDiagramModal
        connection={devMysqlConn}
        database="shop"
        onClose={onClose}
        onNotify={vi.fn()}
        onLocateTable={onLocateTable}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("3 表 · 1 外键关系")).toBeInTheDocument();
    });

    // 勾选「仅看关联表」后隐藏孤立表 audit_logs
    fireEvent.click(screen.getByLabelText("仅看关联表"));
    expect(screen.getByText("2 表 · 1 外键关系")).toBeInTheDocument();

    // 双击表卡片定位打开
    fireEvent.doubleClick(screen.getByText("orders"));
    expect(onLocateTable).toHaveBeenCalledWith(devMysqlConn, "shop", "orders");
    expect(onClose).toHaveBeenCalled();
  });

  it("SchemaDiffModal 对比双端结构并强制经风控确认后执行迁移脚本", async () => {
    vi.spyOn(oxiBridge, "dbSchemaTree").mockImplementation(async (cid) => ({
      databases: [{ name: cid === "conn-dev" ? "shop_dev" : "shop_prod", tables: [] }],
    }));
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockImplementation(async (_cid, db) =>
      db === "shop_dev"
        ? [{ name: "users", tableType: "TABLE" }]
        : [],
    );
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(usersTable);

    const assessSpy = vi.spyOn(oxiBridge, "assessCommandRisk").mockResolvedValue({
      level: "l2_destructive",
      summary: "高危破坏性操作（红线拦截）",
      reasons: ["生产环境（PROD）红线保护已激活"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "prod_mysql",
      detectedActions: ["CREATE"],
    });
    const batchSpy = vi.spyOn(oxiBridge, "dbExecuteBatchTx").mockResolvedValue({
      executedCount: 1,
      totalAffectedRows: 0,
      elapsedMs: 11,
      message: "事务提交成功",
    });

    const onRequestRisk = vi.fn();

    render(
      <SchemaDiffModal
        connections={[devMysqlConn, prodMysqlConn]}
        initialSourceConn={devMysqlConn}
        initialSourceDb="shop_dev"
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onOpenSqlInNewTab={vi.fn()}
        onRequestRisk={onRequestRisk}
      />,
    );

    // 切换目标连接到 prod_mysql
    fireEvent.change(screen.getByLabelText("目标数据库连接"), { target: { value: "conn-prod" } });
    await waitFor(() => {
      expect((screen.getByLabelText("目标数据库名") as HTMLSelectElement).value).toBe("shop_prod");
    });

    fireEvent.click(screen.getByRole("button", { name: /开始对比/ }));
    await waitFor(() => {
      expect(screen.getByText(/新增表（2 列/)).toBeInTheDocument();
    });

    // 切到迁移 SQL 页签确认 DDL 预览
    fireEvent.click(screen.getByRole("button", { name: /迁移 SQL/ }));
    expect(screen.getByText(/CREATE TABLE `users`/)).toBeInTheDocument();

    // 点击执行迁移必须走风控
    fireEvent.click(screen.getByRole("button", { name: /风控确认并执行迁移/ }));
    await waitFor(() => {
      expect(assessSpy).toHaveBeenCalled();
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
    });
    expect(batchSpy).not.toHaveBeenCalled();

    const runFn = onRequestRisk.mock.calls[0][2] as (phrase?: string) => Promise<void>;
    await runFn("prod_mysql");
    expect(batchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-prod",
        database: "shop_prod",
        confirmed: true,
        confirmPhrase: "prod_mysql",
      }),
    );
  });

  it("P2 SchemaDiffModal 目标库为只读连接时禁用迁移执行并附 Tooltip", async () => {
    vi.spyOn(oxiBridge, "dbSchemaTree").mockImplementation(async (cid) => ({
      databases: [{ name: cid === "conn-dev" ? "shop_dev" : "shop_ro", tables: [] }],
    }));
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockImplementation(async (_cid, db) =>
      db === "shop_dev" ? [{ name: "users", tableType: "TABLE" }] : [],
    );
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(usersTable);
    const assessSpy = vi.spyOn(oxiBridge, "assessCommandRisk");
    const readOnlyTarget: ConnectionSummary = {
      ...prodMysqlConn,
      id: "conn-ro",
      name: "ro_mysql",
      readOnly: true,
      database: "shop_ro",
    };
    render(
      <SchemaDiffModal
        connections={[devMysqlConn, readOnlyTarget]}
        initialSourceConn={devMysqlConn}
        initialSourceDb="shop_dev"
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onOpenSqlInNewTab={vi.fn()}
        onRequestRisk={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("目标数据库连接"), { target: { value: "conn-ro" } });
    await waitFor(() => {
      expect((screen.getByLabelText("目标数据库名") as HTMLSelectElement).value).toBe("shop_ro");
    });
    fireEvent.click(screen.getByRole("button", { name: /开始对比/ }));
    await waitFor(() => {
      expect(screen.getByText(/新增表（2 列/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /迁移 SQL/ }));
    const execBtn = screen.getByRole("button", { name: /风控确认并执行迁移/ });
    expect(execBtn).toBeDisabled();
    expect(execBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    fireEvent.click(execBtn);
    expect(assessSpy).not.toHaveBeenCalled();
  });

});
