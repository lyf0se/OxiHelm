import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import { commonTypesForKind } from "./ddlBuilder";
import { buildTableSelectSql, defaultSqlForKind, isSystemDb } from "./helpers";
import {
  MongoPanel,
  buildMongoRiskCommand,
  extractDocIdFilter,
  formatMongoId,
} from "./MongoPanel";
import type { ConnectionSummary, DbSchemaTree } from "../../types/oxihelm";

const mongoConn: ConnectionSummary = {
  id: "conn-mongo-1",
  name: "prod_mongo",
  kind: "mongodb",
  env: "prod",
  host: "127.0.0.1",
  port: 27017,
  username: "admin",
  database: "shop",
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const mongoSchema: DbSchemaTree = {
  databases: [
    {
      name: "shop",
      tables: [{ name: "orders", tableType: "COLLECTION", rowEstimate: 2 }],
    },
  ],
};

describe("M3.1 原生驱动覆盖（MongoDB / ClickHouse / SQL Server）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("ClickHouse 与 SQL Server 方言引用、分页查询与常用类型定义准确", () => {
    expect(quoteTableIdent("clickhouse", "analytics", "events")).toBe("`analytics`.`events`");
    expect(quoteColumnIdent("clickhouse", "event_time")).toBe("`event_time`");
    expect(
      buildTableSelectSql("clickhouse", "analytics", "events", "status = 200", "", 1, 50),
    ).toBe("SELECT * FROM `analytics`.`events` WHERE status = 200 LIMIT 50;");
    expect(defaultSqlForKind("clickhouse")).toContain("currentDatabase()");
    expect(isSystemDb("clickhouse", "system")).toBe(true);
    expect(commonTypesForKind("clickhouse")).toContain("LowCardinality(String)");

    expect(quoteTableIdent("sqlserver", "app_db", "sales.orders")).toBe("[sales].[orders]");
    expect(quoteColumnIdent("sqlserver", "order_id")).toBe("[order_id]");
    expect(
      buildTableSelectSql("sqlserver", "app_db", "orders", "total > 10", "", 1, 100),
    ).toBe("SELECT TOP 100 * FROM [orders] WHERE total > 10;");
    expect(
      buildTableSelectSql("sqlserver", "app_db", "orders", "", "", 2, 50),
    ).toBe("SELECT * FROM [orders] ORDER BY (SELECT NULL) OFFSET 50 ROWS FETCH NEXT 50 ROWS ONLY;");
    expect(isSystemDb("sqlserver", "msdb")).toBe(true);
    expect(commonTypesForKind("sqlserver")).toContain("UNIQUEIDENTIFIER");
  });

  it("MongoDB 风控命令生成与 _id 提取纯函数正确", () => {
    expect(buildMongoRiskCommand("insert", "shop", "orders")).toContain("INSERT INTO shop.orders");
    expect(buildMongoRiskCommand("delete", "shop", "orders", '{"_id":"abc"}')).toContain("WHERE");
    expect(buildMongoRiskCommand("delete", "shop", "orders", "{}")).not.toContain("WHERE");

    const doc = { _id: { $oid: "507f1f77bcf86cd799439011" }, status: "paid" };
    expect(formatMongoId(doc._id)).toBe("507f1f77bcf86cd799439011");
    expect(extractDocIdFilter(doc)).toBe('{"_id":{"$oid":"507f1f77bcf86cd799439011"}}');
  });

  it("MongoPanel 支持文档分页浏览、表格/结构切换，且新增/删除文档强制走风控闭环", async () => {
    const querySpy = vi.spyOn(oxiBridge, "mongoQueryDocuments").mockResolvedValue({
      database: "shop",
      collection: "orders",
      documents: [
        {
          _id: { $oid: "507f1f77bcf86cd799439011" },
          orderNo: "ORD-001",
          amount: 199.5,
        },
      ],
      inferredFields: ["_id", "orderNo", "amount"],
      totalCount: 1,
      page: 1,
      pageSize: 25,
      elapsedMs: 7,
      message: "第 1 页返回 1 条文档（共 1 条）",
    });

    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue({
      database: "shop",
      table: "orders",
      columns: [
        {
          name: "_id",
          dataType: "ObjectId",
          nullable: false,
          isPrimaryKey: true,
          extra: "采样覆盖 1/1",
        },
      ],
      indexes: [
        {
          name: "_id_",
          columns: ["_id (1)"],
          isUnique: true,
          isPrimary: true,
          indexType: "MongoDB",
        },
      ],
      foreignKeys: [],
      ddl: null,
    });

    const assessSpy = vi.spyOn(oxiBridge, "assessCommandRisk").mockResolvedValue({
      level: "l2_destructive",
      summary: "高危破坏性操作（红线拦截）",
      reasons: ["生产环境（PROD）红线保护已激活"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "prod_mongo",
      detectedActions: ["DELETE"],
    });
    const deleteSpy = vi.spyOn(oxiBridge, "mongoDeleteDocument").mockResolvedValue({
      matchedCount: 1,
      modifiedCount: 0,
      deletedCount: 1,
      insertedId: null,
      elapsedMs: 4,
      message: "已删除 1 条文档",
    });

    const onRequestRisk = vi.fn();

    render(
      <MongoPanel
        connection={mongoConn}
        schema={mongoSchema}
        testInfo={{ ok: true, serverVersion: "MongoDB 7.0.14", elapsedMs: 5, message: "ok" }}
        testing={false}
        selectedTarget={{ database: "shop", collection: "orders" }}
        onSelectTarget={vi.fn()}
        onReconnect={vi.fn().mockResolvedValue(undefined)}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onNotify={vi.fn()}
        onRequestRisk={onRequestRisk}
      />,
    );

    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText("_id: 507f1f77bcf86cd799439011")).toBeInTheDocument();
    });

    // 切换表格视图
    fireEvent.click(screen.getByRole("button", { name: /表格视图/ }));
    expect(screen.getByText("ORD-001")).toBeInTheDocument();

    // 删除文档必须经风控确认
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => {
      expect(assessSpy).toHaveBeenCalled();
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
    });
    expect(deleteSpy).not.toHaveBeenCalled();

    const runFn = onRequestRisk.mock.calls[0][2] as (phrase?: string) => Promise<void>;
    await runFn("prod_mongo");
    expect(deleteSpy).toHaveBeenCalledWith({
      connectionId: "conn-mongo-1",
      database: "shop",
      collection: "orders",
      filterJson: '{"_id":{"$oid":"507f1f77bcf86cd799439011"}}',
      confirmed: true,
      confirmPhrase: "prod_mongo",
    });

    // 切换「字段与索引」结构视图
    fireEvent.click(screen.getByRole("button", { name: /字段与索引/ }));
    await waitFor(() => {
      expect(screen.getByText("_id_")).toBeInTheDocument();
      expect(screen.getByText("ObjectId")).toBeInTheDocument();
    });
  });
});
