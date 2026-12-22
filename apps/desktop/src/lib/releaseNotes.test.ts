import { describe, expect, it } from "vitest";
import { isRedundantReleaseName, parseReleaseNotesForApp } from "./releaseNotes";

const REAL_V011_RELEASE_NOTES = [
  '<div align="center">',
  "",
  "# OxiHelm（锈舵）v0.1.1",
  "",
  "**AI 助手流式 Markdown 渲染 · 建议卡片智能匹配执行 · 多行 Redis 与 L0 免弹窗优化**",
  "",
  "</div>",
  "",
  "本版本聚焦日常高频交互与安全风控准确性打磨，修复多项体验细节并进一步加固跨平台发布流水线。",
  "",
  "---",
  "",
  "### 核心更新亮点",
  "",
  "- **AI 助手 SSE 流式输出与零依赖安全 Markdown 渲染**",
  "  - 端到端接入 OpenAI 兼容 `stream: true` SSE 流式吐字（`ai_chat_stream`）。",
  "- **多行 Redis 命令引擎与精准三级风控**",
  "  - **L0 只读安全操作默认免弹窗直跑**。",
  "",
  "---",
  "",
  "### 平台支持与下载说明",
  "",
  "| 平台 | 支持状态 | 推荐文件 |",
  "| :--- | :--- | :--- |",
  "| **Windows x64** | 完整实机验证版 | `OxiHelm_0.1.1_x64-setup.exe` |",
  "",
  "> **说明**：macOS Apple Silicon 产物正在等待构建。",
  "",
  "**校验下载文件完整性（PowerShell）：**",
  "",
  "```powershell",
  "Get-FileHash .\\OxiHelm_0.1.1_x64-setup.exe -Algorithm SHA256",
  "```",
  "",
  "与本页 `SHA256SUMS.txt` 对应行比对一致即可放心安装。",
].join("\r\n");

describe("releaseNotes", () => {
  it("能够识别并过滤与徽章重复的 Release 标题", () => {
    expect(isRedundantReleaseName("OxiHelm v0.1.1", "0.1.1")).toBe(true);
    expect(isRedundantReleaseName("v0.1.1", "0.1.1")).toBe(true);
    expect(isRedundantReleaseName("0.1.1", "v0.1.1")).toBe(true);
    expect(isRedundantReleaseName("OxiHelm（锈舵）v0.1.1", "0.1.1")).toBe(true);
    expect(isRedundantReleaseName("OxiHelm v0.2.0 极光版", "0.2.0")).toBe(false);
    expect(isRedundantReleaseName("安全修复补丁", "0.2.0")).toBe(false);
  });

  it("能够将真实 v0.1.1 GitHub Release 正文清洗为应用内更新摘要", () => {
    const parsed = parseReleaseNotesForApp(REAL_V011_RELEASE_NOTES, "0.1.1");

    expect(parsed.tagline).toBe(
      "AI 助手流式 Markdown 渲染 · 建议卡片智能匹配执行 · 多行 Redis 与 L0 免弹窗优化",
    );
    expect(parsed.bodyMarkdown).toContain("本版本聚焦日常高频交互与安全风控准确性打磨");
    expect(parsed.bodyMarkdown).toContain("### 核心更新亮点");
    expect(parsed.bodyMarkdown).toContain("AI 助手 SSE 流式输出与零依赖安全 Markdown 渲染");
    expect(parsed.bodyMarkdown).toContain("L0 只读安全操作默认免弹窗直跑");

    // 网页专用标签、重复大标题、下载表格和手动校验脚本不应出现
    expect(parsed.bodyMarkdown).not.toContain("<div");
    expect(parsed.bodyMarkdown).not.toContain("</div>");
    expect(parsed.bodyMarkdown).not.toContain("# OxiHelm");
    expect(parsed.bodyMarkdown).not.toContain("平台支持与下载说明");
    expect(parsed.bodyMarkdown).not.toContain("Get-FileHash");
    expect(parsed.bodyMarkdown).not.toContain("SHA256SUMS.txt");
    expect(parsed.bodyMarkdown).not.toContain("---");
  });

  it("保留普通简短更新说明且不误剔除正文", () => {
    const raw = "- 修复终端重连偶发空白问题\n- 优化浅色主题对比度";
    const parsed = parseReleaseNotesForApp(raw, "0.2.0");

    expect(parsed.tagline).toBeNull();
    expect(parsed.bodyMarkdown).toBe(raw);
  });

  it("当正文仅为独立校验脚本时不会丢失全部内容或异常报错", () => {
    const raw = "<!-- comment -->\n<div align=\"center\">\n优化连接稳定性\n</div>";
    const parsed = parseReleaseNotesForApp(raw, "0.2.0");

    expect(parsed.tagline).toBeNull();
    expect(parsed.bodyMarkdown).toBe("优化连接稳定性");
  });
});
