/**
 * SSH 终端当前工作目录（CWD）无侵入式解析器。
 *
 * 优先识别标准 OSC 7（`\x1b]7;file://host/path\x07` 或 ST 结尾），
 * 其次兜底识别常见 bash/zsh 提示符（如 `root@host:/var/www#`、`[user@host /etc]$`），
 * 用于实现「终端切换目录 -> SFTP 文件面板自动跟随」联动体验。
 */

const OSC7_REGEX = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// 清理常见 ANSI CSI / OSC / 单字节转义序列
const ANSI_STRIP_REGEX =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function normalizePosixPath(raw: string, homeDir?: string): string | null {
  let path = raw.trim();
  if (!path) return null;
  if (path === "~") {
    path = homeDir && homeDir.startsWith("/") ? homeDir : "/root";
  } else if (path.startsWith("~/")) {
    const base = (homeDir && homeDir.startsWith("/") ? homeDir : "/root").replace(/\/+$/, "");
    path = `${base}/${path.slice(2)}`;
  }
  if (!path.startsWith("/")) return null;
  // 折叠多余斜杠，但保留根路径 `/`
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) {
    path = path.replace(/\/+$/, "");
  }
  return path;
}

/**
 * 从单次 SSH 终端输出片段中提取最新工作目录（未能识别时返回 `null`）。
 */
export function extractTerminalCwd(chunk: string, homeDir?: string): string | null {
  if (!chunk) return null;

  // 1. 优先匹配标准 OSC 7 目录通告（取最后一个，支持一次输出多次 cd）
  let oscMatch: RegExpExecArray | null = null;
  let lastOscPath: string | null = null;
  OSC7_REGEX.lastIndex = 0;
  while ((oscMatch = OSC7_REGEX.exec(chunk)) !== null) {
    try {
      lastOscPath = decodeURIComponent(oscMatch[1]);
    } catch {
      lastOscPath = oscMatch[1];
    }
  }
  if (lastOscPath) {
    return normalizePosixPath(lastOscPath, homeDir);
  }

  // 2. 兜底匹配剥离 ANSI 色彩后的最后一条常见交互提示符
  const plain = chunk.replace(ANSI_STRIP_REGEX, "");
  const lines = plain
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  const tail = lines[lines.length - 1];

  // 形如 `root@iZwz9h:/var/www/html#` 或 `ubuntu@srv:~/app$`
  const colonPrompt = tail.match(
    /(?:^|[\s(])[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:(~(?:\/[^\s#$%>;]*)?|\/[^\s#$%>;]*)\s*[#$%]\s*$/,
  );
  if (colonPrompt?.[1]) {
    return normalizePosixPath(colonPrompt[1], homeDir);
  }

  // 形如 `[root@server /etc/nginx]#` 或 `[dev@host ~/work]$`
  const bracketPrompt = tail.match(
    /\[[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\s+(~(?:\/[^\s\]]*)?|\/[^\s\]]*)\]\s*[#$%]\s*$/,
  );
  if (bracketPrompt?.[1]) {
    return normalizePosixPath(bracketPrompt[1], homeDir);
  }

  return null;
}

/**
 * 根据登录用户名推断默认家目录（用于将提示符中的 `~` 展开为绝对路径）。
 */
export function inferDefaultHomeDir(username?: string | null): string {
  const user = (username ?? "").trim();
  if (!user || user === "root") return "/root";
  return `/home/${user}`;
}
