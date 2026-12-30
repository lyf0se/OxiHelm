import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import type {
  ConnectionSummary,
} from "../types/oxihelm";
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

  it("11. 本地软件服务管理：39 款目录筛选、安装目录、版本安装、配置编辑、一键建连与托管进程闭环", async () => {
    const mockSvc = {
      config: {
        id: "svc-1",
        name: "本地演示服务",
        category: "Web 服务器",
        command: "python",
        args: ["-m", "http.server", "8000"],
        workingDir: null,
        port: 8000,
        envVars: [],
        notes: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      running: false,
      pid: null,
      portOpen: false,
      startedAt: null,
      lastExitCode: null,
      logLinesCount: 1,
    };
    mocks.runtimeListServices.mockResolvedValue([mockSvc]);
    mocks.runtimeServiceAction.mockResolvedValue("服务 `本地演示服务` 已启动（PID 4321）");
    mocks.runtimeDeleteService.mockResolvedValue("已删除托管服务 `本地演示服务`");
    mocks.runtimeServiceLogs.mockResolvedValue({
      serviceId: "svc-1",
      lines: ["[13:40:00][OUT] Serving HTTP on 127.0.0.1 port 8000"],
      truncated: false,
    });
    mocks.runtimeSoftwareCatalog.mockResolvedValue([
      {
        id: "nginx",
        name: "Nginx",
        category: "Web 服务器",
        description: "高性能 HTTP 与反向代理服务器",
        homepage: "https://nginx.org/",
        kind: "server",
        latestVersion: "v1.31.10",
        installed: false,
        installedVersion: null,
        executablePath: null,
        running: false,
        managedServiceId: null,
        defaultPort: 8080,
        connectKind: null,
        hasConfig: true,
        configPathHint: "C:\\apps\\nginx\\conf\\nginx.conf",
        installCommandPreview: "winget install --id nginxinc.nginx -e",
        dockerCommand: "docker run -d --name oxi-nginx -p 8080:80 nginx:alpine",
        availableVersions: [
          { version: "v1.31.10", label: "1.31.10（主线）", packageVersion: null },
          { version: "v1.26.3", label: "1.26.3（稳定）", packageVersion: "1.26.3" },
        ],
      },
      {
        id: "postgresql",
        name: "PostgreSQL",
        category: "数据库服务器",
        description: "功能强大的开源对象关系型数据库",
        homepage: "https://www.postgresql.org/",
        kind: "server",
        latestVersion: "v19.0",
        installed: true,
        installedVersion: "v17.4",
        executablePath: "C:\\Program Files\\PostgreSQL\\17\\bin\\postgres.exe",
        running: false,
        managedServiceId: null,
        defaultPort: 5432,
        connectKind: "postgres",
        hasConfig: true,
        configPathHint: "C:\\apps\\postgresql\\postgresql.conf",
        installCommandPreview: "winget install --id PostgreSQL.PostgreSQL.17 -e",
        dockerCommand: "docker run -d --name oxi-postgres -p 5432:5432 postgres:18",
        availableVersions: [{ version: "v19.0", label: "19.0（最新）", packageVersion: null }],
      },
      {
        id: "git",
        name: "Git",
        category: "语言 & 运行时",
        description: "分布式版本控制系统（支持在线编辑全局 .gitconfig）",
        homepage: "https://git-scm.com/",
        kind: "runtime",
        latestVersion: "v2.56.0",
        installed: true,
        installedVersion: "v2.56.0.windows.2",
        executablePath: "C:\\Program Files\\Git\\cmd\\git.exe",
        running: false,
        managedServiceId: null,
        defaultPort: null,
        connectKind: null,
        hasConfig: true,
        configPathHint: "C:\\Users\\demo\\.gitconfig",
        installCommandPreview: "winget install --id Git.Git -e",
        dockerCommand: null,
        availableVersions: [{ version: "v2.56.0", label: "2.56.0（推荐）", packageVersion: null }],
      },
    ]);
    mocks.runtimeRegisterConnection.mockImplementation(async (input) => {
      const created: ConnectionSummary = {
        id: "conn-pg-tpl",
        name: input.name,
        kind: input.kind,
        env: "dev",
        host: input.host,
        port: input.port,
        username: input.username,
        database: input.database,
        color: "#E06C3A",
        notes: "由本地软件服务管理中心一键注册",
        hasSecret: Boolean(input.password),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.connections = [created];
      return created;
    });

    const progressListeners = new Set<(task: Record<string, unknown>) => void>();
    mocks.subscribeSoftwareInstallProgress.mockImplementation(
      async (cb: (task: Record<string, unknown>) => void) => {
        progressListeners.add(cb);
        return () => {
          progressListeners.delete(cb);
        };
      },
    );

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 进入软件服务：校验状态胶囊与 7 大分类标签
    await clickTopNav(user, "软件服务");
    expect(await screen.findByText("Nginx")).toBeInTheDocument();
    expect(screen.getByText("PostgreSQL")).toBeInTheDocument();
    expect(screen.getAllByText("Git").length).toBeGreaterThanOrEqual(1);
    for (const cat of [
      "全部分类",
      "Web 服务器",
      "数据库服务器",
      "缓存 & 消息队列",
      "语言 & 运行时",
      "AI 编码",
      "对象存储",
    ]) {
      expect(screen.getByRole("button", { name: cat })).toBeInTheDocument();
    }

    // 2. 安装目录设置弹窗：修改并保存自定义目录
    await user.click(screen.getByRole("button", { name: "安装目录" }));
    const dirDialog = await screen.findByRole("dialog", { name: "安装目录设置" });
    const dirInput = within(dirDialog).getByPlaceholderText(/C:\\OxiHelm\\apps/);
    await user.clear(dirInput);
    await user.type(dirInput, "D:\\DevApps");
    await user.click(within(dirDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mocks.runtimeSetInstallDir).toHaveBeenCalledWith("D:\\DevApps"));

    // 3. 未安装软件 Nginx：选择版本 -> 统一 4 Tab 管理弹窗 -> 非阻塞后台安装 + 实时进度/取消 + 完成后自动刷新
    await user.click(screen.getByRole("button", { name: "Web 服务器" }));
    await user.click(await screen.findByRole("button", { name: "选择版本" }));
    const nginxDrawer = await screen.findByRole("dialog", { name: "Nginx 管理抽屉" });
    for (const tabName of ["服务", "版本管理", "配置文件", "日志"]) {
      expect(within(nginxDrawer).getByRole("button", { name: tabName })).toBeInTheDocument();
    }
    await user.click(within(nginxDrawer).getByRole("button", { name: "服务" }));
    expect(within(nginxDrawer).getByText("尚未安装任何 Nginx 版本")).toBeInTheDocument();
    await user.click(within(nginxDrawer).getByRole("button", { name: "前往版本管理安装" }));
    const verRow = within(nginxDrawer).getByText("Nginx-1.26.3").closest("tr");
    expect(verRow).not.toBeNull();
    await user.click(within(verRow!).getByRole("button", { name: "安装" }));
    const installDialog = await screen.findByRole("dialog", { name: "安装 Nginx 1.26.3" });
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await user.click(
      within(installDialog).getByLabelText("同时将该目录的上级目录设为所有软件的默认安装根目录"),
    );
    const catalogCallsBefore = mocks.runtimeSoftwareCatalog.mock.calls.length;
    await user.click(within(installDialog).getByRole("button", { name: "开始安装" }));
    await waitFor(() =>
      expect(mocks.runtimeStartSoftwareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          softwareId: "nginx",
          version: "v1.26.3",
          installPath: expect.stringContaining("1.26.3"),
          setParentAsDefault: true,
          confirmed: true,
        }),
      ),
    );
    // 非阻塞：提交后安装路径确认弹窗应立即关闭
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "安装 Nginx 1.26.3" })).not.toBeInTheDocument(),
    );
    await user.click(within(nginxDrawer).getByRole("button", { name: "关闭管理抽屉" }));

    // 推送流式下载进度，验证卡片实时展示下载速度与红色「取消」按钮
    await act(async () => {
      for (const cb of progressListeners) {
        cb({
          softwareId: "nginx",
          softwareName: "Nginx",
          version: "v1.26.3",
          phase: "downloading",
          downloadedBytes: 50.4 * 1024 * 1024,
          totalBytes: 116.0 * 1024 * 1024,
          speedBps: 16.8 * 1024 * 1024,
          message: "正在下载 50.4 / 116.0 MB",
          installPath: "D:\\DevApps\\nginx\\1.26.3",
          command: "https://nginx.org/download/nginx-1.26.3.zip",
          output: "",
          updatedAtMs: Date.now(),
        });
      }
    });
    expect(await screen.findByText("正在下载 50.4 / 116.0 MB · 16.8 MB/s")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(mocks.runtimeCancelSoftwareInstall).toHaveBeenCalledWith("nginx"),
    );

    // 推送完成事件，验证自动刷新软件目录
    await act(async () => {
      for (const cb of progressListeners) {
        cb({
          softwareId: "nginx",
          softwareName: "Nginx",
          version: "v1.26.3",
          phase: "completed",
          downloadedBytes: 116.0 * 1024 * 1024,
          totalBytes: 116.0 * 1024 * 1024,
          speedBps: 0,
          message: "Nginx v1.26.3 安装完成",
          installPath: "D:\\DevApps\\nginx\\1.26.3",
          command: "https://nginx.org/download/nginx-1.26.3.zip",
          output: "",
          updatedAtMs: Date.now(),
        });
      }
    });
    await waitFor(() =>
      expect(mocks.runtimeSoftwareCatalog.mock.calls.length).toBeGreaterThan(catalogCallsBefore),
    );

    // 4. 已安装工具 Git：点击「配置」在线编辑并保存 .gitconfig
    await user.click(screen.getByRole("button", { name: "语言 & 运行时" }));
    await user.click(await screen.findByRole("button", { name: "配置" }));
    const gitDrawer = await screen.findByRole("dialog", { name: "Git 管理抽屉" });
    const cfgEditor = await within(gitDrawer).findByDisplayValue(/name = demo/);
    await user.clear(cfgEditor);
    await user.type(cfgEditor, "[[user]\n\tname = oxihelm\n");
    await user.click(within(gitDrawer).getByRole("button", { name: "保存配置" }));
    await waitFor(() =>
      expect(mocks.runtimeWriteSoftwareConfig).toHaveBeenCalledWith(
        "git",
        "[user]\n\tname = oxihelm\n",
      ),
    );
    await user.click(within(gitDrawer).getByRole("button", { name: "关闭管理抽屉" }));

    // 5. 托管进程抽屉：保留自定义服务 L1 启动、查看日志与 L2 口令删除闭环
    await user.click(screen.getByRole("button", { name: /托管进程/ }));
    const svcDrawer = await screen.findByRole("dialog", { name: "托管本地进程管理" });
    expect(within(svcDrawer).getByText("本地演示服务")).toBeInTheDocument();
    await user.click(within(svcDrawer).getByRole("button", { name: "启动" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.runtimeServiceAction).toHaveBeenCalledWith(
        expect.objectContaining({ serviceId: "svc-1", action: "start", confirmed: true }),
      ),
    );
    await user.click(within(svcDrawer).getByRole("button", { name: /日志 \(1\)/ }));
    expect(
      await within(svcDrawer).findByText(/Serving HTTP on 127\.0\.0\.1 port 8000/),
    ).toBeInTheDocument();
    await user.click(within(svcDrawer).getByRole("button", { name: "删除" }));
    const confirmDel = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmDel).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 本地演示服务"), "本地演示服务");
    await user.click(confirmDel);
    await waitFor(() =>
      expect(mocks.runtimeDeleteService).toHaveBeenCalledWith(
        expect.objectContaining({
          serviceId: "svc-1",
          confirmed: true,
          confirmPhrase: "本地演示服务",
        }),
      ),
    );
    await user.click(within(svcDrawer).getByRole("button", { name: "关闭托管进程抽屉" }));

    // 6. 数据库软件 PostgreSQL：管理 -> 一键注册到开发工作台
    await user.click(screen.getByRole("button", { name: "数据库服务器" }));
    await user.click(await screen.findByRole("button", { name: "管理" }));
    const pgDrawer = await screen.findByRole("dialog", { name: "PostgreSQL 管理抽屉" });
    await user.click(within(pgDrawer).getByRole("button", { name: "一键注册到开发工作台" }));
    await user.click(await screen.findByRole("button", { name: "加密注册并进入" }));
    await waitFor(() =>
      expect(mocks.runtimeRegisterConnection).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "postgres", port: 5432 }),
      ),
    );
    expect(await screen.findByText("执行 SQL")).toBeInTheDocument();
  });
});
