import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import {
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

  it("AI 助手支持流式输出与 Markdown 渲染（粗体、列表、思考过程折叠与建议卡片）", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 未配置 API Key 时点击「仍进入对话」
    const bypassBtn = screen.queryByRole("button", { name: "仍进入对话" });
    if (bypassBtn) await user.click(bypassBtn);

    const textarea = await screen.findByPlaceholderText(/描述你的需求/);
    await user.type(textarea, "你好{Enter}");

    const strongWorkspace = await screen.findByText("通用工作区");
    expect(strongWorkspace.tagName).toBe("STRONG");
    const dbItem = screen.getByText(/查询前 10 条/).closest("li");
    expect(dbItem?.querySelector("strong")?.textContent).toBe("数据库");
    expect(screen.queryByText(/\*\*通用工作区\*\*/)).not.toBeInTheDocument();
    expect(screen.getByText("SELECT id, name FROM users LIMIT 10;")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "思考过程" })).toBeInTheDocument();

    // 未提前在左侧选中连接时点击「执行」，应弹出明确提示并在卡片内联展示（绝不静默无响应）
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(await screen.findByText(/执行失败 · 数据库/)).toBeInTheDocument();
  }, 15000);

  it("AI 建议卡片在未手动选中连接时自动匹配兼容连接并内联显示执行结果", async () => {
    const user = userEvent.setup();
    window.localStorage.removeItem("oxihelm.dbPrefs");
    state.connections = [
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        username: null,
        database: null,
        color: null,
        notes: null,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    // 确认未主动点击左侧连接（底部为「未选连接」态），直接提问后点击建议卡片「执行」
    const bypassBtn = screen.queryByRole("button", { name: "仍进入对话" });
    if (bypassBtn) await user.click(bypassBtn);
    expect(screen.getByText("未选连接")).toBeInTheDocument();

    const textarea = await screen.findByPlaceholderText(/描述你的需求/);
    await user.type(textarea, "查一下用户表{Enter}");
    expect(await screen.findByText("目标：本地SQLite")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(await screen.findByText(/已执行 · 本地SQLite/)).toBeInTheDocument();
  }, 15000);
});
