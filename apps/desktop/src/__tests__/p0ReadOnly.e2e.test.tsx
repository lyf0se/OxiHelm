import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import {
  clickTopNav,
  resetE2EState,
  state,
  unlockFreshApp as unlockAppWithApp,
} from "./e2eHarness";

vi.mock("../lib/bridge", async () => (await import("./e2eHarness")).bridgeMock);

const unlockFreshApp = (user: ReturnType<typeof userEvent.setup>) => unlockAppWithApp(App, user);

describe("P0-12 只读连接 UI 端到端", () => {
  beforeEach(() => {
    resetE2EState();
  });

  it("只读连接展示全局只读保护条，表查看器新增行/删除按钮被禁用并附 Tooltip", async () => {
    const user = userEvent.setup();
    state.connections = [
      {
        id: "sqlite-1",
        name: "只读SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        readOnly: true,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("只读SQLite", {}, { timeout: 10000 }))[0]);
    await user.click(screen.getByRole("button", { name: "测试连接" }));

    expect(await screen.findByText(/只读连接「只读SQLite」已启用/, {}, { timeout: 10000 })).toBeInTheDocument();

    // SQL 编辑器工具栏的「导入 SQL」写入口在只读连接下禁用并附 Tooltip
    const importSqlBtn = await screen.findByRole("button", { name: "导入 SQL" }, { timeout: 10000 });
    expect(importSqlBtn).toBeDisabled();
    expect(importSqlBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));

    const tableBtn = await screen.findByRole("button", { name: "users" }, { timeout: 10000 });
    await user.click(tableBtn);
    expect(await screen.findByText("mars", {}, { timeout: 10000 })).toBeInTheDocument();

    const addBtn = screen.getByRole("button", { name: "新增行" });
    expect(addBtn).toBeDisabled();
    expect(addBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));

    const delBtn = screen.getByRole("button", { name: /^删除$/ });
    expect(delBtn).toBeDisabled();
    expect(delBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));

    // 表查看器标题栏显示「只读连接」徽标
    expect(screen.getAllByText("只读连接").length).toBeGreaterThan(0);
    // 只读查询与导出仍保持可用
    expect(screen.getByRole("button", { name: "新建查询" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "CSV" })).not.toBeDisabled();
  });
}, 30000);
