import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import {
  clickTopNav,
  mocks,
  resetE2EState,
  state,
  unlockFreshApp as unlockAppWithApp,
} from "./e2eHarness";

vi.mock("../lib/bridge", async () => (await import("./e2eHarness")).bridgeMock);

/** 复用共享 harness 的解锁流程，注入本文件导入的 App 组件。 */
const unlockFreshApp = (user: ReturnType<typeof userEvent.setup>) => unlockAppWithApp(App, user);

describe("OxiHelm 全功能 UI 端到端交互测试", () => {
  beforeEach(() => {
    resetE2EState();
  });

  it("用例5：OpsWorkbench 指标/SFTP 删除风控、SettingsWorkbench BYOK 与 AI 抽屉联动", async () => {
    const user = userEvent.setup();
    state.connections = [
      {
        id: "ssh-1",
        name: "线上主机",
        kind: "ssh",
        env: "dev",
        host: "10.0.0.8",
        port: 22,
        username: "root",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    // 运维页：自动采集指标（每 5s 刷新）-> 新建终端移至标签栏旁 -> 右键菜单快捷键 -> 跨页 Keep-Alive
    mocks.sshHostMetrics.mockClear();
    mocks.sshWriteTerminal.mockClear();
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
        readText: vi.fn().mockResolvedValue("ls -la\n"),
      },
      configurable: true,
    });

    await clickTopNav(user, "运维");
    const opsPanel = document.querySelector('[data-nav-panel="ops"]') as HTMLElement;
    await user.click(await within(opsPanel).findByText("线上主机"));
    // 无需手动点击「采集指标」，自动采集主机指标并展示中文运行时间与自动刷新开关
    expect(await screen.findByText(/prod-node-1/)).toBeInTheDocument();
    expect(screen.getByText("已运行 5天")).toBeInTheDocument();
    expect(mocks.sshHostMetrics).toHaveBeenCalledWith("ssh-1");
    expect(screen.getByText("每 5s 自动刷新")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "切换自动刷新指标" }));
    expect(screen.getByText("已暂停自动刷新")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "切换自动刷新指标" }));
    expect(screen.getByText("每 5s 自动刷新")).toBeInTheDocument();

    // 测试连接加载 SFTP 文件，并确认不展示 SHA256 主机指纹
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("nginx.conf")).toBeInTheDocument();
    expect(screen.queryByText(/SHA256:abc123def456/)).not.toBeInTheDocument();

    // 初始未打开终端时不展示终端标签栏；双击主机自动打开 #1 终端并出现精简「+」图标按钮
    expect(screen.queryByRole("region", { name: "终端标签栏" })).not.toBeInTheDocument();
    mocks.subscribeSshOutput.mockClear();
    mocks.sshResizeTerminal.mockClear();
    await user.dblClick(within(opsPanel.querySelector("aside") as HTMLElement).getByText("线上主机"));
    await waitFor(() => expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(1));
    const tabBar = await screen.findByRole("region", { name: "终端标签栏" });
    const tab1 = within(tabBar).getByText("线上主机 #1");
    expect(tab1).toBeInTheDocument();
    const plusTabBtn = within(tabBar).getByRole("button", { name: "新建终端" });
    expect(plusTabBtn.textContent).toBe("");
    expect(screen.getByText(/Ctrl\+Shift\+C.*Ctrl\+Shift\+V.*右键菜单/)).toBeInTheDocument();

    // 右键打开终端自定义菜单：检查快捷键提示并触发粘贴（验证发送至 sess-1）
    fireEvent.contextMenu(screen.getByTestId("ssh-terminal-pane"));
    const ctxMenu = await screen.findByRole("menu", { name: "终端右键菜单" });
    expect(within(ctxMenu).getByText("Ctrl+Shift+C")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+V")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+A")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+L")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+T")).toBeInTheDocument();
    await user.click(within(ctxMenu).getByRole("menuitem", { name: /粘贴/ }));
    await waitFor(() => expect(mocks.sshWriteTerminal).toHaveBeenCalledWith("sess-1", "ls -la\n"));

    // 点击标签栏旁精简「+」按钮新建第二个终端标签，并在 #1 与 #2 间来回切换验证不误发 resize
    await user.click(plusTabBtn);
    await waitFor(() => expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2));
    expect(within(tabBar).getByText("线上主机 #2")).toBeInTheDocument();
    await user.click(within(tabBar).getByText("线上主机 #1"));
    await user.click(within(tabBar).getByText("线上主机 #2"));
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    await user.click(screen.getByRole("button", { name: "终端" }));
    await user.click(screen.getByRole("button", { name: "并排分屏" }));
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    // 删除 SFTP 文件触发 L2 风控确认
    await user.click(screen.getByTitle("删除（触发风控确认）"));
    const delBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    await user.type(screen.getByPlaceholderText("请输入 线上主机"), "线上主机");
    await user.click(delBtn);
    await waitFor(() => expect(mocks.sftpDelete).toHaveBeenCalledTimes(1));

    // 设置页：点击左侧「AI 助手」 -> 验证已移除「温度」 -> 切到 Ollama 本地离线 -> 保存 -> 测试连接
    await clickTopNav(user, "设置");
    await user.click(await within(screen.getByRole("main")).findByRole("button", { name: "AI 助手" }));
    expect(screen.queryByText(/温度/)).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Ollama（本地离线）" }));
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByText("配置已加密保存至本地零知识保险库")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "测试已保存配置" }));
    expect((await screen.findAllByText(/模型 qwen2\.5:7b 可用/)).length).toBeGreaterThanOrEqual(1);

    // 切到工具箱输入临时 2FA 密钥，再切回运维验证终端与工具箱输入均 Keep-Alive 未丢失
    await clickTopNav(user, "工具箱");
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    const totpInput = await screen.findByPlaceholderText("BK5V TVQ7 D2RB...");
    await user.type(totpInput, "KEEPALIVEKEY");

    await clickTopNav(user, "运维");
    expect(within(screen.getByRole("region", { name: "终端标签栏" })).getByText("线上主机 #1")).toBeInTheDocument();
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    await clickTopNav(user, "工具箱");
    expect(screen.getByPlaceholderText("BK5V TVQ7 D2RB...")).toHaveValue("KEEPALIVEKEY");

    // 切到开发页选中 SQLite，再切回运维确认仍保留「线上主机」终端标签
    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("本地SQLite"))[0]);
    await clickTopNav(user, "运维");
    expect(within(screen.getByRole("region", { name: "终端标签栏" })).getByText("线上主机 #1")).toBeInTheDocument();
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    // 返回开发页展开右侧 AI 助手抽屉 -> 一键执行建议 SQL -> 出现「发给 AI 分析」
    await clickTopNav(user, "开发");
    await clickTopNav(user, "AI 助手");
    const aiPanel = await screen.findByRole("complementary", { name: "AI 安全助手抽屉" });
    const chatBox = within(aiPanel).getByPlaceholderText(/描述你的需求/);
    await user.type(chatBox, "帮我查用户表");
    await user.click(within(aiPanel).getByRole("button", { name: "发送" }));

    const runActionBtn = await within(aiPanel).findByRole("button", { name: "执行" });
    await user.click(runActionBtn);
    // 默认「查询前确认」为关闭，L0 只读 SELECT 免弹窗直接执行
    expect(await within(aiPanel).findByRole("button", { name: "发给 AI 分析" })).toBeInTheDocument();
  });

  it("7. 运维 Docker 本地引擎：容器列表、日志查看、L1 停止确认与 L2 镜像删除口令解锁", async () => {
    mocks.dockerContainerAction.mockResolvedValue("容器 31e448029d05 已停止");
    mocks.dockerRemoveImage.mockResolvedValue("镜像 1234567890ab 已删除");

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "运维");
    await user.click(await screen.findByRole("button", { name: "Docker" }));

    expect(await screen.findByText("Docker 28.0.0")).toBeInTheDocument();
    expect(await screen.findByText("mysql")).toBeInTheDocument();

    // 查看容器日志
    await user.click(screen.getByRole("button", { name: "日志" }));
    expect(await screen.findByText(/ready for connections/)).toBeInTheDocument();

    // 触发 L1 停止确认
    await user.click(screen.getByRole("button", { name: "停止" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.dockerContainerAction).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: "mysql", action: "stop", confirmed: true }),
      ),
    );

    // 切换到本地镜像 -> L2 删除镜像口令解锁
    await user.click(screen.getByRole("button", { name: "本地镜像" }));
    expect(await screen.findByText("mysql:8.4")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除镜像" }));
    const confirmRmiBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmRmiBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 mysql:8.4"), "mysql:8.4");
    await user.click(confirmRmiBtn);
    await waitFor(() =>
      expect(mocks.dockerRemoveImage).toHaveBeenCalledWith(
        expect.objectContaining({ imageTag: "mysql:8.4", confirmed: true, confirmPhrase: "mysql:8.4" }),
      ),
    );
  });

  it("19. 运维六标签页：网站部署、SSL 证书、网页监控与内网穿透闭环", async () => {
    state.connections = [
      {
        id: "ssh-1",
        name: "线上主机",
        kind: "ssh",
        env: "dev",
        host: "10.0.0.8",
        port: 22,
        username: "root",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    let monChannels: {
      id: string;
      name: string;
      kind: "feishu" | "webhook";
      webhookUrl: string;
      enabled: boolean;
    }[] = [];
    let monTasks: {
      id: string;
      name: string;
      url: string;
      intervalSecs: number;
      timeoutSecs: number;
      failThreshold: number;
      keyword: string | null;
      channelIds: string[];
      enabled: boolean;
      status: "unknown" | "up" | "down";
      lastStatusCode: number | null;
      lastLatencyMs: number | null;
      lastMessage: string;
      lastCheckedAt: string | null;
      consecutiveFailures: number;
      uptimePercent: number;
      history: { checkedAt: string; ok: boolean; statusCode: number | null; latencyMs: number; message: string }[];
    }[] = [];
    const monSnap = () => ({
      upCount: monTasks.filter((t) => t.status === "up").length,
      downCount: monTasks.filter((t) => t.status === "down").length,
      totalCount: monTasks.length,
      tasks: [...monTasks],
      channels: [...monChannels],
    });
    mocks.opsMonitorSnapshot.mockImplementation(async () => monSnap());
    mocks.opsMonitorSaveChannel.mockImplementation(async (input) => {
      monChannels = [{ id: "ch-1", name: input.name, kind: input.kind, webhookUrl: input.webhookUrl, enabled: true }];
      return monSnap();
    });
    mocks.opsMonitorSaveTask.mockImplementation(async (input) => {
      monTasks = [
        {
          id: "mon-1",
          name: input.name,
          url: input.url,
          intervalSecs: input.intervalSecs,
          timeoutSecs: input.timeoutSecs,
          failThreshold: input.failThreshold,
          keyword: input.keyword,
          channelIds: input.channelIds,
          enabled: input.enabled,
          status: "unknown",
          lastStatusCode: null,
          lastLatencyMs: null,
          lastMessage: "尚未检测",
          lastCheckedAt: null,
          consecutiveFailures: 0,
          uptimePercent: 100,
          history: [],
        },
      ];
      return monSnap();
    });
    mocks.opsMonitorCheckNow.mockImplementation(async () => {
      monTasks = monTasks.map((t) => ({
        ...t,
        status: "up",
        lastStatusCode: 200,
        lastLatencyMs: 42,
        lastMessage: "HTTP 200 正常",
        lastCheckedAt: "2026-12-21T23:20:00Z",
        history: [{ checkedAt: "2026-12-21T23:20:00Z", ok: true, statusCode: 200, latencyMs: 42, message: "HTTP 200" }],
      }));
      return monSnap();
    });

    let tunnels: {
      config: {
        id: string;
        name: string;
        provider: "cloudflare" | "ssh_reverse" | "cpolar";
        localPort: number;
        subdomain: string | null;
        sshTarget: string | null;
        remotePort: number | null;
        cpolarRegion: string | null;
        cpolarToken: string | null;
      };
      status: "stopped" | "starting" | "running" | "error";
      publicUrl: string | null;
      pid: number | null;
      lastError: string | null;
      logsTail: string[];
    }[] = [];
    const tunOverview = () => ({
      tunnels: [...tunnels],
      tools: { cloudflared: true, ssh: true, cpolar: false },
    });
    mocks.opsTunnelOverview.mockImplementation(async () => tunOverview());
    mocks.opsTunnelSave.mockImplementation(async (input) => {
      tunnels = [
        {
          config: {
            id: "tun-1",
            name: input.name,
            provider: input.provider,
            localPort: input.localPort,
            subdomain: input.subdomain,
            sshTarget: input.sshTarget,
            remotePort: input.remotePort,
            cpolarRegion: input.cpolarRegion,
            cpolarToken: input.cpolarToken,
          },
          status: "running",
          publicUrl: "https://demo.trycloudflare.com",
          pid: 12345,
          lastError: null,
          logsTail: ["Registered tunnel connection"],
        },
      ];
      return tunOverview();
    });
    mocks.opsTunnelStop.mockImplementation(async () => {
      tunnels = tunnels.map((t) => ({ ...t, status: "stopped", pid: null }));
      return tunOverview();
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "运维");

    // 1) 网站部署：切到非「服务器」子页时不展示左侧连接列表 -> 点击空态服务器按钮激活 -> 新建部署触发 L1 风控确认
    await user.click(await screen.findByRole("button", { name: "网站部署" }));
    expect(screen.getByText(/连接列表 ·/).closest(".hidden")).not.toBeNull();
    expect(
      await screen.findByText("选择下方或右上角 SSH 服务器，管理站点配置和项目发布"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /线上主机\s*10\.0\.0\.8/ }));
    expect(await screen.findByText("demo.example.com")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "新建部署" }));
    await user.click(await screen.findByRole("button", { name: "发布站点" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.opsDeploySite).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "ssh-1", siteName: "demo-site", confirmed: true }),
      ),
    );
    expect(
      await within(screen.getByRole("main")).findByText("站点 demo-site 发布完成"),
    ).toBeInTheDocument();

    // 2) SSL 证书：不展示左侧连接列表 + 公网域名实时检测 + 远端证书一键续期触发 L1 风控确认
    await user.click(screen.getByRole("button", { name: "SSL 证书" }));
    expect(screen.getByText(/连接列表 ·/).closest(".hidden")).not.toBeNull();
    await user.click(await screen.findByRole("button", { name: "检测证书" }));
    await waitFor(() => expect(mocks.opsInspectDomainSsl).toHaveBeenCalledWith("github.com", 443));
    expect(await screen.findByText(/Sectigo ECC/)).toBeInTheDocument();
    expect(await screen.findByText("25 天")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "一键续期" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.opsIssueOrRenewCert).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "ssh-1", renewOnly: true, confirmed: true }),
      ),
    );

    // 3) 网页监控：添加飞书通知通道 -> 添加监控任务 -> 刷新探测并校验状态与耗时
    await user.click(screen.getByRole("button", { name: "网页监控" }));
    await user.click(await screen.findByRole("button", { name: "通知设置" }));
    await user.click(await screen.findByRole("button", { name: "添加通知" }));
    await user.type(screen.getByPlaceholderText("通道名称（如 飞书运维群）"), "飞书运维群");
    await user.type(
      screen.getByPlaceholderText("https://open.feishu.cn/open-apis/bot/v2/hook/..."),
      "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
    );
    await user.click(screen.getByRole("button", { name: "保存通道" }));
    expect(await screen.findByText("飞书运维群")).toBeInTheDocument();
    await user.click(screen.getByLabelText("关闭通知弹窗"));

    await user.click(screen.getByRole("button", { name: "添加监控" }));
    await user.type(screen.getByPlaceholderText("官网"), "公司官网");
    const urlInput = screen.getByPlaceholderText("https://example.com");
    await user.clear(urlInput);
    await user.type(urlInput, "https://example.com");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("公司官网")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(mocks.opsMonitorCheckNow).toHaveBeenCalledWith(null));
    expect(await screen.findByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("正常 1")).toBeInTheDocument();

    // 4) 内网穿透：创建并启动 -> 显示公网 HTTPS 地址 -> 停止
    await user.click(screen.getByRole("button", { name: "内网穿透" }));
    await user.click(await screen.findByRole("button", { name: "新建连接" }));
    await user.type(screen.getByPlaceholderText("例如 本地网站"), "本地演示");
    await user.click(screen.getByRole("button", { name: "创建并启动" }));
    await waitFor(() =>
      expect(mocks.opsTunnelSave).toHaveBeenCalledWith(
        expect.objectContaining({ name: "本地演示", provider: "cloudflare", startImmediately: true }),
      ),
    );
    expect(await screen.findByText("https://demo.trycloudflare.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(mocks.opsTunnelStop).toHaveBeenCalledWith("tun-1"));
    expect(await screen.findByText("已停止")).toBeInTheDocument();
  }, 15000);
});
