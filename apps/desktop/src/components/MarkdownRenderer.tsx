import { memo, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { MarkdownChartBlock, parseChartJsonSpec } from "./MarkdownChartBlock";

interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
  onCopyCode?: (code: string) => void;
}

type BlockNode =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "code"; lang: string; code: string; closed: boolean }
  | { type: "blockquote"; lines: string[] }
  | { type: "hr" }
  | { type: "list"; ordered: boolean; items: ListItemNode[] }
  | { type: "table"; headers: string[]; rows: string[][] };

interface ListItemNode {
  indent: number;
  text: string;
}

/** 校验链接协议，仅允许 http/https，彻底拦截 javascript:/data: 等危险协议。 */
function isSafeExternalHref(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 判断文本行是否为水平分割线（--- / *** / ___）。 */
function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed);
}

/** 判断文本行是否为 GFM 表格分隔行（例如 | :--- | :---: | ---: |）。 */
function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

/** 将 GFM 表格行按未转义的竖线拆分为单元格数组。 */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let buf = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      buf += "|";
      i++;
    } else if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  cells.push(buf.trim());
  return cells;
}

/** 解析单行有序/无序列表项（保留缩进空格数用于嵌套层次渲染）。 */
function parseListLine(
  line: string,
): { ordered: boolean; indent: number; text: string } | null {
  const unordered = line.match(/^(\s*)[-*+]\s+(.*)$/);
  if (unordered) {
    return {
      ordered: false,
      indent: unordered[1].replace(/\t/g, "  ").length,
      text: unordered[2],
    };
  }
  const ordered = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
  if (ordered) {
    return {
      ordered: true,
      indent: ordered[1].replace(/\t/g, "  ").length,
      text: ordered[2],
    };
  }
  return null;
}

/** 判断某行是否开启新的块级元素（用于结束普通段落聚合）。 */
function startsSpecialBlock(lines: string[], index: number): boolean {
  const line = lines[index];
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("```")) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (trimmed.startsWith(">")) return true;
  if (parseListLine(line) !== null) return true;
  if (
    index + 1 < lines.length &&
    trimmed.includes("|") &&
    isTableSeparatorLine(lines[index + 1])
  ) {
    return true;
  }
  return false;
}

/** 将 Markdown 文本解析为安全的块级 AST，容忍流式输出中未闭合的围栏代码块。 */
function parseBlocks(markdown: string): BlockNode[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块（支持流式阶段尚未闭合的实时预览）
    const fenceOpen = trimmed.match(/^```([^\s`]*)/);
    if (fenceOpen) {
      const lang = fenceOpen[1] ?? "";
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        if (lines[i].trim().startsWith("```")) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({
        type: "code",
        lang,
        code: codeLines.join("\n"),
        closed,
      });
      continue;
    }

    // 标题 # ~ ######
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2],
      });
      i++;
      continue;
    }

    // 水平分割线
    if (isHorizontalRule(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // GFM 表格
    if (
      i + 1 < lines.length &&
      trimmed.includes("|") &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        const cells = splitTableRow(rowLine);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // 引用块 > ...
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // 有序 / 无序列表（支持缩进嵌套）
    const firstItem = parseListLine(line);
    if (firstItem) {
      const ordered = firstItem.ordered;
      const items: ListItemNode[] = [
        { indent: firstItem.indent, text: firstItem.text },
      ];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) {
          // 跳过列表项间单个空行以保持连续列表语义
          const peek = i + 1 < lines.length ? parseListLine(lines[i + 1]) : null;
          if (peek && peek.ordered === ordered) {
            i++;
            continue;
          }
          break;
        }
        const parsedItem = parseListLine(nextLine);
        if (parsedItem) {
          if (parsedItem.ordered !== ordered && parsedItem.indent === firstItem.indent) {
            break;
          }
          items.push({ indent: parsedItem.indent, text: parsedItem.text });
          i++;
          continue;
        }
        // 紧跟在列表项之后的非空续行并入上一项
        if (!startsSpecialBlock(lines, i)) {
          items[items.length - 1].text += `\n${nextLine.trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // 普通段落
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !startsSpecialBlock(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", lines: paraLines });
  }

  return blocks;
}

/** 渲染行内 Markdown 语法（行内代码、链接、粗斜体、加粗、斜体、删除线），零 innerHTML 注入。 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let seq = 0;

  while (cursor < text.length) {
    const rest = text.slice(cursor);

    // 1. 行内代码 `...`
    if (rest.startsWith("`")) {
      const end = rest.indexOf("`", 1);
      if (end > 1) {
        const codeText = rest.slice(1, end);
        nodes.push(
          <code
            key={`${keyPrefix}-c-${seq++}`}
            className="rounded border border-slate-800 bg-code px-1 py-0.5 font-mono text-[11px] text-accent"
          >
            {codeText}
          </code>,
        );
        cursor += end + 1;
        continue;
      }
    }

    // 2. 链接 [label](url)（仅放行 http/https）
    const linkMatch = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
    if (linkMatch) {
      const [full, label, href] = linkMatch;
      if (isSafeExternalHref(href)) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${seq++}`}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-accent underline decoration-accent/40 underline-offset-2 transition hover:decoration-accent"
          >
            {renderInline(label, `${keyPrefix}-al-${seq}`)}
          </a>,
        );
      } else {
        nodes.push(label);
      }
      cursor += full.length;
      continue;
    }

    // 3. 粗斜体 ***...***
    if (rest.startsWith("***")) {
      const end = rest.indexOf("***", 3);
      if (end > 3) {
        const inner = rest.slice(3, end);
        nodes.push(
          <strong key={`${keyPrefix}-bi-${seq++}`} className="font-semibold text-slate-100">
            <em className="italic">{renderInline(inner, `${keyPrefix}-bii-${seq}`)}</em>
          </strong>,
        );
        cursor += end + 3;
        continue;
      }
    }

    // 4. 加粗 **...** 或 __...__
    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const end = rest.indexOf(marker, 2);
      if (end > 2) {
        const inner = rest.slice(2, end);
        if (inner.trim().length > 0) {
          nodes.push(
            <strong key={`${keyPrefix}-b-${seq++}`} className="font-semibold text-slate-100">
              {renderInline(inner, `${keyPrefix}-bi-${seq}`)}
            </strong>,
          );
          cursor += end + 2;
          continue;
        }
      }
    }

    // 5. 删除线 ~~...~~
    if (rest.startsWith("~~")) {
      const end = rest.indexOf("~~", 2);
      if (end > 2) {
        const inner = rest.slice(2, end);
        nodes.push(
          <del key={`${keyPrefix}-d-${seq++}`} className="text-slate-400 line-through">
            {renderInline(inner, `${keyPrefix}-di-${seq}`)}
          </del>,
        );
        cursor += end + 2;
        continue;
      }
    }

    // 6. 斜体 *...*（避免对标识符内部下划线如 user_id 误触发）
    if (rest.startsWith("*") && !rest.startsWith("* ")) {
      const end = rest.indexOf("*", 1);
      if (end > 1) {
        const inner = rest.slice(1, end);
        if (inner.trim().length > 0 && !inner.startsWith(" ") && !inner.endsWith(" ")) {
          nodes.push(
            <em key={`${keyPrefix}-i-${seq++}`} className="italic">
              {renderInline(inner, `${keyPrefix}-ii-${seq}`)}
            </em>,
          );
          cursor += end + 1;
          continue;
        }
      }
    }

    // 普通文本聚合至下一个潜在语法起始符
    const nextSpecial = rest.slice(1).search(/[`[*~_]/);
    if (nextSpecial === -1) {
      nodes.push(rest);
      break;
    }
    const takeLen = nextSpecial + 1;
    nodes.push(rest.slice(0, takeLen));
    cursor += takeLen;
  }

  return nodes;
}

function CodeFenceBlock({
  lang,
  code,
  onCopy,
}: {
  lang: string;
  code: string;
  onCopy?: (code: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    onCopy?.(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-1.5 overflow-hidden rounded-xl border border-slate-800 bg-code">
      <div className="flex items-center justify-between border-b border-slate-800 bg-elevated/60 px-2.5 py-1">
        <span className="font-mono text-[10px] font-medium uppercase tracking-wide text-slate-400">
          {lang || "text"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:bg-elevated hover:text-slate-100"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-400">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="max-h-80 overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/** 渲染带多行换行的行内文本片段。 */
function renderLinesWithBreaks(lines: string[], keyPrefix: string): ReactNode[] {
  const result: ReactNode[] = [];
  lines.forEach((ln, idx) => {
    if (idx > 0) result.push(<br key={`${keyPrefix}-br-${idx}`} />);
    result.push(...renderInline(ln, `${keyPrefix}-l-${idx}`));
  });
  return result;
}

/**
 * 零依赖安全 Markdown 渲染器（纯 React AST，杜绝 dangerouslySetInnerHTML）。
 * 原生支持流式未闭合代码块实时渲染、亮暗多主题语义色及一键复制代码。
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming = false,
  onCopyCode,
}: MarkdownRendererProps) {
  const blocks = parseBlocks(content);
  const cursorNode = streaming ? (
    <span
      aria-hidden="true"
      className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-accent align-middle"
    />
  ) : null;

  return (
    <div className="space-y-2 break-words text-xs leading-relaxed text-slate-200">
      {blocks.map((block, bIdx) => {
        const isLast = bIdx === blocks.length - 1;
        const tailCursor = isLast ? cursorNode : null;

        if (block.type === "heading") {
          const inline = renderInline(block.text, `h-${bIdx}`);
          if (block.level === 1) {
            return (
              <h1 key={bIdx} className="pt-1 text-base font-bold text-slate-100">
                {inline}
                {tailCursor}
              </h1>
            );
          }
          if (block.level === 2) {
            return (
              <h2 key={bIdx} className="pt-1 text-sm font-bold text-slate-100">
                {inline}
                {tailCursor}
              </h2>
            );
          }
          if (block.level === 3) {
            return (
              <h3 key={bIdx} className="pt-0.5 text-[13px] font-semibold text-slate-100">
                {inline}
                {tailCursor}
              </h3>
            );
          }
          return (
            <h4 key={bIdx} className="text-xs font-semibold text-slate-100">
              {inline}
              {tailCursor}
            </h4>
          );
        }

        if (block.type === "code") {
          const lowerLang = block.lang.trim().toLowerCase();
          if (block.closed && (lowerLang === "chart-json" || lowerLang === "chart")) {
            const chartSpec = parseChartJsonSpec(block.code);
            if (chartSpec) {
              return (
                <div key={bIdx}>
                  <MarkdownChartBlock spec={chartSpec} rawJson={block.code} />
                  {tailCursor}
                </div>
              );
            }
          }
          return (
            <div key={bIdx}>
              <CodeFenceBlock lang={block.lang} code={block.code} onCopy={onCopyCode} />
              {tailCursor}
            </div>
          );
        }

        if (block.type === "hr") {
          return (
            <div key={bIdx}>
              <hr className="my-2 border-slate-800" />
              {tailCursor}
            </div>
          );
        }

        if (block.type === "blockquote") {
          return (
            <blockquote
              key={bIdx}
              className="border-l-2 border-accent bg-elevated/40 px-3 py-1.5 text-slate-300"
            >
              {renderLinesWithBreaks(block.lines, `bq-${bIdx}`)}
              {tailCursor}
            </blockquote>
          );
        }

        if (block.type === "table") {
          return (
            <div key={bIdx}>
              <div className="my-1.5 overflow-x-auto rounded-lg border border-slate-800">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead className="bg-elevated/70 text-slate-100">
                    <tr>
                      {block.headers.map((head, hIdx) => (
                        <th
                          key={hIdx}
                          className="border-b border-slate-800 px-2.5 py-1.5 font-semibold"
                        >
                          {renderInline(head, `th-${bIdx}-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx} className="border-b border-slate-800/70 last:border-b-0">
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-2.5 py-1.5 text-slate-200">
                            {renderInline(cell, `td-${bIdx}-${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {tailCursor}
            </div>
          );
        }

        if (block.type === "list") {
          const baseIndent = block.items[0]?.indent ?? 0;
          const ListTag = block.ordered ? "ol" : "ul";
          const listCls = block.ordered
            ? "ml-4 list-decimal space-y-1 pl-1"
            : "ml-4 list-disc space-y-1 pl-1";
          return (
            <ListTag key={bIdx} className={listCls}>
              {block.items.map((item, idx) => {
                const depth = Math.min(3, Math.max(0, Math.floor((item.indent - baseIndent) / 2)));
                const isLastItem = isLast && idx === block.items.length - 1;
                return (
                  <li
                    key={idx}
                    style={depth > 0 ? { marginLeft: `${depth * 14}px` } : undefined}
                    className="marker:text-slate-500"
                  >
                    {renderLinesWithBreaks(item.text.split("\n"), `li-${bIdx}-${idx}`)}
                    {isLastItem ? cursorNode : null}
                  </li>
                );
              })}
            </ListTag>
          );
        }

        return (
          <p key={bIdx} className="leading-relaxed">
            {renderLinesWithBreaks(block.lines, `p-${bIdx}`)}
            {tailCursor}
          </p>
        );
      })}
      {blocks.length === 0 && cursorNode}
    </div>
  );
});
