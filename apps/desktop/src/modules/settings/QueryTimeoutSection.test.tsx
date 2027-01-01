import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  formatTimeoutSeconds,
  parseTimeoutSeconds,
  QueryTimeoutSection,
} from "./QueryTimeoutSection";
import type { DesktopSettings } from "../../types/oxihelm";

const baseSettings: DesktopSettings = {
  trayEnabled: true,
  closeToTray: true,
  autoStart: false,
  readTimeoutMs: 60_000,
  writeTimeoutMs: 0,
};

describe("语句超时设置纯函数", () => {
  it("毫秒与秒文本互转并保留小数", () => {
    expect(formatTimeoutSeconds(60_000)).toBe("60");
    expect(formatTimeoutSeconds(0)).toBe("0");
    expect(formatTimeoutSeconds(1_500)).toBe("1.5");
    expect(formatTimeoutSeconds(-5)).toBe("0");
  });

  it("解析秒输入：合法返回毫秒，空值/非法/越界返回明确错误", () => {
    expect(parseTimeoutSeconds("60", "只读查询超时")).toEqual({ ok: true, ms: 60_000 });
    expect(parseTimeoutSeconds(" 0 ", "写操作超时")).toEqual({ ok: true, ms: 0 });
    expect(parseTimeoutSeconds("1.5", "只读查询超时")).toEqual({ ok: true, ms: 1_500 });
    expect(parseTimeoutSeconds("86400", "只读查询超时")).toEqual({ ok: true, ms: 86_400_000 });

    const empty = parseTimeoutSeconds("  ", "只读查询超时");
    expect(empty.ok).toBe(false);
    const bad = parseTimeoutSeconds("-1", "写操作超时");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("非负数字");
    const overflow = parseTimeoutSeconds("86400.1", "只读查询超时");
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error).toContain("24 小时");
    // 极小正小数不得四舍五入为 0ms（否则会被误当成不设限）
    const tiny = parseTimeoutSeconds("0.0001", "只读查询超时");
    expect(tiny.ok).toBe(false);
    if (!tiny.ok) expect(tiny.error).toContain("不能小于 0.001 秒");
    expect(parseTimeoutSeconds("0.001", "只读查询超时")).toEqual({ ok: true, ms: 1 });
    expect(parseTimeoutSeconds("0.0004", "写操作超时").ok).toBe(false);
  });
});

describe("QueryTimeoutSection 组件", () => {
  it("展示当前超时并在校验通过后以毫秒保存", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <QueryTimeoutSection settings={baseSettings} saving={false} onSave={onSave} />,
    );

    expect(screen.getByLabelText("只读查询超时（秒）")).toHaveValue("60");
    expect(screen.getByLabelText("写操作超时（秒）")).toHaveValue("0");
    expect(screen.getByRole("button", { name: "保存超时设置" })).toBeDisabled();

    await user.clear(screen.getByLabelText("只读查询超时（秒）"));
    await user.type(screen.getByLabelText("只读查询超时（秒）"), "15");
    await user.clear(screen.getByLabelText("写操作超时（秒）"));
    await user.type(screen.getByLabelText("写操作超时（秒）"), "30");
    await user.click(screen.getByRole("button", { name: "保存超时设置" }));

    expect(onSave).toHaveBeenCalledWith(
      { readTimeoutMs: 15_000, writeTimeoutMs: 30_000 },
      "查询超时策略已保存并生效",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("越界输入在本地拦截并展示错误，不触发保存", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <QueryTimeoutSection settings={baseSettings} saving={false} onSave={onSave} />,
    );

    const readInput = screen.getByLabelText("只读查询超时（秒）");
    await user.clear(readInput);
    await user.type(readInput, "90000");
    await user.click(screen.getByRole("button", { name: "保存超时设置" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("不能超过 86400 秒");
  });

  it("透传父组件保存失败错误（桌面设置写入失败时不再静默吞错）", () => {
    render(
      <QueryTimeoutSection
        settings={baseSettings}
        saving={false}
        error="桌面设置写入失败：磁盘只读"
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("桌面设置写入失败：磁盘只读");
  });

  it("文案明确桌面设置与 CLI/MCP 各自独立配置", () => {
    render(
      <QueryTimeoutSection settings={baseSettings} saving={false} onSave={vi.fn()} />,
    );
    expect(screen.getByText(/仅作用于桌面端/)).toBeInTheDocument();
    expect(screen.getByText(/不读取该文件/)).toBeInTheDocument();
  });
});
