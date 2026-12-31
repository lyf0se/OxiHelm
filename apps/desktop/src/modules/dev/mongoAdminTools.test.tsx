import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { MongoAdminTools } from "./MongoAdminTools";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, RiskAssessment } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    mongoAggregate: vi.fn(),
    mongoListIndexes: vi.fn(),
    mongoCreateIndex: vi.fn(),
    mongoDropIndex: vi.fn(),
    assessCommandRisk: vi.fn(),
  },
}));

const conn: ConnectionSummary = {
  id: "mg-1",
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

const l1: RiskAssessment = {
  level: "l1_write_change",
  summary: "写入确认",
  reasons: [],
  requiresConfirmation: true,
  requiredConfirmPhrase: null,
  detectedActions: ["CREATE INDEX"],
};

const l2: RiskAssessment = {
  ...l1,
  level: "l2_destructive",
  summary: "高危删除",
  requiredConfirmPhrase: "测试 MongoDB",
};

describe("MongoAdminTools 聚合管道与索引管理", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(oxiBridge.mongoListIndexes).mockResolvedValue([
      { name: "_id_", keys: { _id: 1 }, unique: true },
      { name: "email_1", keys: { email: 1 }, unique: true },
    ]);
  });

  it("执行聚合管道并展示结果", async () => {
    vi.mocked(oxiBridge.mongoAggregate).mockResolvedValue({
      documents: [{ _id: "cn", total: 42 }],
      count: 1,
    });
    render(
      <MongoAdminTools
        connection={conn}
        database="shop"
        collection="orders"
        onNotify={vi.fn()}
        onRequestRisk={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.mongoListIndexes).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "执行聚合" }));
    await waitFor(() => {
      expect(oxiBridge.mongoAggregate).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "mg-1", database: "shop", collection: "orders" }),
      );
      expect(screen.getByText(/返回 1 条聚合结果/)).toBeInTheDocument();
    });
  });

  it("新增索引经 L1 风控确认后执行并刷新列表", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1);
    vi.mocked(oxiBridge.mongoCreateIndex).mockResolvedValue({ indexesCreated: ["email_1"] });
    const onRequestRisk = vi.fn(
      (_req: unknown, _a: unknown, run: (phrase?: string) => Promise<void>) => {
        void run();
      },
    );
    render(
      <MongoAdminTools
        connection={conn}
        database="shop"
        collection="orders"
        onNotify={vi.fn()}
        onRequestRisk={onRequestRisk}
      />,
    );
    await waitFor(() => expect(screen.getByText("email_1")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /新增索引/ }));
    await waitFor(() => {
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
      expect(oxiBridge.mongoCreateIndex).toHaveBeenCalledWith(
        expect.objectContaining({ confirmed: true, database: "shop", collection: "orders" }),
      );
    });
  });

  it("删除索引经 L2 风控确认后执行", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l2);
    vi.mocked(oxiBridge.mongoDropIndex).mockResolvedValue({ dropped: "email_1" });
    const onRequestRisk = vi.fn(
      (_req: unknown, _a: unknown, run: (phrase?: string) => Promise<void>) => {
        void run("测试 MongoDB");
      },
    );
    render(
      <MongoAdminTools
        connection={conn}
        database="shop"
        collection="orders"
        onNotify={vi.fn()}
        onRequestRisk={onRequestRisk}
      />,
    );
    await waitFor(() => expect(screen.getByText("email_1")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => {
      expect(oxiBridge.mongoDropIndex).toHaveBeenCalledWith(
        expect.objectContaining({
          indexName: "email_1",
          confirmed: true,
          confirmPhrase: "测试 MongoDB",
        }),
      );
    });
  });
});
