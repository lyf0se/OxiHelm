import { screen, waitFor } from "@testing-library/react";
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

  it("12. 设置工作台：E2EE .oxhvault 加密导出、Merge L1 / Replace L2 口令恢复与内置 MCP 配置", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "设置");

    // 1. 切换到「内置 MCP Server」验证配置块与工具标签渲染
    await user.click(await screen.findByRole("button", { name: "内置 MCP Server" }));
    expect(
      await screen.findByText("内置本地 MCP Server（对接 Claude / Cursor / Antigravity）"),
    ).toBeInTheDocument();
    expect(await screen.findByText("oxihelm_overview")).toBeInTheDocument();
    expect(screen.getByText("oxihelm_db_query")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制 MCP 配置" })).toBeInTheDocument();

    // 2. 切换到「加密备份与恢复」导出 E2EE .oxhvault 加密备份（短口令拦截 -> 合法口令导出）
    await user.click(screen.getByRole("button", { name: "加密备份与恢复" }));
    const exportInput = await screen.findByPlaceholderText("设置独立备份加密口令（至少 8 位）");
    await user.type(exportInput, "12345");
    await user.click(screen.getByRole("button", { name: "导出加密备份" }));
    expect(await screen.findByText("备份加密口令长度不能少于 8 位")).toBeInTheDocument();

    await user.clear(exportInput);
    await user.type(exportInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导出加密备份" }));
    expect(await screen.findByText(/已生成 \.oxhvault 加密备份/)).toBeInTheDocument();
    expect(mocks.vaultExportBundle).toHaveBeenCalledWith("BackupStrong#2026");

    // 3. Merge 模式 L1 确认恢复
    const bundleInput = screen.getByPlaceholderText('{"format":"oxihelm-vault-backup","version":1,...}');
    const importPwInput = screen.getByPlaceholderText("输入备份解密口令");
    await user.type(bundleInput, '{{"format":"oxihelm-vault-backup"}}');
    await user.type(importPwInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导入并恢复备份" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.vaultImportBundle).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "merge",
          confirmed: true,
        }),
      ),
    );

    // 4. Replace 模式 L2 口令解锁恢复（必须输入 REPLACE_VAULT）
    mocks.vaultImportBundle.mockResolvedValueOnce({
      mode: "replace",
      connectionsImported: 1,
      httpRequestsImported: 2,
      totpImported: 1,
      aiConfigImported: true,
    });
    await user.click(screen.getByRole("button", { name: "覆盖恢复 (Replace)" }));
    await user.type(importPwInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导入并恢复备份" }));

    const unlockBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(unlockBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 REPLACE_VAULT"), "REPLACE_VAULT");
    await user.click(unlockBtn);
    await waitFor(() =>
      expect(mocks.vaultImportBundle).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "replace",
          confirmed: true,
          confirmPhrase: "REPLACE_VAULT",
        }),
      ),
    );
  });

  it("13. 设置工作台：修改主密码、自动锁定超时配置与本地安全审计日志展示", async () => {
    mocks.auditListLogs.mockResolvedValue([
      {
        id: 1,
        timestamp: new Date().toISOString(),
        domain: "sql",
        target: "prod-mysql",
        riskLevel: "l2_destructive",
        commandPreview: "DROP TABLE orders;",
        allowed: false,
        message: "高危红线拦截",
      },
      {
        id: 2,
        timestamp: new Date().toISOString(),
        domain: "http",
        target: "api-gw",
        riskLevel: "l1_write_change",
        commandPreview: "POST https://api.example.com token=***REDACTED***",
        allowed: true,
        message: "已二次确认放行",
      },
    ]);

    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "设置");
    await user.click(await screen.findByRole("button", { name: "安全与保险库" }));

    // 1. 验证审计日志加载与脱敏展示
    expect(await screen.findByText("DROP TABLE orders;")).toBeInTheDocument();
    expect(screen.getByText(/token=\*\*\*REDACTED\*\*\*/)).toBeInTheDocument();
    expect(screen.getByText("L2 高危")).toBeInTheDocument();
    expect(screen.getByText("拦截")).toBeInTheDocument();

    // 2. 切换闲置自动锁定时间并持久化到 localStorage
    const lockSelect = screen.getByLabelText("闲置自动锁定");
    await user.selectOptions(lockSelect, "5");
    expect(window.localStorage.getItem("oxihelm.autoLockMinutes")).toBe("5");

    // 3. 修改主密码（两次不一致拦截 -> 合法改密成功）
    const oldInput = screen.getByPlaceholderText("输入当前主密码");
    const newInput = screen.getByPlaceholderText("输入新主密码（至少 6 位）");
    const confirmInput = screen.getByPlaceholderText("再次输入新主密码");
    await user.type(oldInput, "OxiTest#2026");
    await user.type(newInput, "NewPass#2027");
    await user.type(confirmInput, "Mismatch#000");
    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    expect(await screen.findByText("两次输入的新主密码不一致")).toBeInTheDocument();

    await user.clear(confirmInput);
    await user.type(confirmInput, "NewPass#2027");
    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    expect(await screen.findByText("主密码已原子轮换并完成全表重加密")).toBeInTheDocument();
    expect(mocks.vaultChangePassword).toHaveBeenCalledWith({
      oldPassword: "OxiTest#2026",
      newPassword: "NewPass#2027",
    });

    // 4. 手动刷新审计日志
    await user.click(screen.getByRole("button", { name: "刷新审计日志" }));
    await waitFor(() => expect(mocks.auditListLogs.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("13b. 设置工作台：数据库语句超时（读取消 / 写停止等待）可配置并持久化保存", async () => {
    mocks.getDesktopSettings.mockResolvedValueOnce({
      trayEnabled: true,
      closeToTray: true,
      autoStart: false,
      readTimeoutMs: 60_000,
      writeTimeoutMs: 0,
    });
    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "设置");
    await user.click(await screen.findByRole("button", { name: "数据库" }));

    const readInput = await screen.findByLabelText("只读查询超时（秒）");
    const writeInput = screen.getByLabelText("写操作超时（秒）");
    expect(readInput).toHaveValue("60");
    expect(writeInput).toHaveValue("0");

    // 越界输入被前端拦截并提示，不发起保存
    await user.clear(readInput);
    await user.type(readInput, "90000");
    await user.click(screen.getByRole("button", { name: "保存超时设置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("不能超过 86400 秒");
    expect(mocks.saveDesktopSettings).not.toHaveBeenCalled();

    // 合法输入：只读 15 秒、写 30 秒 -> 以毫秒持久化
    await user.clear(readInput);
    await user.type(readInput, "15");
    await user.clear(writeInput);
    await user.type(writeInput, "30");
    await user.click(screen.getByRole("button", { name: "保存超时设置" }));
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ readTimeoutMs: 15_000, writeTimeoutMs: 30_000 }),
      ),
    );
    expect(await screen.findByText("查询超时策略已保存并生效")).toBeInTheDocument();

    // 保存失败：错误不得被静默吞掉，须在语句超时区块内展示并弹出提示
    mocks.saveDesktopSettings.mockRejectedValueOnce(new Error("桌面设置写入失败：磁盘只读"));
    await user.clear(readInput);
    await user.type(readInput, "16");
    await user.click(screen.getByRole("button", { name: "保存超时设置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("桌面设置写入失败：磁盘只读");
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ readTimeoutMs: 16_000, writeTimeoutMs: 30_000 }),
      ),
    );
  });

  it("14. 多主题配色系统：默认冷瓷浅色与靛海蓝强调色、默认深曜石侧边导航、模式切换与布局切换", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 默认应启用冷瓷浅色 + 青黛强调色 + 侧边精工导航坞
    expect(document.documentElement.dataset.theme).toBe("clean-light");
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--oxi-accent").toLowerCase()).toBe(
      "#0d9488",
    );
    expect(screen.getByLabelText("侧边主导航")).toBeInTheDocument();
    expect(mocks.setWindowTheme).toHaveBeenCalledWith("light");

    // 2. 在设置页「外观主题」确认已移除「画布色调」并切换暗色 -> 亮色
    await clickTopNav(user, "设置");
    expect(screen.queryByText("画布色调")).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "暗色" }));
    expect(document.documentElement.dataset.colorMode).toBe("dark");
    expect(window.localStorage.getItem("oxihelm.appearanceMode")).toBe("dark");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("dark");

    await user.click(await screen.findByRole("button", { name: "亮色" }));
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(window.localStorage.getItem("oxihelm.appearanceMode")).toBe("light");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("light");

    // 3. 切换独立强调色为「墨黑」并校验运行时 CSS 变量
    await user.click(screen.getByRole("button", { name: "墨黑" }));
    expect(document.documentElement.style.getPropertyValue("--oxi-accent").toLowerCase()).toBe(
      "#111827",
    );
    expect(window.localStorage.getItem("oxihelm.accent")).toContain("ink");

    // 4. 切换为「顶部导航」布局并切回「侧边导航」
    await user.click(screen.getByRole("button", { name: /顶部导航/ }));
    expect(window.localStorage.getItem("oxihelm.layout")).toBe("top");
    expect(screen.queryByLabelText("侧边主导航")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /侧边导航/ }));
    expect(window.localStorage.getItem("oxihelm.layout")).toBe("sidebar");
    expect(screen.getByLabelText("侧边主导航")).toBeInTheDocument();
  });
});
