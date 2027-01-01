import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisDataIoModal } from "./RedisDataIoModal";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    listConnections: vi.fn(),
    assessCommandRisk: vi.fn(),
    redisRestoreFromFile: vi.fn(),
    redisTransferKeys: vi.fn(),
    redisBackupToFile: vi.fn(),
    redisCancelTask: vi.fn(),
  },
}));

const conn = (overrides: Partial<ConnectionSummary>): ConnectionSummary => ({
  id: "r1",
  name: "Redis 当前",
  kind: "redis",
  env: "dev",
  host: "127.0.0.1",
  port: 6379,
  username: null,
  database: "0",
  color: null,
  notes: null,
  hasSecret: false,
  readOnly: false,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
  ...overrides,
});

describe("RedisDataIoModal 还原页签连接上下文", () => {
  beforeEach(() => {
    vi.mocked(oxiBridge.listConnections).mockResolvedValue([
      conn({ id: "r1", name: "Redis 当前", readOnly: true }),
      conn({ id: "r2", name: "Redis 目标只读", readOnly: true }),
    ]);
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l2_destructive",
      summary: "高危",
      reasons: [],
      detectedActions: [],
      requiresConfirmation: true,
      requiredConfirmPhrase: "Redis 当前",
    });
  });

  it("还原页签按当前 connection 判定只读，而不是迁移目标连接", async () => {
    render(
      <RedisDataIoModal
        connection={conn({ id: "r1", name: "Redis 当前", readOnly: true })}
        activeDb={0}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.listConnections).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "还原" }));
    fireEvent.change(screen.getByLabelText("还原文件路径"), {
      target: { value: "C:/tmp/backup.jsonl" },
    });
    const startBtn = screen.getByRole("button", { name: "开始还原" });
    expect(startBtn).toBeDisabled();
    expect(screen.getByText(/只读模式/)).toBeInTheDocument();
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
    expect(oxiBridge.redisRestoreFromFile).not.toHaveBeenCalled();
  });

  it("当前 connection 可写时即使迁移目标只读，还原仍按当前 connection 语境预评估", async () => {
    vi.mocked(oxiBridge.listConnections).mockResolvedValue([
      conn({ id: "r1", name: "Redis 当前", readOnly: false }),
      conn({ id: "r2", name: "Redis 目标只读", readOnly: true }),
    ]);
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l2_destructive",
      summary: "高危",
      reasons: [],
      detectedActions: [],
      requiresConfirmation: false,
      requiredConfirmPhrase: null,
    });
    vi.mocked(oxiBridge.redisRestoreFromFile).mockResolvedValue({
      processedKeys: 1,
      skippedKeys: 0,
      elapsedMs: 2,
      message: "还原完成",
    });
    render(
      <RedisDataIoModal
        connection={conn({ id: "r1", name: "Redis 当前", readOnly: false, env: "prod" })}
        activeDb={0}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.listConnections).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "还原" }));
    fireEvent.change(screen.getByLabelText("还原文件路径"), {
      target: { value: "C:/tmp/backup.jsonl" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开始还原" }));
    await waitFor(() => expect(oxiBridge.assessCommandRisk).toHaveBeenCalled());
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({ domain: "redis", env: "prod", targetName: "Redis 当前" }),
    );
    await waitFor(() => expect(oxiBridge.redisRestoreFromFile).toHaveBeenCalled());
  });

  it("迁移并删除源键时源连接只读会被拦截", async () => {
    vi.mocked(oxiBridge.listConnections).mockResolvedValue([
      conn({ id: "r1", name: "Redis 当前", readOnly: true }),
      conn({ id: "r2", name: "Redis 可写目标", readOnly: false }),
    ]);
    render(
      <RedisDataIoModal
        connection={conn({ id: "r1", name: "Redis 当前", readOnly: true })}
        activeDb={0}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.listConnections).toHaveBeenCalled());
    fireEvent.click(screen.getByLabelText("迁移成功后删除源键（DEL）"));
    expect(screen.getByText(/源连接为只读/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始迁移" })).toBeDisabled();
    expect(oxiBridge.redisTransferKeys).not.toHaveBeenCalled();
  });
});
