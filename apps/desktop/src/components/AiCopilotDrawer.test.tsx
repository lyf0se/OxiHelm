import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiCopilotDrawer } from "./AiCopilotDrawer";
import type { ConnectionSummary } from "../types/oxihelm";

const bridgeMocks = vi.hoisted(() => ({
  aiGetConfig: vi.fn(),
  dbSchemaTree: vi.fn(),
}));

vi.mock("../lib/bridge", () => ({
  oxiBridge: {
    aiGetConfig: bridgeMocks.aiGetConfig,
    dbSchemaTree: bridgeMocks.dbSchemaTree,
  },
}));

const sampleConnections: ConnectionSummary[] = [
  {
    id: "conn-mysql",
    name: "订单业务库",
    kind: "mysql",
    env: "prod",
    host: "10.0.0.12",
    port: 3306,
    username: "root",
    database: "orders",
    color: null,
    notes: null,
    hasSecret: true,
    createdAt: "2026-12-30T00:00:00Z",
    updatedAt: "2026-12-30T00:00:00Z",
  },
  {
    id: "conn-ssh",
    name: "华东生产网关",
    kind: "ssh",
    env: "staging",
    host: "10.0.0.25",
    port: 22,
    username: "ubuntu",
    database: null,
    color: null,
    notes: null,
    hasSecret: true,
    createdAt: "2026-12-30T00:00:00Z",
    updatedAt: "2026-12-30T00:00:00Z",
  },
];

describe("AiCopilotDrawer 数据源直接选择", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeMocks.aiGetConfig.mockResolvedValue({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-flash",
      hasApiKey: true,
      timeoutSecs: 60,
      temperature: 0.2,
    });
  });

  it("支持在底部胶囊直接打开数据源列表、选择连接及取消选择", async () => {
    const onSelectConnection = vi.fn();
    const { rerender } = render(
      <AiCopilotDrawer
        variant="drawer"
        connections={sampleConnections}
        activeConnection={null}
        onSelectConnection={onSelectConnection}
        onOpenSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const pickerBtn = await screen.findByRole("button", { name: "选择数据源" });
    expect(pickerBtn).toHaveTextContent("未选连接");

    // 打开下拉列表并选中目标数据库
    fireEvent.click(pickerBtn);
    expect(screen.getByRole("listbox", { name: "数据源列表" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /订单业务库/ }));

    expect(onSelectConnection).toHaveBeenCalledWith("conn-mysql");
    expect(screen.queryByRole("listbox", { name: "数据源列表" })).not.toBeInTheDocument();

    // 父组件更新选中连接后，支持直接点「取消选择」解绑
    rerender(
      <AiCopilotDrawer
        variant="drawer"
        connections={sampleConnections}
        activeConnection={sampleConnections[0]}
        onSelectConnection={onSelectConnection}
        onOpenSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "选择数据源" })).toHaveTextContent("订单业务库");
    fireEvent.click(screen.getByRole("button", { name: "选择数据源" }));
    fireEvent.click(screen.getByRole("button", { name: "取消选择" }));
    expect(onSelectConnection).toHaveBeenCalledWith(null);
  });

  it("空连接池时展示新建连接入口", async () => {
    const onOpenNewConnection = vi.fn();
    render(
      <AiCopilotDrawer
        variant="drawer"
        connections={[]}
        activeConnection={null}
        onSelectConnection={vi.fn()}
        onOpenNewConnection={onOpenNewConnection}
        onOpenSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "选择数据源" }));
    expect(screen.getByText("暂无已保存的数据源连接")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新建连接" }));
    expect(onOpenNewConnection).toHaveBeenCalledTimes(1);
  });
});
