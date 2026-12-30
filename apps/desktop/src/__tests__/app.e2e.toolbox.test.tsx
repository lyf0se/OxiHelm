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

  it("6. 本地离线工具箱：端口强杀 L2 风控弹窗、2FA URI 解析与哈希/密码生成", async () => {
    state.totpCodes = [];
    mocks.toolboxKillProcess.mockResolvedValue({ pid: 4567, message: "已发送强制终止信号给进程 PID 4567" });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    expect(await screen.findByText("demo-server.exe")).toBeInTheDocument();
    expect(screen.getByText("系统保护")).toBeInTheDocument();

    // 触发强杀 -9 -> L2 口令 PID:4567 确认后调用后端
    await user.click(screen.getByRole("button", { name: "强杀 -9" }));
    const confirmKillBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmKillBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 PID:4567"), "PID:4567");
    await user.click(confirmKillBtn);
    await waitFor(() =>
      expect(mocks.toolboxKillProcess).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 4567, force: true, confirmed: true, confirmPhrase: "PID:4567" }),
      ),
    );

    // 2FA 验证器：支持即时生成二维码、一键保存到加密保险库、编辑与删除
    mocks.toolboxComputeTotpEphemeral.mockResolvedValueOnce({
      secretBase32: "JBSWY3DPEHPK3PXP",
      issuer: "GitHub",
      account: "dev@oxihelm.local",
      algorithm: "sha1",
      digits: 6,
      period: 30,
      code: "654321",
      remainingSecs: 24,
      otpauthUri:
        "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&algorithm=SHA1&digits=6&period=30",
    });
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    expect(await screen.findByText("尚未保存任何 2FA 账号")).toBeInTheDocument();
    await user.type(
      screen.getByPlaceholderText("BK5V TVQ7 D2RB..."),
      "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP",
    );
    await user.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(mocks.toolboxComputeTotpEphemeral).toHaveBeenCalledWith(
        "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP",
      ),
    );
    expect(await screen.findByText("654 321")).toBeInTheDocument();
    expect(await screen.findByAltText("2FA 绑定二维码")).toBeInTheDocument();

    // 一键保存到保险库：验证自动预填与加密落盘列表回显
    await user.click(screen.getByRole("button", { name: "保存到保险库" }));
    expect(await screen.findByText("保存 2FA 账号到保险库")).toBeInTheDocument();
    expect(screen.getByLabelText("签发方 / 平台")).toHaveValue("GitHub");
    expect(screen.getByLabelText("账号标识")).toHaveValue("dev@oxihelm.local");
    await user.click(screen.getByRole("button", { name: "确认保存" }));
    expect(await screen.findByText("dev@oxihelm.local")).toBeInTheDocument();
    expect(screen.getByText("123 456")).toBeInTheDocument();

    // 编辑已保存账号（留空密钥保持原密文不变）
    await user.click(screen.getByRole("button", { name: "编辑 GitHub" }));
    expect(await screen.findByText("编辑已保存的 2FA 账号")).toBeInTheDocument();
    const editAccountInput = screen.getByLabelText("账号标识");
    await user.clear(editAccountInput);
    await user.type(editAccountInput, "ops@oxihelm.local");
    await user.click(screen.getByRole("button", { name: "确认保存" }));
    expect(await screen.findByText("ops@oxihelm.local")).toBeInTheDocument();

    // 删除确认弹窗
    await user.click(screen.getByRole("button", { name: "删除 GitHub" }));
    expect(await screen.findByText("确认删除 2FA 账号")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认删除" }));
    expect(await screen.findByText("尚未保存任何 2FA 账号")).toBeInTheDocument();

    // 加密分类：展开目录并验证文本 Hash 与 Token 生成器
    const navAside = screen.getByLabelText("工具箱目录");
    await user.click(within(navAside).getByRole("button", { name: "加密" }));
    await user.click(within(navAside).getByRole("button", { name: "文本 Hash" }));
    const hashInput = screen.getByPlaceholderText("输入文本实时计算...") as HTMLTextAreaElement;
    expect(hashInput.value).toBe("hello oxihelm");
    await user.clear(hashInput);
    await user.type(hashInput, "hello");
    await user.click(screen.getByRole("button", { name: "计算摘要" }));
    expect(
      await screen.findByText("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"),
    ).toBeInTheDocument();
    await user.click(within(navAside).getByRole("button", { name: "Token 生成器" }));
    await user.click(screen.getByRole("button", { name: "生成 Token" }));
    expect(await screen.findByText("Oxi#Pass!2026AbCd")).toBeInTheDocument();
  });

  it("17. 日常办公工具箱：微信多开、临时 2FA、离线二维码、地址生成器与网络检测", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    expect(await screen.findByText("日常办公")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清除端口" })).toBeInTheDocument();

    // 1) 微信多开：自动检测路径、多开 3 个与关闭全部均直接执行（不弹出复核窗）
    await user.click(screen.getByRole("button", { name: "微信多开" }));
    expect(await screen.findByText("当前运行: 2 实例")).toBeInTheDocument();
    expect(screen.getByDisplayValue("D:\\Apps\\Weixin\\Weixin.exe")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "3 个微信" }));
    await user.click(screen.getByRole("button", { name: "启动 3 个微信实例" }));
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.toolboxWechatLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          exePath: "D:\\Apps\\Weixin\\Weixin.exe",
          count: 3,
          closeExistingFirst: true,
          confirmed: true,
        }),
      ),
    );
    await user.click(screen.getByRole("button", { name: "关闭全部微信" }));
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.toolboxWechatCloseAll).toHaveBeenCalledWith(true));

    // 2) 临时 2FA 即时生成器
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    await user.click(await screen.findByRole("button", { name: "填入演示密钥" }));
    await user.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("654 321")).toBeInTheDocument();
    expect(await screen.findByAltText("2FA 绑定二维码")).toBeInTheDocument();

    // 3) 纯离线二维码（文本 / Wi-Fi / 批量生码）
    await user.click(screen.getByRole("button", { name: "二维码" }));
    await user.type(
      await screen.findByPlaceholderText("输入要写进二维码的文字，输入后右侧实时预览"),
      "OxiHelm",
    );
    expect(await screen.findByAltText("离线二维码预览")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Wi-Fi" }));
    await user.type(screen.getByPlaceholderText("Wi-Fi 名称（SSID）"), "OxiOffice");
    expect(await screen.findByAltText("离线二维码预览")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "批量生码" }));
    expect(await screen.findByAltText("批量二维码 1")).toBeInTheDocument();

    // 4) 纯离线随机测试地址（切换国家并随机生成）
    await user.click(screen.getByRole("button", { name: "随机测试地址" }));
    expect(await screen.findByText("基本资料")).toBeInTheDocument();
    expect(screen.getByText("地址")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("选择国家或地区"), "jp");
    expect(await screen.findByText("都道府县")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "随机" }));
    expect(screen.getByText("邮编")).toBeInTheDocument();

    // 5) 网络检测（开始检测自动并行检测出口 + 多地诊断 + 网页测速）
    await user.click(screen.getByRole("button", { name: "网络检测" }));
    expect(screen.queryByRole("button", { name: "检测当前出口" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "开始检测" }));
    await waitFor(() => {
      expect(mocks.toolboxNetworkEgress).toHaveBeenCalled();
      expect(mocks.toolboxNetworkDiagnose).toHaveBeenCalled();
    });
    expect(await screen.findByText("1.2.3.4")).toBeInTheDocument();
    expect(screen.getByText("风控值 10")).toBeInTheDocument();
    expect(await screen.findByText(/目标主机与端口检测正常/)).toBeInTheDocument();
    expect(screen.getAllByText("18 ms").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("142 ms").length).toBeGreaterThanOrEqual(2);
    await user.click(screen.getByRole("button", { name: "网页测速" }));
    expect(await screen.findByText(/首字节 85 ms/)).toBeInTheDocument();
  });

  it("18. 工具箱全分类：开发、加密、转换器、Web 与图片视频核心工具闭环", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    const aside = screen.getByLabelText("工具箱目录");

    // 1) 开发分类
    await user.click(within(aside).getByRole("button", { name: "开发" }));
    await user.click(within(aside).getByRole("button", { name: "JSON 解析" }));
    await user.click(await screen.findByRole("button", { name: "格式化（2 空格）" }));
    expect((screen.getByLabelText("处理结果") as HTMLTextAreaElement).value).toContain('"OxiHelm"');

    await user.click(within(aside).getByRole("button", { name: "Git 备忘录" }));
    await user.type(await screen.findByPlaceholderText("搜索命令或说明..."), "rebase");
    expect(await screen.findByText("git rebase main")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Chmod 计算器" }));
    await user.click(await screen.findByRole("button", { name: "644" }));
    expect(await screen.findByText("rw-r--r--")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Cron 表达式解析器" }));
    expect(await screen.findByText("接下来 10 次触发时间")).toBeInTheDocument();
    expect(screen.getByText("#1")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Diff 差异对比" }));
    expect((await screen.findAllByText(/listen 443 ssl/)).length).toBeGreaterThanOrEqual(2);

    await user.click(within(aside).getByRole("button", { name: "URL 请求计时分析" }));
    await user.click(await screen.findByRole("button", { name: "分析耗时" }));
    await waitFor(() => expect(mocks.toolboxUrlTiming).toHaveBeenCalledWith("https://example.com"));
    expect(await screen.findByText("DNS 解析")).toBeInTheDocument();
    expect(screen.getByText("TTFB 首字节")).toBeInTheDocument();

    // 2) 加密分类：AES-GCM 加解密闭环与 RSA 密钥对生成
    await user.click(within(aside).getByRole("button", { name: "加密" }));
    await user.click(within(aside).getByRole("button", { name: "文本加解密 (AES)" }));
    await user.click(await screen.findByRole("button", { name: "加密 →" }));
    await waitFor(() => {
      expect((screen.getByLabelText("Base64 密文") as HTMLTextAreaElement).value.length).toBeGreaterThan(20);
    });
    const plainInput = screen.getByLabelText("AES 明文") as HTMLTextAreaElement;
    await user.clear(plainInput);
    await user.click(screen.getByRole("button", { name: "← 解密" }));
    await waitFor(() => expect(plainInput.value).toBe("敏感配置内容"));

    await user.click(within(aside).getByRole("button", { name: "RSA 密钥对生成" }));
    await user.click(await screen.findByRole("button", { name: "生成密钥对" }));
    await waitFor(
      () => {
        expect((screen.getByPlaceholderText("点击「生成密钥对」输出公钥...") as HTMLTextAreaElement).value).toContain(
          "BEGIN PUBLIC KEY",
        );
        expect((screen.getByPlaceholderText("点击「生成密钥对」输出私钥...") as HTMLTextAreaElement).value).toContain(
          "BEGIN PRIVATE KEY",
        );
      },
      { timeout: 10000 },
    );

    // 3) 转换器分类
    await user.click(within(aside).getByRole("button", { name: "转换器" }));
    await user.click(within(aside).getByRole("button", { name: "时间戳转换" }));
    expect(await screen.findByText("时间戳 → 日期时间")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Base64 字符串转换" }));
    await user.click(await screen.findByRole("button", { name: "编码 →" }));
    expect((screen.getByLabelText("Base64 结果文本") as HTMLTextAreaElement).value.length).toBeGreaterThan(5);

    await user.click(within(aside).getByRole("button", { name: "URL 编解码" }));
    await user.click(await screen.findByRole("button", { name: "编码 →" }));
    expect((screen.getByLabelText("URL 编码结果") as HTMLTextAreaElement).value).toContain("%3A%2F%2F");

    await user.click(within(aside).getByRole("button", { name: "HTML 转义" }));
    await user.click(await screen.findByRole("button", { name: "转义 →" }));
    expect((screen.getByLabelText("HTML 转义结果") as HTMLTextAreaElement).value).toContain("&lt;div");

    await user.click(within(aside).getByRole("button", { name: "Markdown 预览" }));
    expect(await screen.findByText("OxiHelm 工具箱")).toBeInTheDocument();
    expect(screen.getByText("粗体")).toBeInTheDocument();

    // 4) Web 分类
    await user.click(within(aside).getByRole("button", { name: "Web" }));
    await user.click(within(aside).getByRole("button", { name: "JWT 解析器" }));
    expect(await screen.findByText(/"alg": "HS256"/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "URL 解析器" }));
    expect(await screen.findByText(/Query 参数（/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "HTTP 状态码速查" }));
    await user.type(await screen.findByPlaceholderText("搜索状态码或说明..."), "404");
    expect(await screen.findByText("Not Found")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "MIME 类型速查" }));
    await user.type(await screen.findByPlaceholderText("搜索扩展名或 MIME..."), "wasm");
    expect(await screen.findByText("application/wasm")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "键盘 Keycode 信息" }));
    expect(await screen.findByText("按下键盘任意按键即可查看 Keycode 信息")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect((await screen.findAllByText("Enter")).length).toBeGreaterThanOrEqual(2);

    // 5) 图片和视频分类
    await user.click(within(aside).getByRole("button", { name: "图片和视频" }));
    await user.click(within(aside).getByRole("button", { name: "压缩图片" }));
    expect(await screen.findByText("点击选择图片，或拖到这里")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "去背景" }));
    expect(await screen.findByText(/边缘连通抠图/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Wi-Fi 二维码生成" }));
    await user.type(await screen.findByPlaceholderText("例如 MyWiFi"), "OxiHelm-5G");
    expect(await screen.findByAltText("Wi-Fi 二维码预览")).toBeInTheDocument();
  }, 15000);
});
