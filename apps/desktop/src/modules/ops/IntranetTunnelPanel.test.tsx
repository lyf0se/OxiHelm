import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntranetTunnelPanel } from "./IntranetTunnelPanel";
import type { IntranetTunnelOverview } from "../../types/oxihelm";

const bridgeMocks = vi.hoisted(() => ({
  opsTunnelOverview: vi.fn(),
  opsTunnelSave: vi.fn(),
  opsTunnelStart: vi.fn(),
  opsTunnelStop: vi.fn(),
  opsTunnelDelete: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    opsTunnelOverview: bridgeMocks.opsTunnelOverview,
    opsTunnelSave: bridgeMocks.opsTunnelSave,
    opsTunnelStart: bridgeMocks.opsTunnelStart,
    opsTunnelStop: bridgeMocks.opsTunnelStop,
    opsTunnelDelete: bridgeMocks.opsTunnelDelete,
  },
}));

const sampleOverview: IntranetTunnelOverview = {
  tools: { cloudflared: true, ssh: true, cpolar: true },
  tunnels: [
    {
      config: {
        id: "tun-ssh-1",
        name: "本地端口 :3000",
        provider: "ssh_reverse",
        localPort: 3000,
        subdomain: null,
        sshTarget: null,
        remotePort: 18080,
        cpolarRegion: null,
        cpolarToken: null,
        autoStart: false,
      },
      status: "stopped",
      pid: null,
      publicUrl: null,
      lastError: null,
      logsTail: [],
    },
  ],
};

describe("IntranetTunnelPanel 错误提示与表单校验", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeMocks.opsTunnelOverview.mockResolvedValue(sampleOverview);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("启动报错横幅支持手动关闭，且点击刷新会清除旧报错", async () => {
    bridgeMocks.opsTunnelStart.mockRejectedValue(
      new Error("参数无效: SSH 反向隧道请填写目标主机（如 root@1.2.3.4）"),
    );

    render(<IntranetTunnelPanel onNotify={vi.fn()} />);

    const startBtn = await screen.findByRole("button", { name: "启动" });
    fireEvent.click(startBtn);

    const errText = "参数无效: SSH 反向隧道请填写目标主机（如 root@1.2.3.4）";
    expect(await screen.findByText(errText)).toBeInTheDocument();

    // 手动点击关闭按钮可立即消除错误提示
    fireEvent.click(screen.getByRole("button", { name: "关闭错误提示" }));
    expect(screen.queryByText(errText)).not.toBeInTheDocument();

    // 再次触发报错后点击刷新也应清除旧错误
    fireEvent.click(startBtn);
    expect(await screen.findByText(errText)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(screen.queryByText(errText)).not.toBeInTheDocument();
    });
  });

  it("主页面报错横幅会在 6 秒后自动消失", async () => {
    vi.useFakeTimers();
    bridgeMocks.opsTunnelStart.mockRejectedValue(
      new Error("参数无效: SSH 反向隧道请填写目标主机（如 root@1.2.3.4）"),
    );

    render(<IntranetTunnelPanel onNotify={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: "启动" }));
    await act(async () => {
      await Promise.resolve();
    });

    const errText = "参数无效: SSH 反向隧道请填写目标主机（如 root@1.2.3.4）";
    expect(screen.getByText(errText)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.queryByText(errText)).not.toBeInTheDocument();
  });

  it("新建 SSH 反向隧道未填目标主机时在弹窗内提示，不污染主页面", async () => {
    render(<IntranetTunnelPanel onNotify={vi.fn()} />);
    await screen.findByText("本地端口 :3000");

    fireEvent.click(screen.getByRole("button", { name: "新建连接" }));
    fireEvent.change(screen.getByLabelText("穿透引擎"), { target: { value: "ssh_reverse" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));

    expect(
      await screen.findByText("SSH 反向隧道请填写目标主机（如 root@1.2.3.4）"),
    ).toBeInTheDocument();
    expect(bridgeMocks.opsTunnelSave).not.toHaveBeenCalled();

    // 关闭弹窗后错误不再滞留在主页面
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    expect(
      screen.queryByText("SSH 反向隧道请填写目标主机（如 root@1.2.3.4）"),
    ).not.toBeInTheDocument();
  });

  it("分配地址中状态会自动轮询更新为运行中并展示公网地址，无需手动刷新", async () => {
    vi.useFakeTimers();

    const startingOverview: IntranetTunnelOverview = {
      tools: { cloudflared: true, ssh: true, cpolar: true },
      tunnels: [
        {
          config: {
            id: "tun-cf-1",
            name: "本地端口 :3000",
            provider: "cloudflare",
            localPort: 3000,
            subdomain: null,
            sshTarget: null,
            remotePort: null,
            cpolarRegion: null,
            cpolarToken: null,
            autoStart: false,
          },
          status: "starting",
          pid: 33712,
          publicUrl: null,
          lastError: null,
          logsTail: [],
        },
      ],
    };

    const runningOverview: IntranetTunnelOverview = {
      tools: { cloudflared: true, ssh: true, cpolar: true },
      tunnels: [
        {
          ...startingOverview.tunnels[0],
          status: "running",
          publicUrl: "https://auto-polled.trycloudflare.com",
        },
      ],
    };

    bridgeMocks.opsTunnelOverview
      .mockResolvedValueOnce(startingOverview)
      .mockResolvedValueOnce(runningOverview);

    render(<IntranetTunnelPanel onNotify={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("分配地址中")).toBeInTheDocument();
    expect(screen.getByText("等待分配公网地址")).toBeInTheDocument();

    // 1.5 秒后自动轮询刷新，自动切换为运行中并显示公网地址
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("https://auto-polled.trycloudflare.com")).toBeInTheDocument();
  });

  it("支持选择国内 cpolar 引擎并保存启动（无需强制填写 Token）", async () => {
    bridgeMocks.opsTunnelSave.mockResolvedValue({
      tools: { cloudflared: true, ssh: true, cpolar: true },
      tunnels: [
        {
          config: {
            id: "tun-cpolar-1",
            name: "国内演示",
            provider: "cpolar",
            localPort: 8080,
            subdomain: null,
            sshTarget: null,
            remotePort: null,
            cpolarRegion: "cn_top",
            cpolarToken: null,
            autoStart: false,
          },
          status: "running",
          pid: 22334,
          publicUrl: "https://demo123.r3.cpolar.top",
          lastError: null,
          logsTail: [],
        },
      ],
    });

    render(<IntranetTunnelPanel onNotify={vi.fn()} />);
    await screen.findByText("cpolar: 已就绪");

    fireEvent.click(screen.getByRole("button", { name: "新建连接" }));
    fireEvent.change(screen.getByPlaceholderText("例如 本地网站"), {
      target: { value: "国内演示" },
    });
    fireEvent.change(screen.getByLabelText("穿透引擎"), { target: { value: "cpolar" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));

    await waitFor(() =>
      expect(bridgeMocks.opsTunnelSave).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "国内演示",
          provider: "cpolar",
          cpolarRegion: "cn_top",
          cpolarToken: null,
          startImmediately: true,
        }),
      ),
    );
    expect(await screen.findByText("https://demo123.r3.cpolar.top")).toBeInTheDocument();
  });
});
