import { useEffect, useMemo, useRef, useState } from "react";
import {
  Clock,
  Copy,
  FileCode2,
  GitBranch,
  Globe2,
  Play,
  PlugZap,
  Regex,
  Search,
  Send,
  Shield,
  Trash2,
  Upload,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import {
  computeBrowserHashes,
  computeLineDiff,
  parseCronExpression,
} from "../../lib/toolboxUtils";
import type { UrlTimingResult } from "../../types/oxihelm";

interface NotifyProps {
  onNotify: (msg: string) => void;
}

async function copyHelper(text: string, label: string, onNotify: (msg: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    onNotify(`已复制${label}`);
  } catch {
    onNotify("复制失败，请手动选中复制");
  }
}

function sortJsonKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortJsonKeys);
  if (val !== null && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = sortJsonKeys((val as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return val;
}

// ===========================================================================
// 1. JSON 解析与格式化
// ===========================================================================

export function JsonParserPanel({ onNotify }: NotifyProps) {
  const [input, setInput] = useState(
    '{\n  "name": "OxiHelm",\n  "version": "0.1.0",\n  "features": ["MySQL", "Redis", "SSH", "Software"]\n}',
  );
  const [output, setOutput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const run = (op: "format" | "minify" | "sort" | "escape" | "unescape") => {
    setError(null);
    try {
      if (op === "format") {
        setOutput(JSON.stringify(JSON.parse(input), null, 2));
      } else if (op === "minify") {
        setOutput(JSON.stringify(JSON.parse(input)));
      } else if (op === "sort") {
        setOutput(JSON.stringify(sortJsonKeys(JSON.parse(input)), null, 2));
      } else if (op === "escape") {
        setOutput(JSON.stringify(input));
      } else {
        const parsed = JSON.parse(input);
        setOutput(typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">JSON 解析与格式化</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          支持 2 空格格式化、压缩、按键排序、转义与去转义，全程纯本地处理。
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => run("format")}
          className="rounded-lg bg-accent px-3.5 py-1.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
        >
          格式化（2 空格）
        </button>
        <button
          type="button"
          onClick={() => run("minify")}
          className="rounded-lg border border-slate-700 bg-surface px-3.5 py-1.5 text-sm font-medium text-slate-200 hover:bg-elevated"
        >
          压缩
        </button>
        <button
          type="button"
          onClick={() => run("sort")}
          className="rounded-lg border border-slate-700 bg-surface px-3.5 py-1.5 text-sm font-medium text-slate-200 hover:bg-elevated"
        >
          按键排序
        </button>
        <button
          type="button"
          onClick={() => run("escape")}
          className="rounded-lg border border-slate-700 bg-surface px-3.5 py-1.5 text-sm font-medium text-slate-200 hover:bg-elevated"
        >
          转义
        </button>
        <button
          type="button"
          onClick={() => run("unescape")}
          className="rounded-lg border border-slate-700 bg-surface px-3.5 py-1.5 text-sm font-medium text-slate-200 hover:bg-elevated"
        >
          去转义
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          JSON 解析错误：{error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">JSON 输入</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{input.length} 字符</span>
              <button
                type="button"
                onClick={() => void copyHelper(input, " JSON 输入", onNotify)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-xs text-slate-300 hover:border-accent-border"
              >
                <Copy className="h-3 w-3" />
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="JSON 输入"
            rows={14}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>

        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">处理结果</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{output.length} 字符</span>
              <button
                type="button"
                disabled={!output}
                onClick={() => void copyHelper(output, "处理结果", onNotify)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-xs text-slate-300 hover:border-accent-border disabled:opacity-45"
              >
                <Copy className="h-3 w-3" />
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="处理结果"
            readOnly
            rows={14}
            value={output}
            placeholder="选择上方操作后，结果将显示在这里"
            className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none"
          />
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 2. Git 常用命令备忘录
// ===========================================================================

const GIT_COMMANDS: { group: string; cmd: string; desc: string }[] = [
  { group: "基础操作", cmd: "git init", desc: "初始化本地 Git 仓库" },
  { group: "基础操作", cmd: "git clone <url>", desc: "克隆远程仓库到本地" },
  { group: "基础操作", cmd: "git status -sb", desc: "简洁查看工作区与暂存区状态" },
  { group: "基础操作", cmd: "git add -A", desc: "将所有新增、修改和删除加入暂存区" },
  { group: "基础操作", cmd: 'git commit -m "<msg>"', desc: "提交暂存区更改" },
  { group: "基础操作", cmd: "git commit --amend --no-edit", desc: "将暂存区修改追加到上一次提交" },
  { group: "分支管理", cmd: "git branch -a", desc: "查看所有本地与远程分支" },
  { group: "分支管理", cmd: "git switch -c <branch>", desc: "创建并切换到新分支" },
  { group: "分支管理", cmd: "git merge --no-ff <branch>", desc: "保留合并记录地合并目标分支" },
  { group: "分支管理", cmd: "git rebase main", desc: "将当前分支变基到 main 最新提交" },
  { group: "分支管理", cmd: "git cherry-pick <commit>", desc: "摘取指定提交应用到当前分支" },
  { group: "分支管理", cmd: "git branch -D <branch>", desc: "强制删除本地分支" },
  { group: "撤销与回滚", cmd: "git restore <file>", desc: "丢弃工作区文件修改" },
  { group: "撤销与回滚", cmd: "git restore --staged <file>", desc: "将文件移出暂存区（保留修改）" },
  { group: "撤销与回滚", cmd: "git reset --soft HEAD~1", desc: "撤销最近一次提交，保留更改在暂存区" },
  { group: "撤销与回滚", cmd: "git reset --hard HEAD~1", desc: "彻底回退到上一个提交（丢弃未提交修改）" },
  { group: "撤销与回滚", cmd: "git revert <commit>", desc: "生成反向提交以安全撤销历史提交" },
  { group: "暂存与日志", cmd: 'git stash push -m "<name>"', desc: "临时保存当前未提交的修改" },
  { group: "暂存与日志", cmd: "git stash pop", desc: "恢复最近一次暂存并删除记录" },
  { group: "暂存与日志", cmd: "git log --oneline --graph -n 20", desc: "图形化查看最近 20 条提交历史" },
  { group: "暂存与日志", cmd: "git reflog -n 20", desc: "查看 HEAD 移动记录（救回误删提交）" },
  { group: "远程同步", cmd: "git fetch --prune", desc: "拉取远程更新并清理已删除的远程分支引用" },
  { group: "远程同步", cmd: "git pull --rebase", desc: "拉取远程更新并以变基方式整合" },
  { group: "远程同步", cmd: "git push -u origin <branch>", desc: "首次推送新分支并建立跟踪关系" },
  { group: "远程同步", cmd: "git push --force-with-lease", desc: "安全强推（避免覆盖他人新提交）" },
];

export function GitCheatsheetPanel({ onNotify }: NotifyProps) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return GIT_COMMANDS.filter(
      (item) =>
        !q ||
        item.group.toLowerCase().includes(q) ||
        item.cmd.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q),
    );
  }, [query]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <GitBranch className="h-6 w-6 text-accent" />
          Git 常用命令备忘录
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">点击任意命令即可复制到剪贴板，支持按分类或关键字检索。</p>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索命令或说明..."
          className="w-full rounded-xl border border-slate-700 bg-surface py-2 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
        />
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
        <div className="divide-y divide-slate-800/70">
          {filtered.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-slate-500">未找到匹配的 Git 命令</div>
          ) : (
            filtered.map((item) => (
              <button
                key={item.cmd}
                type="button"
                onClick={() => void copyHelper(item.cmd, " Git 命令", onNotify)}
                className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left text-sm transition hover:bg-elevated/50"
              >
                <span className="w-20 shrink-0 rounded-md border border-slate-800 bg-panel px-2 py-0.5 text-center text-xs text-slate-400">
                  {item.group}
                </span>
                <code className="min-w-56 flex-1 font-mono font-semibold text-accent">{item.cmd}</code>
                <span className="text-slate-400">{item.desc}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 3. 正则表达式备忘录（支持一键带入「正则测试」）
// ===========================================================================

const REGEX_CHEATSHEET: { group: string; label: string; pattern: string; sample?: string }[] = [
  { group: "常用校验", label: "手机号（中国大陆）", pattern: "^1[3-9]\\d{9}$", sample: "13800138000" },
  { group: "常用校验", label: "电子邮箱", pattern: "^[\\w.-]+@[\\w.-]+\\.[a-zA-Z]{2,}$", sample: "dev@oxihelm.local" },
  { group: "常用校验", label: "URL 链接", pattern: "https?:\\/\\/[\\w.-]+(?:\\.[\\w.-]+)+[\\w\\-._~:/?#[\\]@!$&'()*+,;=.]*", sample: "https://example.com/docs?a=1" },
  { group: "常用校验", label: "IPv4 地址", pattern: "(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)", sample: "192.168.1.10" },
  { group: "常用校验", label: "中文字符", pattern: "[\\u4e00-\\u9fa5]+", sample: "OxiHelm 锈舵 本地工作台" },
  { group: "常用校验", label: "强密码（8位+大小写数字）", pattern: "^(?=.*[a-z])(?=.*[A-Z])(?=.*\\d).{8,}$", sample: "OxiHelm2026" },
  { group: "常用校验", label: "日期 YYYY-MM-DD", pattern: "\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])", sample: "2026-12-21" },
  { group: "常用校验", label: "十六进制颜色", pattern: "#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})", sample: "#07C160 与 #fff" },
  { group: "语法速查", label: "数字 / 非数字", pattern: "\\d / \\D" },
  { group: "语法速查", label: "单词字符 / 空白字符", pattern: "\\w / \\s" },
  { group: "语法速查", label: "非贪婪匹配", pattern: ".*? / .+?" },
  { group: "语法速查", label: "正向 / 负向先行断言", pattern: "(?=abc) / (?!abc)" },
  { group: "语法速查", label: "命名捕获组", pattern: "(?<name>pattern)" },
];

export function RegexCheatsheetPanel({
  onNotify,
  onTryRegex,
}: NotifyProps & { onTryRegex: (pattern: string, sample: string) => void }) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return REGEX_CHEATSHEET.filter(
      (item) =>
        !q ||
        item.group.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        item.pattern.toLowerCase().includes(q),
    );
  }, [query]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Regex className="h-6 w-6 text-accent" />
          正则表达式备忘录
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">常用正则规则与语法速查，支持一键复制或带入正则测试。</p>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索规则..."
          className="w-full rounded-xl border border-slate-700 bg-surface py-2 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
        />
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface divide-y divide-slate-800/70">
        {filtered.map((item) => (
          <div key={item.label} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
            <span className="w-20 shrink-0 rounded-md border border-slate-800 bg-panel px-2 py-0.5 text-center text-xs text-slate-400">
              {item.group}
            </span>
            <span className="w-44 shrink-0 font-medium text-slate-200">{item.label}</span>
            <code className="min-w-40 flex-1 break-all font-mono text-accent">{item.pattern}</code>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void copyHelper(item.pattern, "正则表达式", onNotify)}
                className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:border-accent-border"
              >
                复制
              </button>
              {item.sample && (
                <button
                  type="button"
                  onClick={() => onTryRegex(item.pattern, item.sample ?? "")}
                  className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg hover:bg-accent-hover"
                >
                  去测试
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
// 4. 正则表达式测试（含捕获分组与替换模板）
// ===========================================================================

const REGEX_PRESETS: { label: string; pattern: string; sample: string }[] = [
  {
    label: "邮箱(分组)",
    pattern: "([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})",
    sample: "联系我们：admin@oxihelm.local 或 support@example.org 获取帮助。",
  },
  { label: "IPv4", pattern: "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b", sample: "节点：127.0.0.1、10.0.8.12、192.168.1.99" },
  { label: "URL", pattern: "https?:\\/\\/[^\\s]+", sample: "文档 https://example.com/docs 与 http://localhost:3000" },
  { label: "UUID", pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", sample: "id=550e8400-e29b-41d4-a716-446655440000" },
  { label: "手机号", pattern: "1[3-9]\\d{9}", sample: "测试号码：13800138000，备用 18612345678" },
  { label: "中文", pattern: "[\\u4e00-\\u9fa5]+", sample: "OxiHelm 锈舵 本地安全工作台 v1" },
];

export function RegexTesterPanel({
  onNotify,
  initialPattern,
  initialSample,
}: NotifyProps & { initialPattern?: string; initialSample?: string }) {
  const [pattern, setPattern] = useState(
    initialPattern ?? "([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})",
  );
  const [flags, setFlags] = useState("g");
  const [text, setText] = useState(
    initialSample ?? "联系我们：admin@oxihelm.local 或 support@example.org 获取帮助。",
  );
  const [replaceTpl, setReplaceTpl] = useState("[$1 at $2]");

  useEffect(() => {
    if (initialPattern !== undefined) setPattern(initialPattern);
    if (initialSample !== undefined) setText(initialSample);
  }, [initialPattern, initialSample]);

  const evalRes = useMemo(() => {
    if (!pattern) return { matches: [] as RegExpExecArray[], replaced: text, error: null as string | null };
    try {
      const safeFlags = flags.includes("g") ? flags : `${flags}g`;
      const re = new RegExp(pattern, safeFlags);
      const matches: RegExpExecArray[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        matches.push(m);
        if (m[0].length === 0) re.lastIndex += 1;
        if (matches.length >= 100) break;
      }
      const replaced = text.replace(new RegExp(pattern, safeFlags), replaceTpl);
      return { matches, replaced, error: null };
    } catch (err) {
      return {
        matches: [] as RegExpExecArray[],
        replaced: text,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [pattern, flags, text, replaceTpl]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-100">正则表达式测试</h2>
          <p className="mt-0.5 text-sm text-slate-500">支持 flags、捕获分组展开与实时替换模板预览。</p>
        </div>
        <span className="rounded-full border border-accent-border bg-accent-soft px-3 py-1 text-sm font-semibold text-accent">
          匹配 {evalRes.matches.length} 处
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {REGEX_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => {
              setPattern(p.pattern);
              setText(p.sample);
            }}
            className="rounded-full border border-slate-800 bg-surface px-3 py-1 text-xs text-slate-300 hover:border-accent-border hover:text-accent"
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder="输入正则表达式..."
            className="min-w-60 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
          <input
            type="text"
            value={flags}
            onChange={(e) => setFlags(e.target.value)}
            placeholder="flags (gim)"
            className="w-24 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>

        {evalRes.error && (
          <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-sm text-red-500">
            语法错误：{evalRes.error}
          </div>
        )}

        <textarea
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="输入待测试文本..."
          className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />

        <div className="space-y-2">
          <div className="text-sm font-bold text-slate-200">匹配结果</div>
          {evalRes.matches.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 px-4 py-5 text-center text-sm text-slate-500">
              未命中任何匹配
            </div>
          ) : (
            <div className="space-y-2">
              {evalRes.matches.map((m, idx) => (
                <div
                  key={`${idx}-${m.index}`}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-panel px-3 py-2 text-sm"
                >
                  <span className="font-mono text-xs text-slate-500">
                    #{idx + 1} @{m.index}
                  </span>
                  <code className="font-mono font-semibold text-accent">{m[0]}</code>
                  {m.length > 1 && (
                    <span className="font-mono text-xs text-slate-400">
                      分组: {m.slice(1).map((g) => g ?? "∅").join(" | ")}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 border-t border-slate-800 pt-3">
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={replaceTpl}
              onChange={(e) => setReplaceTpl(e.target.value)}
              placeholder="替换模板（如 $1）"
              className="min-w-48 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={() => void copyHelper(evalRes.replaced, "替换结果", onNotify)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-200 hover:bg-elevated"
            >
              <Copy className="h-3.5 w-3.5" />
              复制替换结果
            </button>
          </div>
          <pre className="whitespace-pre-wrap break-all rounded-xl border border-slate-800 bg-code p-3 font-mono text-sm text-slate-200">
            {evalRes.replaced}
          </pre>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 5. URL 请求计时分析（Rust 后端零 CORS 限制）
// ===========================================================================

export function UrlTimingPanel() {
  const [url, setUrl] = useState("https://example.com");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<UrlTimingResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const analyze = async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("请输入要分析的 URL");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await oxiBridge.toolboxUrlTiming(trimmed);
      setResult(res);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const stages = result
    ? [
        { label: "DNS 解析", ms: result.dnsMs, color: "bg-sky-500" },
        { label: "TCP 建连", ms: result.tcpMs ?? 0, color: "bg-indigo-500" },
        { label: "TTFB 首字节", ms: result.ttfbMs, color: "bg-emerald-500" },
        { label: "响应下载", ms: result.downloadMs, color: "bg-amber-500" },
      ]
    : [];
  const maxStage = Math.max(1, ...stages.map((s) => s.ms));

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Globe2 className="h-6 w-6 text-accent" />
          URL 请求计时分析
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">
          由 Rust 后端直连探测（无浏览器 CORS 限制），仅在你点击「分析耗时」时发起请求。
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void analyze()}
          placeholder="https://example.com"
          className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />
        <button
          type="button"
          disabled={loading}
          onClick={() => void analyze()}
          className="rounded-xl bg-accent px-5 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          {loading ? "分析中..." : "分析耗时"}
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-500">
          {error}
        </div>
      )}

      {result && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-800 bg-surface p-3.5">
              <div className="text-xs text-slate-500">状态码 / 协议</div>
              <div className="mt-1 font-mono text-base font-bold text-slate-100">
                {result.status} · {result.httpVersion}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-surface p-3.5">
              <div className="text-xs text-slate-500">总耗时</div>
              <div className="mt-1 font-mono text-base font-bold text-slate-100">{result.totalMs} ms</div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-surface p-3.5">
              <div className="text-xs text-slate-500">响应体积</div>
              <div className="mt-1 font-mono text-base font-bold text-slate-100">
                {(result.sizeBytes / 1024).toFixed(1)} KB
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-surface p-3.5">
              <div className="text-xs text-slate-500">解析 IP</div>
              <div className="mt-1 truncate font-mono text-sm font-semibold text-slate-200" title={result.resolvedIps.join(", ")}>
                {result.resolvedIps[0] ?? "—"}
              </div>
            </div>
          </div>

          <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
            <div className="text-sm font-bold text-slate-100">分阶段耗时瀑布图</div>
            {stages.map((s) => (
              <div key={s.label} className="flex items-center gap-3 text-sm">
                <span className="w-24 shrink-0 text-slate-400">{s.label}</span>
                <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-elevated">
                  <div
                    className={`h-full rounded-full ${s.color}`}
                    style={{ width: `${Math.max(4, Math.round((s.ms / maxStage) * 100))}%` }}
                  />
                </div>
                <span className="w-16 shrink-0 text-right font-mono text-slate-200">{s.ms} ms</span>
              </div>
            ))}
            <div className="text-xs text-slate-500">{result.message}</div>
          </div>

          {result.headers.length > 0 && (
            <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
              <div className="border-b border-slate-800 px-4 py-2.5 text-sm font-bold text-slate-100">
                关键响应头（{result.headers.length}）
              </div>
              <div className="divide-y divide-slate-800/60 text-sm">
                {result.headers.map((h) => (
                  <div key={h.key} className="flex gap-3 px-4 py-2">
                    <span className="w-44 shrink-0 truncate font-mono text-slate-400">{h.key}</span>
                    <span className="min-w-0 flex-1 break-all font-mono text-slate-200">{h.value}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 6. 文件信息与多算法校验值
// ===========================================================================

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function FileInfoPanel({ onNotify }: NotifyProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [meta, setMeta] = useState<{
    name: string;
    size: number;
    mime: string;
    ext: string;
    modified: string;
  } | null>(null);
  const [hashes, setHashes] = useState<{
    sha1: string;
    sha256: string;
    sha384: string;
    sha512: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const inspectFile = async (file: File) => {
    setBusy(true);
    try {
      const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase() : "(无)";
      setMeta({
        name: file.name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        ext,
        modified: new Date(file.lastModified).toLocaleString(),
      });
      const buf = new Uint8Array(await file.arrayBuffer());
      const res = await computeBrowserHashes(buf);
      setHashes(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <FileCode2 className="h-6 w-6 text-accent" />
          文件信息与校验值
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">本地读取文件元信息并计算 SHA-1 / SHA-256 / SHA-384 / SHA-512，绝不上传。</p>
      </div>

      <input
        ref={inputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void inspectFile(f);
        }}
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (f) void inspectFile(f);
        }}
        className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface px-6 py-10 text-sm text-slate-400 transition hover:border-accent hover:text-slate-200"
      >
        <Upload className="h-7 w-7 text-accent/80" />
        <span>{busy ? "正在计算校验值..." : "点击选择本地文件查看元信息与 SHA-256 / SHA-1"}</span>
      </button>

      {meta && (
        <div className="grid grid-cols-1 gap-3 rounded-2xl border border-slate-800 bg-surface p-5 text-sm sm:grid-cols-2">
          <div>
            <span className="text-slate-500">文件名：</span>
            <span className="font-mono font-semibold text-slate-100">{meta.name}</span>
          </div>
          <div>
            <span className="text-slate-500">大小：</span>
            <span className="font-mono font-semibold text-slate-100">
              {formatBytes(meta.size)} ({meta.size} B)
            </span>
          </div>
          <div>
            <span className="text-slate-500">MIME 类型：</span>
            <span className="font-mono text-slate-200">{meta.mime}</span>
          </div>
          <div>
            <span className="text-slate-500">扩展名 / 修改时间：</span>
            <span className="font-mono text-slate-200">
              {meta.ext} · {meta.modified}
            </span>
          </div>
        </div>
      )}

      {hashes && (
        <div className="space-y-2.5 rounded-2xl border border-slate-800 bg-surface p-5">
          {(
            [
              ["SHA-1", hashes.sha1],
              ["SHA-256", hashes.sha256],
              ["SHA-384", hashes.sha384],
              ["SHA-512", hashes.sha512],
            ] as const
          ).map(([label, val]) => (
            <div key={label} className="space-y-1">
              <div className="flex items-center justify-between text-sm">
                <span className="font-bold text-slate-300">{label}</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(val, ` ${label}`, onNotify)}
                  className="text-xs text-slate-400 hover:text-accent"
                >
                  复制
                </button>
              </div>
              <div className="break-all rounded-lg border border-slate-800 bg-code px-3 py-2 font-mono text-xs text-slate-200">
                {val}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 7. Linux Chmod 权限计算器
// ===========================================================================

const CHMOD_PRESETS = ["755", "644", "777", "600", "700"];

export function ChmodCalculatorPanel({ onNotify }: NotifyProps) {
  const [bits, setBits] = useState([
    [true, true, true], // owner rwx
    [true, false, true], // group r-x
    [true, false, true], // public r-x
  ]);

  const octal = bits
    .map(([r, w, x]) => (r ? 4 : 0) + (w ? 2 : 0) + (x ? 1 : 0))
    .join("");
  const symbolic = bits
    .map(([r, w, x]) => `${r ? "r" : "-"}${w ? "w" : "-"}${x ? "x" : "-"}`)
    .join("");

  const applyOctal = (val: string) => {
    const clean = val.replace(/[^0-7]/g, "").slice(0, 3);
    if (clean.length !== 3) return;
    setBits(
      clean.split("").map((ch) => {
        const n = Number(ch);
        return [Boolean(n & 4), Boolean(n & 2), Boolean(n & 1)];
      }),
    );
  };

  const toggle = (row: number, col: number) => {
    setBits((prev) => prev.map((r, ri) => (ri === row ? r.map((v, ci) => (ci === col ? !v : v)) : r)));
  };

  const roles = ["所有者 (Owner)", "所属组 (Group)", "其他人 (Public)"];
  const perms = ["读取 (Read / 4)", "写入 (Write / 2)", "执行 (Execute / 1)"];

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Shield className="h-6 w-6 text-accent" />
          Linux Chmod 权限计算器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">勾选权限或选择预设值，实时换算八进制与符号权限串。</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {CHMOD_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => applyOctal(p)}
            className={`rounded-lg border px-3.5 py-1.5 font-mono text-sm font-semibold transition ${
              octal === p
                ? "border-accent-border bg-accent-soft text-accent"
                : "border-slate-700 bg-surface text-slate-200 hover:bg-elevated"
            }`}
          >
            {p}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {roles.map((role, ri) => (
          <div key={role} className="space-y-2.5 rounded-2xl border border-slate-800 bg-surface p-4">
            <div className="text-sm font-bold text-slate-200">{role}</div>
            {perms.map((perm, ci) => (
              <label key={perm} className="flex cursor-pointer items-center gap-2 text-sm text-slate-300">
                <input
                  type="checkbox"
                  checked={bits[ri][ci]}
                  onChange={() => toggle(ri, ci)}
                  className="h-4 w-4 accent-accent"
                />
                <span>{perm}</span>
              </label>
            ))}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="text-xs text-slate-500">八进制权限</div>
          <input
            type="text"
            aria-label="八进制权限"
            value={octal}
            onChange={(e) => applyOctal(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-xl font-bold text-slate-100 outline-none focus:border-accent"
          />
        </div>
        <div className="rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="text-xs text-slate-500">符号表示</div>
          <div className="mt-2 font-mono text-xl font-bold text-accent">{symbolic}</div>
        </div>
        <button
          type="button"
          onClick={() => void copyHelper(`chmod ${octal} file`, " chmod 命令", onNotify)}
          className="rounded-2xl border border-slate-800 bg-surface p-4 text-left transition hover:border-accent-border"
        >
          <div className="text-xs text-slate-500">示例命令（点击复制）</div>
          <div className="mt-2 font-mono text-base font-bold text-slate-100">chmod {octal} file</div>
        </button>
      </div>
    </div>
  );
}

// ===========================================================================
// 8. Cron 表达式解析器
// ===========================================================================

const CRON_PRESETS: { label: string; expr: string }[] = [
  { label: "每分钟", expr: "* * * * *" },
  { label: "每 15 分钟", expr: "*/15 * * * *" },
  { label: "每小时整点", expr: "0 * * * *" },
  { label: "每天凌晨 2 点", expr: "0 2 * * *" },
  { label: "每周一 9 点", expr: "0 9 * * 1" },
  { label: "每月 1 号 0 点", expr: "0 0 1 * *" },
];

export function CronParserPanel() {
  const [expr, setExpr] = useState("*/15 * * * *");

  const parsed = useMemo(() => {
    try {
      return { data: parseCronExpression(expr, 10), error: null as string | null };
    } catch (err) {
      return { data: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [expr]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Clock className="h-6 w-6 text-accent" />
          Cron 表达式解析器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">离线解析标准 5 段表达式（分 时 日 月 周）并预览接下来 10 次触发时间。</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {CRON_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => setExpr(p.expr)}
            className="rounded-lg border border-slate-700 bg-surface px-3 py-1.5 text-sm text-slate-200 hover:border-accent-border hover:text-accent"
          >
            {p.label}
          </button>
        ))}
      </div>

      <input
        type="text"
        value={expr}
        onChange={(e) => setExpr(e.target.value)}
        placeholder="分 时 日 月 周，如 */15 * * * *"
        className="w-full rounded-xl border border-slate-700 bg-surface px-4 py-2.5 font-mono text-sm font-semibold text-slate-100 outline-none focus:border-accent"
      />

      {parsed.error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-500">
          {parsed.error}
        </div>
      )}

      {parsed.data && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-800 bg-panel px-4 py-2.5 text-sm text-slate-300">
            字段拆解：
            {parsed.data.fields.map((f) => `${f.label}(${f.raw})`).join(" · ")}
          </div>

          <div className="rounded-2xl border border-slate-800 bg-surface p-5">
            <div className="mb-3 text-sm font-bold text-slate-100">接下来 10 次触发时间</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {parsed.data.nextRuns.map((dt, idx) => (
                <div
                  key={`${idx}-${dt.getTime()}`}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-panel px-3 py-2 text-sm"
                >
                  <span className="font-mono text-slate-500">#{idx + 1}</span>
                  <span className="font-mono font-semibold text-slate-100">
                    {dt.toLocaleString("zh-CN", { hour12: false })}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 9. Diff 文本差异对比
// ===========================================================================

const SAMPLE_DIFF_OLD = `server {\n  listen 80;\n  server_name example.com;\n  root /var/www/old;\n}`;
const SAMPLE_DIFF_NEW = `server {\n  listen 443 ssl;\n  server_name example.com;\n  root /var/www/new;\n  gzip on;\n}`;

export function DiffViewerPanel() {
  const [left, setLeft] = useState(SAMPLE_DIFF_OLD);
  const [right, setRight] = useState(SAMPLE_DIFF_NEW);
  const [ignoreSpace, setIgnoreSpace] = useState(false);
  const [onlyDiff, setOnlyDiff] = useState(false);

  const summary = useMemo(
    () => computeLineDiff(left, right, ignoreSpace),
    [left, right, ignoreSpace],
  );

  const visibleRows = onlyDiff ? summary.rows.filter((r) => r.type !== "equal") : summary.rows;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-100">Diff 文本差异对比</h2>
          <p className="mt-0.5 text-sm text-slate-500">纯本地 LCS 行级对比，适合核对 Nginx、YAML 与配置文件变更。</p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <span className="font-mono font-semibold text-emerald-500">+{summary.added}</span>
          <span className="font-mono font-semibold text-rose-500">-{summary.removed}</span>
          <label className="flex cursor-pointer items-center gap-1 text-slate-300">
            <input
              type="checkbox"
              checked={ignoreSpace}
              onChange={(e) => setIgnoreSpace(e.target.checked)}
              className="accent-accent"
            />
            忽略行尾空白
          </label>
          <label className="flex cursor-pointer items-center gap-1 text-slate-300">
            <input
              type="checkbox"
              checked={onlyDiff}
              onChange={(e) => setOnlyDiff(e.target.checked)}
              className="accent-accent"
            />
            仅看差异
          </label>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <textarea
          rows={7}
          value={left}
          onChange={(e) => setLeft(e.target.value)}
          placeholder="原始文本..."
          className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />
        <textarea
          rows={7}
          value={right}
          onChange={(e) => setRight(e.target.value)}
          placeholder="目标文本..."
          className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface font-mono text-sm">
        {visibleRows.length === 0 ? (
          <div className="px-4 py-8 text-center text-slate-500">两段文本完全一致</div>
        ) : (
          <div className="divide-y divide-slate-800/40">
            {visibleRows.map((row, idx) => (
              <div
                key={`${idx}-${row.oldLine ?? "n"}-${row.newLine ?? "n"}`}
                className={`flex items-start gap-3 px-3 py-1 ${
                  row.type === "add"
                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    : row.type === "remove"
                      ? "bg-rose-500/12 text-rose-700 dark:text-rose-300"
                      : "text-slate-300"
                }`}
              >
                <span className="w-8 shrink-0 text-right opacity-55">{row.oldLine ?? ""}</span>
                <span className="w-8 shrink-0 text-right opacity-55">{row.newLine ?? ""}</span>
                <span className="w-4 shrink-0 font-bold">
                  {row.type === "add" ? "+" : row.type === "remove" ? "-" : " "}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{row.text}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ===========================================================================
// 10. WebSocket / SSE 调试
// ===========================================================================

interface StreamLog {
  id: number;
  time: string;
  dir: "in" | "out" | "sys";
  text: string;
}

export function WsSsePanel() {
  const [proto, setProto] = useState<"ws" | "sse">("ws");
  const [url, setUrl] = useState("wss://echo.websocket.events");
  const [connected, setConnected] = useState(false);
  const [payload, setPayload] = useState('{"ping": "oxihelm"}');
  const [logs, setLogs] = useState<StreamLog[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const seqRef = useRef(1);

  const pushLog = (dir: StreamLog["dir"], text: string) => {
    setLogs((prev) => [
      { id: seqRef.current++, time: new Date().toLocaleTimeString(), dir, text },
      ...prev.slice(0, 199),
    ]);
  };

  const disconnect = () => {
    wsRef.current?.close();
    wsRef.current = null;
    esRef.current?.close();
    esRef.current = null;
    setConnected(false);
  };

  useEffect(() => {
    return () => {
      wsRef.current?.close();
      esRef.current?.close();
    };
  }, []);

  const connect = () => {
    disconnect();
    const target = url.trim();
    if (!target) return;
    if (proto === "ws") {
      try {
        const ws = new WebSocket(target);
        wsRef.current = ws;
        ws.onopen = () => {
          setConnected(true);
          pushLog("sys", `已连接 WebSocket：${target}`);
        };
        ws.onmessage = (e) => pushLog("in", String(e.data));
        ws.onerror = () => pushLog("sys", "WebSocket 连接出现错误");
        ws.onclose = () => {
          setConnected(false);
          pushLog("sys", "WebSocket 连接已关闭");
        };
      } catch (err) {
        pushLog("sys", `连接失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      try {
        const es = new EventSource(target);
        esRef.current = es;
        es.onopen = () => {
          setConnected(true);
          pushLog("sys", `已连接 SSE：${target}`);
        };
        es.onmessage = (e) => pushLog("in", String(e.data));
        es.onerror = () => {
          setConnected(false);
          pushLog("sys", "SSE 连接中断或出错");
        };
      } catch (err) {
        pushLog("sys", `连接失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const sendMsg = () => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      pushLog("sys", "请先建立 WebSocket 连接");
      return;
    }
    wsRef.current.send(payload);
    pushLog("out", payload);
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <PlugZap className="h-6 w-6 text-accent" />
          WebSocket / SSE 调试
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">支持长连接实时收发消息与 SSE 服务端事件流监听（仅手动连接）。</p>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm text-slate-200">
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="radio"
            name="ws-sse-proto"
            checked={proto === "ws"}
            onChange={() => {
              disconnect();
              setProto("ws");
              setUrl("wss://echo.websocket.events");
            }}
          />
          WebSocket
        </label>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="radio"
            name="ws-sse-proto"
            checked={proto === "sse"}
            onChange={() => {
              disconnect();
              setProto("sse");
              setUrl("https://example.com/events");
            }}
          />
          SSE
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="wss://... 或 https://.../events"
          className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => (connected ? disconnect() : connect())}
          className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold ${
            connected ? "bg-rose-600 text-white hover:bg-rose-500" : "bg-accent text-accent-fg hover:bg-accent-hover"
          }`}
        >
          <Play className="h-3.5 w-3.5" />
          {connected ? "断开" : "连接"}
        </button>
        <button
          type="button"
          onClick={() => setLogs([])}
          className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-surface px-3 py-2 text-sm text-slate-300 hover:bg-elevated"
        >
          <Trash2 className="h-3.5 w-3.5" />
          清空
        </button>
      </div>

      {proto === "ws" && (
        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            placeholder="输入发送消息..."
            className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-panel px-3.5 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={sendMsg}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-4 py-2 text-sm font-medium text-slate-200 hover:bg-elevated"
          >
            <Send className="h-3.5 w-3.5" />
            发送
          </button>
        </div>
      )}

      <div className="min-h-56 space-y-1.5 rounded-2xl border border-slate-800 bg-surface p-4 font-mono text-sm">
        {logs.length === 0 ? (
          <div className="py-12 text-center text-slate-500">连接后将在此显示实时收发消息</div>
        ) : (
          logs.map((l) => (
            <div key={l.id} className="flex gap-2 rounded-lg bg-panel px-3 py-1.5">
              <span className="shrink-0 text-slate-500">[{l.time}]</span>
              <span
                className={`shrink-0 font-bold ${
                  l.dir === "in" ? "text-emerald-500" : l.dir === "out" ? "text-sky-500" : "text-amber-500"
                }`}
              >
                {l.dir === "in" ? "← 收到" : l.dir === "out" ? "→ 发送" : "• 系统"}
              </span>
              <span className="min-w-0 flex-1 break-all text-slate-200">{l.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
