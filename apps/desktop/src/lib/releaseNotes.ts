/**
 * 应用内更新提示的 Release Notes 清洗与结构化提炼工具。
 *
 * GitHub Release 正文通常包含居中 HTML 标签、重复版本大标题、平台下载表格以及
 * 手动校验脚本，适合网页浏览但不适合桌面端更新卡片直接展示。
 * 本模块仅在应用内卡片渲染时进行清洗，不修改远端 Release 原始内容。
 */

export interface ParsedReleaseNotes {
  /** 从开头单行加粗摘要中提炼的亮点副标题（如存在）。 */
  tagline: string | null;
  /** 清洗后适合 `MarkdownRenderer` 渲染的精简更新说明正文。 */
  bodyMarkdown: string;
}

/** 转义正则特殊字符。 */
function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 判断文本行是否为 Markdown 独立水平分割线（--- / *** / ___）。 */
function isHorizontalRuleLine(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed);
}

/** 判断文本行是否为可忽略的独立 HTML 容器标签。 */
function isStandaloneHtmlLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    /^<\/?(?:div|p|section|center|span)\b[^>]*>$/i.test(trimmed) || /^<br\s*\/?>$/i.test(trimmed)
  );
}

/** 判断文本行是否为纯图片或徽章行。 */
function isPureBadgeOrImageLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    /^!\[[^\]]*\]\([^)]+\)$/.test(trimmed) ||
    /^\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)$/.test(trimmed) ||
    /^<img\b[^>]*\/?>$/i.test(trimmed)
  );
}

/** 判断标题是否属于仅面向 GitHub 网页浏览的下载/安装/校验章节。 */
function isGithubWebOnlyHeading(title: string): boolean {
  return /平台支持|下载说明|下载与安装|安装说明|校验|资产清单|Checksums|Downloads|Assets|Installation|Full Changelog/i.test(
    title,
  );
}

/** 判断 Release 标题是否仅重复了版本号（避免与「发现新版本 vX.Y.Z」徽章并排冗余）。 */
export function isRedundantReleaseName(releaseName: string, latestVersion: string): boolean {
  const cleanName = releaseName.trim().toLowerCase().replace(/\s+/g, " ");
  const cleanVersion = latestVersion.trim().replace(/^v/i, "").toLowerCase();
  if (!cleanName || !cleanVersion) {
    return false;
  }
  const escapedVersion = escapeRegExp(cleanVersion);
  const pattern = new RegExp(
    `^(?:oxihelm(?:\\s*[（(]锈舵[）)])?\\s*)?v?${escapedVersion}$`,
    "i",
  );
  return pattern.test(cleanName);
}

/** 去除行数组首尾的空行与独立分隔线。 */
function trimBlankAndRules(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start].trim() === "" || isHorizontalRuleLine(lines[start]))) {
    start += 1;
  }
  while (end > start && (lines[end - 1].trim() === "" || isHorizontalRuleLine(lines[end - 1]))) {
    end -= 1;
  }
  return lines.slice(start, end);
}

/** 将 GitHub Release Markdown 正文清洗为适合应用内更新卡片展示的结构化内容。 */
export function parseReleaseNotesForApp(raw: string, latestVersion: string): ParsedReleaseNotes {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  if (!normalized.trim()) {
    return { tagline: null, bodyMarkdown: "" };
  }

  const sourceLines = normalized.split("\n");
  const cleanVersion = latestVersion.trim().replace(/^v/i, "").toLowerCase();
  const kept: string[] = [];

  let inCodeFence = false;
  let skipHeadingLevel: number | null = null;
  let skipChecksumState: "none" | "await_fence" | "in_fence" | "after_fence" = "none";
  let hasContentBefore = false;

  for (const line of sourceLines) {
    const trimmed = line.trim();
    const isFenceMarker = /^```/.test(trimmed);

    // 跳过独立的「**校验下载文件完整性...**」及其紧随的代码块与 SHA256SUMS.txt 说明行
    if (skipChecksumState !== "none") {
      if (skipChecksumState === "await_fence") {
        if (trimmed === "") {
          continue;
        }
        if (isFenceMarker) {
          skipChecksumState = "in_fence";
          continue;
        }
        skipChecksumState = "none";
      } else if (skipChecksumState === "in_fence") {
        if (isFenceMarker) {
          skipChecksumState = "after_fence";
        }
        continue;
      } else if (skipChecksumState === "after_fence") {
        if (trimmed === "" || /SHA256SUMS\.txt/i.test(trimmed)) {
          continue;
        }
        skipChecksumState = "none";
      }
    }

    if (isFenceMarker) {
      inCodeFence = !inCodeFence;
      if (skipHeadingLevel === null) {
        kept.push(line);
        hasContentBefore = true;
      }
      continue;
    }

    if (inCodeFence) {
      if (skipHeadingLevel === null) {
        kept.push(line);
      }
      continue;
    }

    // 识别标题行：处理网页专属章节跳过与开头冗余 H1 剔除
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();

      if (skipHeadingLevel !== null) {
        if (level <= skipHeadingLevel) {
          skipHeadingLevel = null;
        } else {
          continue;
        }
      }

      if (isGithubWebOnlyHeading(title)) {
        skipHeadingLevel = level;
        continue;
      }

      if (
        !hasContentBefore &&
        level === 1 &&
        (isRedundantReleaseName(title, latestVersion) ||
          (cleanVersion !== "" && title.toLowerCase().includes(cleanVersion)) ||
          /oxihelm/i.test(title))
      ) {
        continue;
      }

      kept.push(line);
      hasContentBefore = true;
      continue;
    }

    if (skipHeadingLevel !== null) {
      continue;
    }

    // 跳过独立 HTML 容器标签及纯徽章/图片行
    if (isStandaloneHtmlLine(trimmed) || isPureBadgeOrImageLine(trimmed)) {
      continue;
    }

    // 跳过独立出现的手动校验说明及其代码块
    if (/^\*\*校验下载文件完整性/.test(trimmed)) {
      skipChecksumState = "await_fence";
      continue;
    }

    if (trimmed !== "" && !isHorizontalRuleLine(trimmed)) {
      hasContentBefore = true;
    }
    kept.push(line);
  }

  let bodyLines = trimBlankAndRules(kept);
  let tagline: string | null = null;

  // 若首行为简短的单段加粗摘要，提炼到卡片头部副标题区域
  if (bodyLines.length > 0) {
    const firstTrimmed = bodyLines[0].trim();
    const boldMatch = firstTrimmed.match(/^\*\*([^*]+?)\*\*$/);
    if (boldMatch && boldMatch[1].trim().length > 0 && boldMatch[1].trim().length <= 120) {
      tagline = boldMatch[1].trim();
      bodyLines = trimBlankAndRules(bodyLines.slice(1));
    }
  }

  // 移除标题前紧邻的多余分隔线以及连续分隔线，保持卡片阅读节奏紧凑清爽
  const compactLines: string[] = [];
  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i];
    if (isHorizontalRuleLine(line)) {
      // 向后查找首个非空行；若紧接标题或已达末尾或前一行已是分隔线，则省略该分隔线
      let nextIdx = i + 1;
      while (nextIdx < bodyLines.length && bodyLines[nextIdx].trim() === "") {
        nextIdx += 1;
      }
      const nextIsHeading =
        nextIdx < bodyLines.length && /^#{1,4}\s+/.test(bodyLines[nextIdx].trim());
      const prevIdx = compactLines.length - 1;
      const prevNonEmpty = (() => {
        for (let j = prevIdx; j >= 0; j -= 1) {
          if (compactLines[j].trim() !== "") return compactLines[j];
        }
        return null;
      })();
      if (nextIdx >= bodyLines.length || nextIsHeading || (prevNonEmpty && isHorizontalRuleLine(prevNonEmpty))) {
        continue;
      }
    }
    compactLines.push(line);
  }

  const bodyMarkdown = trimBlankAndRules(compactLines)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!tagline && !bodyMarkdown) {
    const fallback = normalized
      .replace(/<[^>]+>/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { tagline: null, bodyMarkdown: fallback };
  }

  return { tagline, bodyMarkdown };
}
