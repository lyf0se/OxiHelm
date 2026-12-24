import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { TotpPanel } from "./TotpPanel";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    toolboxListTotpCodes: vi.fn(),
    toolboxComputeTotpEphemeral: vi.fn(),
    toolboxParseOtpAuthUri: vi.fn(),
    toolboxSaveTotp: vi.fn(),
    toolboxDeleteTotp: vi.fn(),
  },
}));

describe("TotpPanel 实时倒计时与自动刷新", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T14:00:00Z"));
    vi.mocked(oxiBridge.toolboxListTotpCodes).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("已保存 2FA 口令到期后自动向后端刷新，不会停留在 0s", async () => {
    vi.mocked(oxiBridge.toolboxListTotpCodes)
      .mockResolvedValueOnce([
        {
          id: "totp-1",
          issuer: "github",
          account: "dev@example.com",
          code: "452720",
          period: 30,
          remainingSecs: 2,
          digits: 6,
          algorithm: "sha1",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "totp-1",
          issuer: "github",
          account: "dev@example.com",
          code: "918273",
          period: 30,
          remainingSecs: 30,
          digits: 6,
          algorithm: "sha1",
        },
      ]);

    render(<TotpPanel isActive={true} onNotify={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("452 720")).toBeInTheDocument();
    expect(screen.getByText("2s")).toBeInTheDocument();
    expect(oxiBridge.toolboxListTotpCodes).toHaveBeenCalledTimes(1);

    // 推进假时钟越过当前时间窗口，验证自动重新拉取新口令
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(oxiBridge.toolboxListTotpCodes).toHaveBeenCalledTimes(2);
    expect(screen.getByText("918 273")).toBeInTheDocument();
    expect(screen.getByText("30s")).toBeInTheDocument();
  });
});
