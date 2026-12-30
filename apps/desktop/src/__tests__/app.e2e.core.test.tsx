import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import {
  clickTopNav,
  mocks,
  resetE2EState,
  unlockFreshApp as unlockAppWithApp,
} from "./e2eHarness";

vi.mock("../lib/bridge", async () => (await import("./e2eHarness")).bridgeMock);

/** 复用共享 harness 的解锁流程，注入本文件导入的 App 组件。 */
const unlockFreshApp = (user: ReturnType<typeof userEvent.setup>) => unlockAppWithApp(App, user);

describe("OxiHelm 全功能 UI 端到端交互测试", () => {
  beforeEach(() => {
    resetE2EState();
  });

  it("用例1：VaultGate 主密码校验、初始化、锁定与重新解锁全流程", async () => {
    const user = userEvent.setup();
    render(<App />);

    const pwdInput = await screen.findByPlaceholderText("请设置一个高强度主密码");
    const confirmInput = screen.getByPlaceholderText("再次输入主密码");
    const submitBtn = screen.getByRole("button", { name: "创建并解锁保险库" });

    // 短密码被拦截
    await user.type(pwdInput, "123");
    await user.type(confirmInput, "123");
    await user.click(submitBtn);
    expect(await screen.findByText("主密码长度不能少于 6 位")).toBeInTheDocument();

    // 两次密码不一致被拦截
    await user.clear(pwdInput);
    await user.clear(confirmInput);
    await user.type(pwdInput, "Strong#111");
    await user.type(confirmInput, "Strong#222");
    await user.click(submitBtn);
    expect(await screen.findByText("两次输入的主密码不一致")).toBeInTheDocument();

    // 正确初始化进入主工作台
    await user.clear(confirmInput);
    await user.type(confirmInput, "Strong#111");
    await user.click(submitBtn);
    expect(await screen.findByText("OxiHelm 智能助手")).toBeInTheDocument();

    // 锁定后退回解锁门禁
    await user.click(screen.getByRole("button", { name: /已解锁 · 锁定/ }));
    const unlockInput = await screen.findByPlaceholderText("请输入主密码以解锁本地连接");

    // 错密码提示错误
    await user.type(unlockInput, "WrongPwd");
    await user.click(screen.getByRole("button", { name: "验证主密码并解锁" }));
    expect(await screen.findByText("主密码错误")).toBeInTheDocument();

    // 正确密码重新进入
    await user.clear(unlockInput);
    await user.type(unlockInput, "Strong#111");
    await user.click(screen.getByRole("button", { name: "验证主密码并解锁" }));
    expect(await screen.findByText("OxiHelm 智能助手")).toBeInTheDocument();
  });

  it("用例2：两步新建连接向导、SSH 私钥模式、PROD 红线横幅、7 大导航与 Ctrl+K 面板", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // Step 1 -> Step 2 新建 PROD MySQL 连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(await screen.findByText("新建连接")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(await screen.findByText("新建 MySQL 连接")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "PROD 生产红线" }));
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "线上订单库");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));

    // 校验 PROD 徽标与红线横幅
    expect(await screen.findByText("PROD GUARD ON")).toBeInTheDocument();

    // 新建 SSH 私钥模式连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(screen.getByRole("button", { name: "SSH 远程终端与文件管理" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    await user.click(screen.getByRole("button", { name: "私钥 (PEM)" }));
    expect(screen.getByPlaceholderText(/BEGIN OPENSSH PRIVATE KEY/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "生产节点SSH");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));
    expect((await screen.findAllByText("生产节点SSH")).length).toBeGreaterThanOrEqual(1);

    // 依次切换 7 大模块确认零白屏报错
    for (const label of ["开发", "运维", "测试", "软件服务", "工具箱", "设置", "首页"]) {
      await clickTopNav(user, label);
    }

    // 触发 Ctrl+K 快速跳转
    await user.keyboard("{Control>}k{/Control}");
    const paletteInput = await screen.findByPlaceholderText("输入模块名或连接名快速跳转...");
    await user.type(paletteInput, "线上订单库");
    await user.click(await screen.findByText("打开连接：线上订单库"));
    expect(await screen.findByText("执行 SQL")).toBeInTheDocument();
  });

  it("15. 核心联动能力：URI 解析建连、常规与托盘、数据库偏好预览与工具箱时间戳/正则测试", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 新建连接弹窗：通过 URI 新建自动解析填充 postgres 连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(await screen.findByRole("button", { name: "通过 URI 新建" }));
    const uriInput = await screen.findByPlaceholderText(/postgres:\/\/user:pass/);
    await user.type(uriInput, "postgres://admin:secret@10.0.0.2:5432/prod_db");
    await user.click(screen.getByRole("button", { name: "解析并继续" }));
    expect(await screen.findByText("新建 PostgreSQL 连接")).toBeInTheDocument();
    expect(screen.getByDisplayValue("10.0.0.2")).toBeInTheDocument();
    expect(screen.getByDisplayValue("5432")).toBeInTheDocument();
    expect(screen.getByDisplayValue("admin")).toBeInTheDocument();
    expect(screen.getByDisplayValue("prod_db")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));

    // 2. 设置 -> 常规与托盘：测试系统托盘、关闭最小化、开机自启动与居中新手引导
    await clickTopNav(user, "设置");
    await user.click(await screen.findByRole("button", { name: "常规与托盘" }));
    const traySwitch = await screen.findByRole("switch", { name: "启用系统托盘" });
    const closeSwitch = screen.getByRole("switch", { name: "关闭时最小化到托盘" });
    const autoStartSwitch = screen.getByRole("switch", { name: "开机自启动" });
    expect(traySwitch).toHaveAttribute("aria-checked", "true");
    expect(closeSwitch).not.toBeDisabled();
    expect(autoStartSwitch).toHaveAttribute("aria-checked", "false");

    await user.click(autoStartSwitch);
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith({
        trayEnabled: true,
        closeToTray: true,
        autoStart: true,
      }),
    );

    await user.click(traySwitch);
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith({
        trayEnabled: false,
        closeToTray: true,
        autoStart: true,
      }),
    );
    expect(closeSwitch).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "重新开始引导" }));
    expect(await screen.findByRole("dialog", { name: "新手引导" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭新手引导" }));
    expect(screen.queryByRole("dialog", { name: "新手引导" })).not.toBeInTheDocument();

    // 3. 设置 -> 数据库偏好：验证五大分组、全部关键开关联动、下拉选项与预览持久化
    await user.click(screen.getByRole("button", { name: "数据库" }));
    for (const heading of [
      "表与查询结果",
      "AI SQL 二次确认",
      "Redis 自动执行",
      "SQL 编辑器",
      "SQL 格式化",
    ]) {
      expect(await screen.findByText(heading)).toBeInTheDocument();
    }
    expect(screen.getByRole("switch", { name: "显示表注释" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "显示字段类型" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "查询前确认" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("switch", { name: "新增前确认" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "Redis 只读命令" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "高亮当前行" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("switch", { name: "自动补全" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await user.click(screen.getByRole("switch", { name: "查询前确认" }));
    await user.click(screen.getByRole("switch", { name: "高亮当前行" }));
    await user.selectOptions(screen.getByLabelText("编辑器字号"), "15");
    await user.selectOptions(screen.getByLabelText("关键字大小写"), "lower");
    await user.selectOptions(screen.getByLabelText("缩进宽度"), "4");
    expect(screen.getByText("格式化预览")).toBeInTheDocument();
    expect(screen.getByText(/select\s+id,\s+name\s+from\s+users\s+where\s+active = 1/)).toBeInTheDocument();
    const savedPrefs = window.localStorage.getItem("oxihelm.dbPrefs") || "";
    expect(savedPrefs).toContain('"aiSqlConfirmSelect":true');
    expect(savedPrefs).toContain('"highlightCurrentLine":true');
    expect(savedPrefs).toContain('"fontSize":15');
    expect(savedPrefs).toContain('"formatKeywordCase":"lower"');
    expect(savedPrefs).toContain('"indentSpaces":4');

    // 4. 设置 -> 更新管理：验证零遥测不自动检查、Markdown 说明、应用内下载校验与启动安装
    const installerUrl =
      "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0/OxiHelm_0.2.0_x64-setup.exe";
    const checksumsUrl =
      "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0/SHA256SUMS.txt";
    const savedPath = "C:\\Users\\test\\AppData\\Local\\OxiHelm\\updates\\OxiHelm_0.2.0_x64-setup.exe";
    mocks.checkAppUpdate.mockResolvedValueOnce({
      currentVersion: __APP_VERSION__,
      latestVersion: "0.2.0",
      hasUpdate: true,
      releaseName: "OxiHelm v0.2.0",
      releaseNotes: [
        '<div align="center">',
        "",
        "# OxiHelm（锈舵）v0.2.0",
        "",
        "**应用内无感升级 · SHA-256 自动校验**",
        "",
        "</div>",
        "",
        "---",
        "",
        "### 核心更新亮点",
        "",
        "- 支持**应用内更新**与 SHA-256 校验",
        "",
        "---",
        "",
        "### 平台支持与下载说明",
        "",
        "| 平台 | 推荐文件 |",
        "| :--- | :--- |",
        "| Windows x64 | `OxiHelm_0.2.0_x64-setup.exe` |",
      ].join("\r\n"),
      publishedAt: "2026-12-21T10:00:00Z",
      downloadUrl: "https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.0",
      installerUrl,
      installerName: "OxiHelm_0.2.0_x64-setup.exe",
      checksumsUrl,
      message: `发现新版本 v0.2.0（当前版本 v${__APP_VERSION__}）`,
    });
    mocks.downloadAppUpdate.mockImplementationOnce(async (_input, onProgress) => {
      onProgress?.({
        phase: "verifying",
        downloadedBytes: 5_403_103,
        totalBytes: 5_403_103,
        speedBytesPerSec: 0,
        percent: 100,
        message: "正在校验 SHA-256 完整性...",
        savedPath: null,
        sha256Verified: false,
      });
      return {
        savedPath,
        fileName: "OxiHelm_0.2.0_x64-setup.exe",
        sizeBytes: 5_403_103,
        sha256: "a".repeat(64),
        sha256Verified: true,
        message: "下载完成并通过 SHA-256 完整性校验，可立即安装并重启。",
      };
    });
    await user.click(screen.getByRole("button", { name: "更新管理" }));
    expect(await screen.findByText(`当前版本：v${__APP_VERSION__}`)).toBeInTheDocument();
    expect(mocks.checkAppUpdate).toHaveBeenCalledTimes(0);
    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(mocks.checkAppUpdate).toHaveBeenCalledTimes(1);
    const mainArea = screen.getByRole("main");
    expect(await within(mainArea).findByText("发现新版本 v0.2.0")).toBeInTheDocument();
    expect(within(mainArea).getByText(`v${__APP_VERSION__} → v0.2.0`)).toBeInTheDocument();
    expect(within(mainArea).getByText("应用内无感升级 · SHA-256 自动校验")).toBeInTheDocument();
    expect(within(mainArea).getByText("应用内更新")).toBeInTheDocument();
    expect(within(mainArea).queryByText(/<div align="center">/)).not.toBeInTheDocument();
    expect(within(mainArea).queryByText("OxiHelm v0.2.0")).not.toBeInTheDocument();
    expect(within(mainArea).queryByText("平台支持与下载说明")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即下载更新" }));
    expect(mocks.downloadAppUpdate).toHaveBeenCalledWith(
      {
        installerUrl,
        fileName: "OxiHelm_0.2.0_x64-setup.exe",
        checksumsUrl,
      },
      expect.any(Function),
    );
    expect(await screen.findByText("SHA-256 校验通过")).toBeInTheDocument();
    expect(screen.getByText("OxiHelm_0.2.0_x64-setup.exe")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即安装并重启" }));
    expect(mocks.installAppUpdate).toHaveBeenCalledWith(savedPath);
    await user.click(screen.getByRole("button", { name: "查看 Release 说明" }));
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.0",
    );

    // 5. 工具箱：展开分类后验证时间戳转换与正则测试
    await clickTopNav(user, "工具箱");
    const toolsAside = screen.getByLabelText("工具箱目录");
    await user.click(within(toolsAside).getByRole("button", { name: "转换器" }));
    await user.click(within(toolsAside).getByRole("button", { name: "时间戳转换" }));
    expect(await screen.findByText("当前 Unix 秒（点击复制）")).toBeInTheDocument();
    await user.click(within(toolsAside).getByRole("button", { name: "开发" }));
    await user.click(within(toolsAside).getByRole("button", { name: "正则测试" }));
    expect(await screen.findByText("匹配 2 处")).toBeInTheDocument();
    expect(screen.getByText("admin@oxihelm.local")).toBeInTheDocument();
    expect(screen.getByText("support@example.org")).toBeInTheDocument();
  });

  it("20. 极简顶栏移除、14 种连接类型、SSH 本地私钥文件导入与弹窗防误关遮罩", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1) 冗余顶部「工作台状态栏」已移除
    expect(screen.queryByRole("region", { name: "工作台状态栏" })).not.toBeInTheDocument();

    // 2) 新建连接 Step 1：展示「最近使用」与扩充的 14 种连接类型
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(await screen.findByText("最近使用")).toBeInTheDocument();
    for (const label of ["MariaDB", "MongoDB", "SQL Server", "Oracle", "SSH 隧道", "RDP", "Telnet", "串口"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThanOrEqual(1);
    }

    // 3) 弹窗防误关验证：在弹窗内部 mousedown 后滑到遮罩层 click，弹窗必须保持打开
    const searchInput = screen.getByPlaceholderText("搜索连接类型，如 MySQL、MariaDB、MongoDB、SSH");
    const backdrop = searchInput.closest(".fixed.inset-0") as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(searchInput);
    fireEvent.click(backdrop);
    expect(screen.getByText("新建连接")).toBeInTheDocument();

    // 仅当直接在遮罩层上完成 mousedown + click 时才关闭弹窗
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(screen.queryByText("新建连接")).not.toBeInTheDocument();

    // 4) SSH 私钥凭证：隐藏无关「默认库」，支持本地文件选择与 ~/.ssh 扫描载入
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(screen.getByRole("button", { name: "SSH 远程终端与文件管理" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.queryByText("默认库（可选）")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "私钥 (PEM)" }));
    const fileInput = screen.getByLabelText("选择本地私钥文件") as HTMLInputElement;
    const mockKeyFile = new File(
      ["-----BEGIN OPENSSH PRIVATE KEY-----\nLOCALFILE\n-----END OPENSSH PRIVATE KEY-----"],
      "my_id_ed25519",
      { type: "text/plain" },
    );
    await user.upload(fileInput, mockKeyFile);
    const pemBox = screen.getByPlaceholderText(/BEGIN OPENSSH PRIVATE KEY/) as HTMLTextAreaElement;
    await waitFor(() => expect(pemBox.value).toContain("LOCALFILE"));
    expect(screen.getByText("已载入：my_id_ed25519")).toBeInTheDocument();

    // 再通过「从 ~/.ssh 读取」载入 mock 钥匙
    await user.click(screen.getByRole("button", { name: "从 ~/.ssh 读取" }));
    const scannedBtn = await screen.findByRole("button", { name: "id_ed25519_prod" });
    await user.click(scannedBtn);
    await waitFor(() => expect(pemBox.value).toContain("MOCK"));
    expect(screen.getByText("已载入：id_ed25519_prod")).toBeInTheDocument();

    // 5) 颜色标签联动：点击红色圆点后，顶部预览图标应立即切换为红色（#EF4444）
    await user.click(screen.getByRole("button", { name: "颜色 #EF4444" }));
    const preview = screen.getByRole("region", { name: "连接预览" });
    const previewIcon = preview.querySelector('span[aria-hidden="true"]:not(.absolute)') as HTMLElement;
    expect(previewIcon.style.color).toBe("rgb(239, 68, 68)");

    // 6) 配置页「测试连接」按钮：触发无副作用草稿探测并在弹窗内展示结果
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() =>
      expect(mocks.testConnectionDraft).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "ssh", color: "#EF4444" }),
      ),
    );
    expect(await screen.findByText(/SSH 认证成功：Linux 6\.8\.0/)).toBeInTheDocument();
  }, 15000);
});
