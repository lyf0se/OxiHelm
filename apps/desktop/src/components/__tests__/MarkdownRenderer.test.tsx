import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "../MarkdownRenderer";

describe("MarkdownRenderer", () => {
  it("正确渲染标题、粗体、列表、行内代码、表格与引用，不暴露裸露星号", () => {
    const sample = [
      "# 巡检结论",
      "",
      "当前工作区：**通用工作区**，环境级别：**Dev**。",
      "",
      "- **数据库**：执行 `SELECT * FROM users LIMIT 20;`",
      "- **缓存**：检查 `user_id` 键空间",
      "",
      "1. 先备份",
      "2. 再执行",
      "",
      "> 高危操作请务必确认",
      "",
      "| 项目 | 状态 |",
      "| :--- | :--- |",
      "| MySQL | 正常 |",
    ].join("\n");

    const { container } = render(<MarkdownRenderer content={sample} />);

    expect(screen.getByRole("heading", { level: 1, name: "巡检结论" })).toBeInTheDocument();
    expect(screen.getByText("通用工作区").tagName).toBe("STRONG");
    expect(screen.getByText("Dev").tagName).toBe("STRONG");
    expect(screen.getByText("数据库").tagName).toBe("STRONG");
    expect(screen.getByText("SELECT * FROM users LIMIT 20;").tagName).toBe("CODE");
    // user_id 中的下划线不应被误解析为斜体
    expect(screen.getByText("user_id").tagName).toBe("CODE");
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelectorAll("ol li")).toHaveLength(2);
    expect(container.querySelector("blockquote")).toHaveTextContent("高危操作请务必确认");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("MySQL")).toBeInTheDocument();
    expect(container.textContent).not.toContain("**");
  });

  it("支持流式未闭合代码块实时渲染与一键复制回调", () => {
    const onCopyCode = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const partial = "即将执行：\n```sql\nSELECT id FROM orders LIMIT 10;";
    const { container } = render(
      <MarkdownRenderer content={partial} streaming onCopyCode={onCopyCode} />,
    );

    expect(screen.getByText("sql")).toBeInTheDocument();
    expect(screen.getByText("SELECT id FROM orders LIMIT 10;").tagName).toBe("CODE");
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledWith("SELECT id FROM orders LIMIT 10;");
    expect(onCopyCode).toHaveBeenCalledWith("SELECT id FROM orders LIMIT 10;");
    expect(screen.getByText("已复制")).toBeInTheDocument();
  });

  it("拦截 javascript: 危险链接协议防止 XSS", () => {
    const { container } = render(
      <MarkdownRenderer content="点击 [危险](javascript:alert(1)) 与 [官网](https://github.com/lyf0se/OxiHelm)" />,
    );

    expect(screen.queryByRole("link", { name: "危险" })).not.toBeInTheDocument();
    expect(screen.getByText(/危险/)).toBeInTheDocument();
    const safeLink = screen.getByRole("link", { name: "官网" });
    expect(safeLink).toHaveAttribute("href", "https://github.com/lyf0se/OxiHelm");
    expect(safeLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(container.querySelector("a[href^='javascript']")).toBeNull();
  });

  it("将 chart-json 代码块渲染为可交互 SVG 图表并支持切换 JSON 源码视图", () => {
    const md = [
      "以下为各服务吞吐对比：",
      "```chart-json",
      JSON.stringify({
        type: "bar",
        title: "月度请求量",
        unit: "次",
        labels: ["API", "DB", "Cache"],
        values: [120, 260, 410],
      }),
      "```",
    ].join("\n");

    const { container } = render(<MarkdownRenderer content={md} />);
    expect(screen.getByTestId("markdown-chart-block")).toBeInTheDocument();
    expect(screen.getByText("月度请求量")).toBeInTheDocument();
    expect(container.querySelectorAll("svg rect")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    expect(screen.getByText(/"Cache"/)).toBeInTheDocument();
  });
});
