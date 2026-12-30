import { screen, waitFor, within } from "@testing-library/react";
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

  it("用例4：TestWorkbench cURL 导入、PROD POST 拦截与加密保存", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "测试");

    // 导入 cURL
    await user.click(screen.getByRole("button", { name: "导入 cURL" }));
    const curlBox = await screen.findByPlaceholderText(/curl -X POST/);
    await user.type(curlBox, "curl -X POST https://api.example.com/v1/demo");
    await user.click(screen.getByRole("button", { name: "解析并填入" }));
    expect(await screen.findByDisplayValue("https://api.example.com/v1/demo")).toBeInTheDocument();

    // 切到 PROD 发送 POST -> 必须弹出 L2 红线确认框（限定在 main 主工作区避免匹配右侧 AI 抽屉的发送按钮）
    const mainArea = screen.getByRole("main");
    await user.selectOptions(within(mainArea).getByDisplayValue("DEV"), "prod");
    await user.click(within(mainArea).getByRole("button", { name: "发送" }));
    const confirmBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 demo-api"), "demo-api");
    await user.click(confirmBtn);

    expect(await screen.findByText("200 OK")).toBeInTheDocument();
    expect((await screen.findAllByText(/42 ms/)).length).toBeGreaterThanOrEqual(1);

    // 加密保存到左侧集合
    await user.click(screen.getByRole("button", { name: "加密保存" }));
    expect(await screen.findByText("加密请求集合 · 1")).toBeInTheDocument();
  });

  it("8. 测试实验室高并发压测：一键加入压测、L1 确认、L2 高并发红线与延迟报告渲染", async () => {
    mocks.testRunLoadTest.mockResolvedValue({
      name: "未命名请求",
      method: "GET",
      url: "https://httpbin.org/get",
      concurrency: 10,
      aborted: false,
      totalRequests: 100,
      successCount: 98,
      errorCount: 2,
      networkErrorCount: 0,
      successRatePct: 98,
      elapsedMs: 420,
      qps: 238.1,
      totalBytes: 24576,
      avgMs: 38.4,
      minMs: 12.1,
      maxMs: 95.6,
      p50Ms: 35.2,
      p90Ms: 68.4,
      p95Ms: 79.8,
      p99Ms: 91.2,
      statusCounts: [
        { status: 200, count: 98 },
        { status: 500, count: 2 },
      ],
      latencyBuckets: [
        { label: "12.10-53.85 ms", count: 80, ratioPct: 80 },
        { label: "53.85-95.60 ms", count: 20, ratioPct: 20 },
      ],
      timeline: [{ sec: 1, rps: 238.1, avgMs: 38.4, errors: 2 }],
      sampleErrors: ["HTTP 500（×2）"],
      markdownReport: "# OxiHelm HTTP 并发压测报告\n\n- QPS: 238.1",
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 进入测试实验室 -> 一键加入压测（Keep-Alive 下 API 面板隐藏，限定非 hidden 节点断言）
    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "加入压测" }));
    await waitFor(() =>
      expect(
        screen
          .getAllByDisplayValue("https://httpbin.org/get")
          .some((el) => !el.closest("[hidden]")),
      ).toBe(true),
    );

    // 默认 DEV + VU=10 -> L1 二次确认
    await user.click(screen.getByRole("button", { name: "开始压测" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.testRunLoadTest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://httpbin.org/get",
          concurrency: 10,
          confirmed: true,
        }),
      ),
    );

    // 验证 KPI、直方图与 Markdown 导出按钮渲染
    expect(await screen.findByText("238.10")).toBeInTheDocument();
    expect(await screen.findByText("35.2 / 79.8 / 91.2 ms")).toBeInTheDocument();
    expect(await screen.findByText("12.10-53.85 ms")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "复制 Markdown 报告" })).toBeInTheDocument();

    // 切换高并发 VU=50 -> 必须触发 L2 口令解锁
    await user.click(screen.getByRole("button", { name: "50" }));
    await user.click(screen.getByRole("button", { name: "开始压测" }));
    const confirmL2Btn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmL2Btn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 未命名请求"), "未命名请求");
    await user.click(confirmL2Btn);
    await waitFor(() =>
      expect(mocks.testRunLoadTest).toHaveBeenCalledWith(
        expect.objectContaining({
          concurrency: 50,
          confirmed: true,
          confirmPhrase: "未命名请求",
        }),
      ),
    );
  });

  it("9. 测试实验室 MITM 抓包：启停代理、查看 CA 证书、过滤请求与一键回放到 API/压测", async () => {
    const mockCa = {
      certPath: "C:/oxihelm-data/mitm/oxihelm-ca.crt",
      fingerprintSha256: "AA:BB:CC:DD:11:22:33:44",
      subjectCn: "OxiHelm Local MITM Root CA",
      notBefore: "2026-01-01 UTC",
      notAfter: "2036-01-01 UTC",
      certPem: "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----",
    };
    const mockSummary = {
      id: "cap-1",
      seq: 1,
      scheme: "https",
      method: "POST",
      host: "api.demo.local",
      path: "/v1/orders",
      url: "https://api.demo.local/v1/orders",
      status: 201,
      elapsedMs: 18,
      reqSizeBytes: 24,
      respSizeBytes: 32,
      contentType: "application/json",
      error: null,
      capturedAt: new Date().toISOString(),
    };
    mocks.mitmStatus.mockResolvedValue({
      running: false,
      listenAddr: "127.0.0.1（未启动）",
      port: 0,
      capturedCount: 0,
      totalSeen: 0,
      allowInsecureUpstream: false,
      ca: mockCa,
    });
    mocks.mitmStart.mockImplementation(async () => {
      const runningState = {
        running: true,
        listenAddr: "127.0.0.1:9090",
        port: 9090,
        capturedCount: 1,
        totalSeen: 1,
        allowInsecureUpstream: false,
        ca: mockCa,
      };
      mocks.mitmStatus.mockResolvedValue(runningState);
      return runningState;
    });
    mocks.mitmStop.mockResolvedValue({
      running: false,
      listenAddr: "127.0.0.1（未启动）",
      port: 0,
      capturedCount: 1,
      totalSeen: 1,
      allowInsecureUpstream: false,
      ca: mockCa,
    });
    mocks.mitmListEntries.mockResolvedValue([mockSummary]);
    mocks.mitmGetEntryDetail.mockResolvedValue({
      summary: mockSummary,
      reqHeaders: [
        { key: "host", value: "api.demo.local", enabled: true },
        { key: "content-type", value: "application/json", enabled: true },
      ],
      reqBody: '{"item":"oxi"}',
      reqBodyTruncated: false,
      respHeaders: [{ key: "content-type", value: "application/json", enabled: true }],
      respBody: '{"created":true,"id":42}',
      respBodyTruncated: false,
      respIsJson: true,
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "MITM 抓包" }));

    // 启动抓包代理并检查监听地址与列表
    await user.click(await screen.findByRole("button", { name: "启动抓包代理" }));
    expect(await screen.findByText(/代理运行中 127\.0\.0\.1:9090/)).toBeInTheDocument();
    expect(await screen.findByText("/v1/orders")).toBeInTheDocument();

    // 展开 CA 证书与接入指南
    await user.click(screen.getByRole("button", { name: "CA 证书与接入指南" }));
    expect(await screen.findByText("OxiHelm Local MITM Root CA")).toBeInTheDocument();
    expect(await screen.findByText(/AA:BB:CC:DD:11:22:33:44/)).toBeInTheDocument();

    // 选中抓包记录并一键回放到 API 调试
    await user.click(screen.getByText("/v1/orders"));
    expect(await screen.findByText(/"created": true/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "回放到 API" }));
    expect(await screen.findByDisplayValue("https://api.demo.local/v1/orders")).toBeInTheDocument();

    // 切回 MITM 抓包 -> 选中记录 -> 一键加入并发压测
    await user.click(screen.getByRole("button", { name: "MITM 抓包" }));
    await user.click(await screen.findByText("/v1/orders"));
    await user.click(await screen.findByRole("button", { name: "加入压测" }));
    await waitFor(() =>
      expect(
        screen
          .getAllByDisplayValue("https://api.demo.local/v1/orders")
          .some((el) => !el.closest("[hidden]")),
      ).toBe(true),
    );
    expect(await screen.findByRole("button", { name: "开始压测" })).toBeInTheDocument();
  });
});
