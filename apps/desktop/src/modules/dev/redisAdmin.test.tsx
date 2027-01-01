import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisPanel } from "./RedisPanel";
import { oxiBridge } from "../../lib/bridge";
import { createImeGate } from "../../lib/ime";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import type { ConnectionSummary, RedisKeyDetail, RiskAssessment } from "../../types/oxihelm";
import type { RedisPanelProps } from "./RedisPanel";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    redisScanKeysPage: vi.fn(),
    assessCommandRisk: vi.fn(),
    redisDeleteKeys: vi.fn(),
    redisSetKeyTtl: vi.fn(),
    redisSlowlog: vi.fn(),
  },
}));

const CONN: ConnectionSummary = {
  id: "redis-1",
  name: "测试 Redis",
  kind: "redis",
  env: "dev",
  host: "127.0.0.1",
  port: 6379,
  username: null,
  database: "0",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const READ_ONLY_CONN: ConnectionSummary = { ...CONN, id: "redis-ro", name: "只读 Redis", readOnly: true };

const L1_CONFIRM: RiskAssessment = {
  level: "l1_write_change",
  summary: "Redis 写入变更",
  reasons: ["DEL 会删除键"],
  requiresConfirmation: true,
  requiredConfirmPhrase: null,
  detectedActions: ["DEL"],
};

function makeProps(overrides: Partial<RedisPanelProps> = {}): RedisPanelProps {
  return {
    openConns: { [CONN.id]: true },
    redisPattern: "*",
    setRedisPattern: vi.fn(),
    scanningRedis: false,
    redisViewMode: "text",
    setRedisViewMode: vi.fn(),
    redisCmd: "",
    setRedisCmd: vi.fn(),
    runningRedisCmd: false,
    redisDisplayMode: "flat",
    setRedisDisplayMode: vi.fn(),
    expandedRedisFolders: {},
    setExpandedRedisFolders: vi.fn(),
    setRedisEditor: vi.fn(),
    setRedisEditorError: vi.fn(),
    imeGateRef: { current: createImeGate() },
    connection: CONN,
    testInfo: null,
    testing: false,
    activeRedisDb: 0,
    redisKeys: [
      { key: "k1", keyType: "string", ttlSecs: 60 },
      { key: "k2", keyType: "hash", ttlSecs: -1 },
    ],
    redisScanned: true,
    redisKeyspace: { 0: 2 },
    selectedRedisKey: null,
    redisCmdResult: null,
    handleScanRedisForConn: vi.fn(async () => []),
    handleSwitchRedisDb: vi.fn(async () => {}),
    openConnection: vi.fn(async () => {}),
    handleCopyText: vi.fn(async () => {}),
    handleRunRedisCmd: vi.fn(async () => {}),
    handleSelectRedisKey: vi.fn(async () => {}),
    handleDeleteRedisKey: vi.fn(async () => {}),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("P1-7 Redis 游标分页扫描", () => {
  it("点击扫描从游标 0 取首页，加载更多携带 nextCursor 并去重追加", async () => {
    vi.mocked(oxiBridge.redisScanKeysPage)
      .mockResolvedValueOnce({
        entries: [
          { key: "a", keyType: "string", ttlSecs: -1 },
          { key: "b", keyType: "string", ttlSecs: -1 },
        ],
        nextCursor: "42",
      })
      .mockResolvedValueOnce({
        entries: [
          { key: "b", keyType: "string", ttlSecs: -1 },
          { key: "c", keyType: "list", ttlSecs: 10 },
        ],
        nextCursor: "0",
      });
    render(<RedisPanel {...makeProps({ redisKeys: [], redisScanned: false })} />);
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    await waitFor(() => {
      expect(oxiBridge.redisScanKeysPage).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "redis-1", pattern: "*", db: 0, count: 200 }),
        "0",
      );
    });
    await waitFor(() => expect(screen.getByText(/共 2 个键/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => {
      expect(oxiBridge.redisScanKeysPage).toHaveBeenLastCalledWith(expect.anything(), "42");
    });
    await waitFor(() => expect(screen.getByText(/共 3 个键/)).toBeInTheDocument());
    expect(screen.getAllByTitle("b")).toHaveLength(1);
    expect(screen.getAllByTitle("c")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
  });

  it("切换 SCAN 模式后游标清零，再次扫描从新模式的 cursor 0 开始", async () => {
    vi.mocked(oxiBridge.redisScanKeysPage).mockResolvedValue({
      entries: [{ key: "a", keyType: "string", ttlSecs: -1 }],
      nextCursor: "7",
    });
    const props = makeProps({ redisKeys: [], redisScanned: false });
    const { rerender } = render(<RedisPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "加载更多" })).toBeInTheDocument());

    rerender(<RedisPanel {...props} redisPattern="user:*" redisKeys={[]} />);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
      expect(screen.getByText(/共 0 个键/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    await waitFor(() => {
      expect(oxiBridge.redisScanKeysPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ pattern: "user:*" }),
        "0",
      );
    });
  });
});

describe("P1-7 Redis 多选批量删键", () => {
  it("勾选多个键后走风控确认并调用批量删除接口，成功后提示并清空选择", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L1_CONFIRM);
    vi.mocked(oxiBridge.redisDeleteKeys).mockResolvedValue(2);
    vi.mocked(oxiBridge.redisScanKeysPage).mockResolvedValue({
      entries: [{ key: "k3", keyType: "string", ttlSecs: -1 }],
      nextCursor: "0",
    });
    render(<RedisPanel {...makeProps()} />);

    const deleteBtn = screen.getByRole("button", { name: "删除所选 (0)" });
    expect(deleteBtn).toBeDisabled();
    fireEvent.click(screen.getByLabelText("选择键 k1"));
    fireEvent.click(screen.getByLabelText("选择键 k2"));
    const enabledBtn = screen.getByRole("button", { name: "删除所选 (2)" });
    expect(enabledBtn).not.toBeDisabled();
    fireEvent.click(enabledBtn);

    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "redis",
        command: "DEL k1 k2",
        env: "dev",
        targetName: "测试 Redis",
      });
    });
    expect(oxiBridge.redisDeleteKeys).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() => {
      expect(oxiBridge.redisDeleteKeys).toHaveBeenCalledWith({
        connectionId: "redis-1",
        db: 0,
        keys: ["k1", "k2"],
        confirmed: true,
        confirmPhrase: null,
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已删除 2 个键");
    });
    expect(screen.getByRole("button", { name: "删除所选 (0)" })).toBeDisabled();
  });

  it("只读连接禁用批量删除按钮并附只读提示", () => {
    render(
      <RedisPanel
        {...makeProps({ connection: READ_ONLY_CONN, redisKeys: [{ key: "k1", keyType: "string", ttlSecs: -1 }] })}
      />,
    );
    const btn = screen.getByRole("button", { name: "删除所选 (0)" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("title", READ_ONLY_TOOLTIP);
    expect(screen.getByLabelText("选择键 k1")).not.toBeDisabled();
  });
});

describe("P1-7 Redis 直接修改 TTL", () => {
  const detail: RedisKeyDetail = { key: "user:1", keyType: "string", ttlSecs: 60, value: "alice" };

  it("修改为 120 秒：风控确认为 EXPIRE 并刷新键详情", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L1_CONFIRM);
    vi.mocked(oxiBridge.redisSetKeyTtl).mockResolvedValue(true);
    vi.mocked(oxiBridge.redisScanKeysPage).mockResolvedValue({ entries: [], nextCursor: "0" });
    const props = makeProps({ selectedRedisKey: detail });
    render(<RedisPanel {...props} />);

    fireEvent.click(screen.getByRole("button", { name: "改 TTL" }));
    const input = await screen.findByLabelText("TTL 秒数");
    expect(input).toHaveValue(60);
    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
        expect.objectContaining({ domain: "redis", command: "EXPIRE user:1 120" }),
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() => {
      expect(oxiBridge.redisSetKeyTtl).toHaveBeenCalledWith({
        connectionId: "redis-1",
        db: 0,
        key: "user:1",
        expireSecs: 120,
        confirmed: true,
        confirmPhrase: null,
      });
    });
    expect(props.handleSelectRedisKey).toHaveBeenCalledWith("user:1");
  });

  it("勾选永久：发送 PERSIST；非法秒数在前端拦截并展示可见错误", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L1_CONFIRM);
    vi.mocked(oxiBridge.redisSetKeyTtl).mockResolvedValue(true);
    vi.mocked(oxiBridge.redisScanKeysPage).mockResolvedValue({ entries: [], nextCursor: "0" });
    render(<RedisPanel {...makeProps({ selectedRedisKey: detail })} />);

    fireEvent.click(screen.getByRole("button", { name: "改 TTL" }));
    const input = await screen.findByLabelText("TTL 秒数");
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("TTL 必须为正整数秒");
    });
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("永久（不过期）"));
    expect(screen.getByLabelText("TTL 秒数")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
        expect.objectContaining({ command: "PERSIST user:1" }),
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() => {
      expect(oxiBridge.redisSetKeyTtl).toHaveBeenCalledWith(
        expect.objectContaining({ key: "user:1", expireSecs: null, confirmed: true }),
      );
    });
  });

  it("只读连接禁用改 TTL 按钮并附只读提示", () => {
    render(
      <RedisPanel
        {...makeProps({ connection: READ_ONLY_CONN, selectedRedisKey: detail })}
      />,
    );
    const btn = screen.getByRole("button", { name: "改 TTL" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("title", READ_ONLY_TOOLTIP);
  });
});

describe("P1-7 Redis 慢日志抽屉", () => {
  it("打开抽屉加载慢日志、切换条数、Esc 关闭；失败展示可见错误", async () => {
    vi.mocked(oxiBridge.redisSlowlog).mockResolvedValue([
      {
        id: 1,
        timestamp: 1700000000,
        durationMicros: 2500,
        command: ["GET", "bigkey"],
        clientAddr: "127.0.0.1:6379",
        clientName: "app",
      },
    ]);
    render(<RedisPanel {...makeProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "慢日志" }));
    await waitFor(() => expect(oxiBridge.redisSlowlog).toHaveBeenCalledWith("redis-1", 0, 20));
    expect(await screen.findByRole("dialog", { name: "Redis 慢日志" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("GET bigkey")).toBeInTheDocument());
    expect(screen.getByText("2.50 ms")).toBeInTheDocument();
    expect(screen.getByText("2023-11-14 22:13:20")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("慢日志条数"), { target: { value: "50" } });
    await waitFor(() => expect(oxiBridge.redisSlowlog).toHaveBeenLastCalledWith("redis-1", 0, 50));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Redis 慢日志" })).toBeNull();

    vi.mocked(oxiBridge.redisSlowlog).mockRejectedValueOnce(new Error("NOPERM slowlog"));
    fireEvent.click(screen.getByRole("button", { name: "慢日志" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("读取慢日志失败：NOPERM slowlog");
    });
  });
});

describe("P1-7 Redis stream / ReJSON 详情展示", () => {
  it("stream 键以条目表格展示 ID 与字段，ReJSON 键显示 JSON 徽标与格式化内容", () => {
    const streamDetail: RedisKeyDetail = {
      key: "events",
      keyType: "stream",
      ttlSecs: -1,
      value: [
        { id: "1-0", fields: { name: "alice", age: "30" } },
        { id: "2-0", fields: { name: "bob" } },
      ],
    };
    const { rerender } = render(
      <RedisPanel {...makeProps({ selectedRedisKey: streamDetail })} />,
    );
    expect(screen.getByText("Stream")).toBeInTheDocument();
    expect(screen.getByText("1-0")).toBeInTheDocument();
    expect(screen.getByText("2-0")).toBeInTheDocument();
    expect(screen.getByText(/alice/)).toBeInTheDocument();
    expect(screen.getByText("Entry ID")).toBeInTheDocument();

    const jsonDetail: RedisKeyDetail = {
      key: "doc:1",
      keyType: "ReJSON-RL",
      ttlSecs: -1,
      value: { a: 1, nested: { ok: true } },
      valueFormat: "json",
      decodedValue: { a: 1, nested: { ok: true } },
    };
    rerender(<RedisPanel {...makeProps({ selectedRedisKey: jsonDetail })} />);
    expect(screen.getByText("JSON")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "JSON 格式化" })).toBeInTheDocument();
    expect(screen.getByText(/"a": 1/)).toBeInTheDocument();
  });
});

describe("P1-7 Redis 游标分页边界（空页 + 非零游标 / 大游标字符串）", () => {
  it("首屏为空页但 nextCursor 非零时仍展示「加载更多」，点击后携游标继续扫描并展示第二批键", async () => {
    vi.mocked(oxiBridge.redisScanKeysPage)
      .mockResolvedValueOnce({ entries: [], nextCursor: "18446744073709551615" })
      .mockResolvedValueOnce({
        entries: [{ key: "late:found", keyType: "string", ttlSecs: -1 }],
        nextCursor: "0",
      });
    render(<RedisPanel {...makeProps({ redisKeys: [], redisScanned: false })} />);
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    const loadMore = await screen.findByRole("button", { name: "加载更多" });
    expect(screen.getByText(/仍可继续扫描下一页/)).toBeInTheDocument();
    fireEvent.click(loadMore);
    await waitFor(() => {
      // 超出 JS 安全整数范围的 u64 游标按字符串原样透传，不丢精度
      expect(oxiBridge.redisScanKeysPage).toHaveBeenLastCalledWith(
        expect.anything(),
        "18446744073709551615",
      );
    });
    await waitFor(() => expect(screen.getByTitle("late:found")).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull());
  });

  it("加载更多返回空页 + 非零游标时保留已收集键并继续推进游标", async () => {
    vi.mocked(oxiBridge.redisScanKeysPage)
      .mockResolvedValueOnce({
        entries: [{ key: "a", keyType: "string", ttlSecs: -1 }],
        nextCursor: "11",
      })
      .mockResolvedValueOnce({ entries: [], nextCursor: "22" })
      .mockResolvedValueOnce({
        entries: [{ key: "b", keyType: "hash", ttlSecs: -1 }],
        nextCursor: "0",
      });
    render(<RedisPanel {...makeProps({ redisKeys: [], redisScanned: false })} />);
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    await waitFor(() => expect(screen.getByTitle("a")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(oxiBridge.redisScanKeysPage).toHaveBeenLastCalledWith(expect.anything(), "11"));
    // 空页不重置已有列表，仍可继续加载
    expect(screen.getByTitle("a")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(oxiBridge.redisScanKeysPage).toHaveBeenLastCalledWith(expect.anything(), "22"));
    await waitFor(() => expect(screen.getByTitle("b")).toBeInTheDocument());
    expect(screen.getByTitle("a")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
  });
});

describe("P1-7 批量删除后键列表与选中详情同步清理", () => {
  it("删除当前选中键后立即从列表与详情面板移除，不残留过期详情", async () => {
    const detail: RedisKeyDetail = {
      key: "k1",
      keyType: "string",
      ttlSecs: 60,
      value: "stale-selected-value",
    };
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L1_CONFIRM);
    vi.mocked(oxiBridge.redisDeleteKeys).mockResolvedValue(1);
    vi.mocked(oxiBridge.redisScanKeysPage).mockResolvedValue({
      entries: [{ key: "k2", keyType: "hash", ttlSecs: -1 }],
      nextCursor: "0",
    });
    const props = makeProps({ selectedRedisKey: detail });
    render(<RedisPanel {...props} />);
    expect(screen.getByText("stale-selected-value")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("选择键 k1"));
    fireEvent.click(screen.getByRole("button", { name: "删除所选 (1)" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() => {
      expect(oxiBridge.redisDeleteKeys).toHaveBeenCalledWith(
        expect.objectContaining({ keys: ["k1"], confirmed: true }),
      );
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已删除 1 个键"));
    await waitFor(() => {
      expect(screen.queryByLabelText("选择键 k1")).toBeNull();
      expect(screen.queryByText("stale-selected-value")).toBeNull();
    });
    expect(screen.getByText(/在左侧选择一个键查看详情/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "改 TTL" })).toBeNull();
  });
});
