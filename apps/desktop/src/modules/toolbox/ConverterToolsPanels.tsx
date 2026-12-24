import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Clock, Copy, Download, FileText, Upload } from "lucide-react";
import { parseMarkdownBlocks } from "../../lib/toolboxUtils";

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

function utf8ToBase64(text: string, urlSafe: boolean): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);
  return urlSafe ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : b64;
}

function base64ToUtf8(b64: string, urlSafe: boolean): string {
  let clean = b64.trim();
  if (urlSafe) {
    clean = clean.replace(/-/g, "+").replace(/_/g, "/");
    while (clean.length % 4 !== 0) clean += "=";
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ===========================================================================
// 1. 时间戳转换
// ===========================================================================

export function TimestampPanel({
  onNotify,
  isActive = true,
}: NotifyProps & { isActive?: boolean }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [unixInput, setUnixInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  const [dateInput, setDateInput] = useState(() => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  });

  // 仅面板处于激活状态时刷新实时时钟，切离页面自动暂停定时器节约资源
  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  const nowSec = Math.floor(nowMs / 1000);
  const parsedDate = useMemo(() => {
    const raw = unixInput.trim();
    if (!raw) return null;
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    const ms = raw.length >= 13 ? num : num * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [unixInput]);

  const parsedMs = useMemo(() => {
    const raw = dateInput.trim();
    if (!raw) return null;
    const d = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }, [dateInput]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Clock className="h-6 w-6 text-accent" />
          时间戳转换
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">支持 10 位秒与 13 位毫秒自动识别，点击当前时间即可复制。</p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => void copyHelper(String(nowSec), "当前 Unix 秒", onNotify)}
          className="rounded-2xl border border-slate-800 bg-surface p-4 text-left transition hover:border-accent-border"
        >
          <div className="text-xs text-slate-500">当前 Unix 秒（点击复制）</div>
          <div className="mt-1 font-mono text-xl font-bold text-accent">{nowSec}</div>
        </button>
        <button
          type="button"
          onClick={() => void copyHelper(String(nowMs), "当前 Unix 毫秒", onNotify)}
          className="rounded-2xl border border-slate-800 bg-surface p-4 text-left transition hover:border-accent-border"
        >
          <div className="text-xs text-slate-500">当前 Unix 毫秒（点击复制）</div>
          <div className="mt-1 font-mono text-xl font-bold text-slate-100">{nowMs}</div>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 text-sm">
          <div className="font-bold text-slate-100">时间戳 → 日期时间</div>
          <input
            type="text"
            value={unixInput}
            onChange={(e) => setUnixInput(e.target.value)}
            placeholder="输入 10 位秒或 13 位毫秒..."
            className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
          />
          {parsedDate ? (
            <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-3 font-mono">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">本地时间</span>
                <span className="text-slate-100">{parsedDate.toLocaleString("zh-CN", { hour12: false })}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">ISO 8601</span>
                <span className="text-slate-100">{parsedDate.toISOString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">UTC</span>
                <span className="text-slate-100">{parsedDate.toUTCString()}</span>
              </div>
            </div>
          ) : (
            <div className="text-rose-500">请输入合法的时间戳数字</div>
          )}
        </div>

        <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 text-sm">
          <div className="font-bold text-slate-100">日期时间 → 时间戳</div>
          <input
            type="text"
            value={dateInput}
            onChange={(e) => setDateInput(e.target.value)}
            placeholder="YYYY-MM-DD HH:mm:ss"
            className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
          />
          {parsedMs !== null ? (
            <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-3 font-mono">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">秒 (s)</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(String(Math.floor(parsedMs / 1000)), "秒时间戳", onNotify)}
                  className="font-semibold text-accent hover:underline"
                >
                  {Math.floor(parsedMs / 1000)}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">毫秒 (ms)</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(String(parsedMs), "毫秒时间戳", onNotify)}
                  className="font-semibold text-slate-100 hover:text-accent"
                >
                  {parsedMs}
                </button>
              </div>
            </div>
          ) : (
            <div className="text-rose-500">请输入合法的日期时间格式</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 2. Base64 字符串转换
// ===========================================================================

export function Base64TextPanel({ onNotify }: NotifyProps) {
  const [raw, setRaw] = useState("Hello OxiHelm 你好！");
  const [b64, setB64] = useState("");
  const [urlSafe, setUrlSafe] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const encode = () => {
    setError(null);
    try {
      setB64(utf8ToBase64(raw, urlSafe));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const decode = () => {
    setError(null);
    try {
      setRaw(base64ToUtf8(b64, urlSafe));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">Base64 字符串编解码</h2>
        <p className="mt-0.5 text-sm text-slate-500">完整支持 UTF-8 中文及 URL-Safe 无填充变体。</p>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button
          type="button"
          onClick={encode}
          className="rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover"
        >
          编码 →
        </button>
        <button
          type="button"
          onClick={decode}
          className="rounded-lg border border-slate-700 bg-surface px-4 py-1.5 font-medium text-slate-200 hover:bg-elevated"
        >
          ← 解码
        </button>
        <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
          <input type="checkbox" checked={urlSafe} onChange={(e) => setUrlSafe(e.target.checked)} className="accent-accent" />
          URL-Safe 模式
        </label>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          转换失败：{error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">原始文本</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{raw.length} 字符</span>
              <button type="button" onClick={() => void copyHelper(raw, "原始文本", onNotify)} className="text-xs hover:text-accent">
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="Base64 原始文本"
            rows={10}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">Base64 文本</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{b64.length} 字符</span>
              <button
                type="button"
                disabled={!b64}
                onClick={() => void copyHelper(b64, " Base64 文本", onNotify)}
                className="text-xs hover:text-accent disabled:opacity-45"
              >
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="Base64 结果文本"
            rows={10}
            value={b64}
            onChange={(e) => setB64(e.target.value)}
            placeholder="输入 Base64 文本"
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 3. Base64 文件转换
// ===========================================================================

export function Base64FilePanel({ onNotify }: NotifyProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dataUrl, setDataUrl] = useState("");
  const [fileName, setFileName] = useState("");
  const [isImage, setIsImage] = useState(false);

  const handleFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      setFileName(file.name);
      setIsImage(file.type.startsWith("image/"));
      setDataUrl(String(reader.result ?? ""));
    };
    reader.readAsDataURL(file);
  };

  const downloadFromDataUrl = () => {
    if (!dataUrl.startsWith("data:")) {
      onNotify("请先填入合法的 data:... DataURL");
      return;
    }
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = fileName || "decoded-file";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const rawBase64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">Base64 文件转换</h2>
        <p className="mt-0.5 text-sm text-slate-500">本地文件与 DataURL / Base64 双向互转，绝不上传服务器。</p>
      </div>

      <input
        ref={inputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
        }}
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (f) handleFile(f);
        }}
        className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface px-6 py-8 text-sm text-slate-400 hover:border-accent hover:text-slate-200"
      >
        <Upload className="h-6 w-6 text-accent/80" />
        <span>点击选择任意文件转换为 Base64 DataURL（或拖入此处）</span>
      </button>

      {isImage && dataUrl && (
        <div className="flex items-center gap-4 rounded-xl border border-slate-800 bg-surface p-3">
          <img src={dataUrl} alt="文件预览" className="h-16 w-16 rounded-lg border border-slate-800 object-contain bg-white" />
          <div className="text-sm text-slate-300">
            <div className="font-semibold">{fileName}</div>
            <div className="text-slate-500">DataURL 长度：{dataUrl.length} 字符</div>
          </div>
        </div>
      )}

      <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="font-bold text-slate-200">DataURL 结果</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!dataUrl}
              onClick={() => void copyHelper(dataUrl, " DataURL", onNotify)}
              className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 disabled:opacity-45"
            >
              复制 DataURL
            </button>
            <button
              type="button"
              disabled={!rawBase64}
              onClick={() => void copyHelper(rawBase64, "纯 Base64", onNotify)}
              className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 disabled:opacity-45"
            >
              复制纯 Base64
            </button>
            <button
              type="button"
              disabled={!dataUrl.startsWith("data:")}
              onClick={downloadFromDataUrl}
              className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-45"
            >
              <Download className="h-3 w-3" />
              还原下载
            </button>
          </div>
        </div>
        <textarea
          rows={9}
          value={dataUrl}
          onChange={(e) => setDataUrl(e.target.value)}
          placeholder="DataURL 结果..."
          className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
        />
      </div>
    </div>
  );
}

// ===========================================================================
// 4. URL 编解码
// ===========================================================================

export function UrlCodecPanel({ onNotify }: NotifyProps) {
  const [raw, setRaw] = useState("https://example.com/search?q=你好世界&tag=dev");
  const [encoded, setEncoded] = useState("");
  const [mode, setMode] = useState<"component" | "uri">("component");
  const [error, setError] = useState<string | null>(null);

  const encode = () => {
    setError(null);
    setEncoded(mode === "component" ? encodeURIComponent(raw) : encodeURI(raw));
  };

  const decode = () => {
    setError(null);
    try {
      setRaw(mode === "component" ? decodeURIComponent(encoded) : decodeURI(encoded));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">URL 编解码</h2>
        <p className="mt-0.5 text-sm text-slate-500">支持 encodeURIComponent（参数级）与 encodeURI（完整地址级）切换。</p>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button
          type="button"
          onClick={encode}
          className="rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover"
        >
          编码 →
        </button>
        <button
          type="button"
          onClick={decode}
          className="rounded-lg border border-slate-700 bg-surface px-4 py-1.5 font-medium text-slate-200 hover:bg-elevated"
        >
          ← 解码
        </button>
        <select
          aria-label="URL 编码模式"
          value={mode}
          onChange={(e) => setMode(e.target.value as "component" | "uri")}
          className="rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 text-slate-200 outline-none"
        >
          <option value="component">encodeURIComponent（编码参数）</option>
          <option value="uri">encodeURI（保留协议与路径符号）</option>
        </select>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          解码失败：{error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">原始 URL</span>
            <button type="button" onClick={() => void copyHelper(raw, "原始 URL", onNotify)} className="text-xs text-slate-400 hover:text-accent">
              复制
            </button>
          </div>
          <textarea
            aria-label="原始 URL"
            rows={9}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">编码结果</span>
            <button
              type="button"
              disabled={!encoded}
              onClick={() => void copyHelper(encoded, "编码结果", onNotify)}
              className="text-xs text-slate-400 hover:text-accent disabled:opacity-45"
            >
              复制
            </button>
          </div>
          <textarea
            aria-label="URL 编码结果"
            rows={9}
            value={encoded}
            onChange={(e) => setEncoded(e.target.value)}
            placeholder="输入编码结果"
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 5. HTML 实体转义
// ===========================================================================

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function unescapeHtmlText(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function HtmlEscapePanel({ onNotify }: NotifyProps) {
  const [src, setSrc] = useState('<div class="card">Hello & "OxiHelm"</div>');
  const [esc, setEsc] = useState("");

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">HTML 实体转义</h2>
        <p className="mt-0.5 text-sm text-slate-500">双向转换 HTML 特殊字符与安全实体。</p>
      </div>

      <div className="flex flex-wrap gap-2 text-sm">
        <button
          type="button"
          onClick={() => setEsc(escapeHtmlText(src))}
          className="rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover"
        >
          转义 →
        </button>
        <button
          type="button"
          onClick={() => setSrc(unescapeHtmlText(esc))}
          className="rounded-lg border border-slate-700 bg-surface px-4 py-1.5 font-medium text-slate-200 hover:bg-elevated"
        >
          ← 反转义
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">HTML 源码</span>
            <button type="button" onClick={() => void copyHelper(src, " HTML 源码", onNotify)} className="text-xs text-slate-400 hover:text-accent">
              复制
            </button>
          </div>
          <textarea
            aria-label="HTML 源码"
            rows={9}
            value={src}
            onChange={(e) => setSrc(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">转义结果</span>
            <button
              type="button"
              disabled={!esc}
              onClick={() => void copyHelper(esc, "转义结果", onNotify)}
              className="text-xs text-slate-400 hover:text-accent disabled:opacity-45"
            >
              复制
            </button>
          </div>
          <textarea
            aria-label="HTML 转义结果"
            rows={9}
            value={esc}
            onChange={(e) => setEsc(e.target.value)}
            placeholder="输入转义结果"
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 6. Markdown 实时预览（纯安全 React JSX 渲染，绝不使用 dangerouslySetInnerHTML）
// ===========================================================================

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g);
  return tokens.map((tok, i) => {
    if (!tok) return null;
    if (tok.startsWith("`") && tok.endsWith("`")) {
      return (
        <code key={i} className="rounded bg-elevated px-1.5 py-0.5 font-mono text-xs text-accent">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith("**") && tok.endsWith("**")) {
      return <strong key={i} className="font-bold text-slate-100">{tok.slice(2, -2)}</strong>;
    }
    if (tok.startsWith("~~") && tok.endsWith("~~")) {
      return <del key={i} className="opacity-70">{tok.slice(2, -2)}</del>;
    }
    if (tok.startsWith("*") && tok.endsWith("*")) {
      return <em key={i} className="italic">{tok.slice(1, -1)}</em>;
    }
    const linkMatch = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (linkMatch) {
      return (
        <a
          key={i}
          href={linkMatch[2]}
          target="_blank"
          rel="noreferrer"
          className="text-accent underline underline-offset-2"
        >
          {linkMatch[1]}
        </a>
      );
    }
    return <Fragment key={i}>{tok}</Fragment>;
  });
}

const DEFAULT_MD = `# OxiHelm 工具箱

支持 **粗体**、*斜体*、~~删除线~~、\`行内代码\` 与列表：

- 本地优先，零遥测
- 内置开发 / 运维 / 测试全闭环

\`\`\`bash
pnpm tauri dev
\`\`\`

| 模块 | 状态 |
| --- | --- |
| 日常办公 | 已就绪 |
| 加密与转换 | 已就绪 |`;

export function MarkdownPreviewPanel({ onNotify }: NotifyProps) {
  const [md, setMd] = useState(DEFAULT_MD);
  const blocks = useMemo(() => parseMarkdownBlocks(md), [md]);

  const exportMd = () => {
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "document.md";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
            <FileText className="h-6 w-6 text-accent" />
            Markdown 实时预览
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">纯安全 AST 渲染（防 XSS），支持导出 .md 文件。</p>
        </div>
        <div className="flex gap-2 text-sm">
          <button
            type="button"
            onClick={() => void copyHelper(md, " Markdown 原文", onNotify)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-surface px-3 py-1.5 text-slate-200 hover:bg-elevated"
          >
            <Copy className="h-3.5 w-3.5" />
            复制原文
          </button>
          <button
            type="button"
            onClick={exportMd}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover"
          >
            <Download className="h-3.5 w-3.5" />
            导出 .md
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <textarea
          aria-label="Markdown 编辑区"
          rows={15}
          value={md}
          onChange={(e) => setMd(e.target.value)}
          className="w-full rounded-2xl border border-slate-700 bg-code p-4 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />

        <div
          aria-label="Markdown 预览区"
          className="space-y-3 overflow-y-auto rounded-2xl border border-slate-800 bg-surface p-5 text-sm leading-relaxed text-slate-200"
        >
          {blocks.map((block, idx) => {
            switch (block.type) {
              case "heading": {
                const cls =
                  block.level === 1
                    ? "text-xl font-bold text-slate-100"
                    : block.level === 2
                      ? "text-base font-bold text-slate-100"
                      : "text-sm font-semibold text-slate-100";
                return (
                  <div key={idx} className={cls}>
                    {renderInlineMarkdown(block.text)}
                  </div>
                );
              }
              case "code":
                return (
                  <pre key={idx} className="overflow-x-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-slate-100">
                    {block.code}
                  </pre>
                );
              case "blockquote":
                return (
                  <blockquote key={idx} className="border-l-2 border-accent pl-3 text-slate-400">
                    {renderInlineMarkdown(block.text)}
                  </blockquote>
                );
              case "ul":
                return (
                  <ul key={idx} className="list-disc space-y-1 pl-5">
                    {block.items.map((it, ii) => (
                      <li key={ii}>{renderInlineMarkdown(it)}</li>
                    ))}
                  </ul>
                );
              case "ol":
                return (
                  <ol key={idx} className="list-decimal space-y-1 pl-5">
                    {block.items.map((it, ii) => (
                      <li key={ii}>{renderInlineMarkdown(it)}</li>
                    ))}
                  </ol>
                );
              case "hr":
                return <hr key={idx} className="border-slate-800" />;
              case "table":
                return (
                  <div key={idx} className="overflow-x-auto rounded-lg border border-slate-800">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-elevated/70">
                        <tr>
                          {block.headers.map((h, hi) => (
                            <th key={hi} className="px-3 py-1.5 font-semibold text-slate-100">
                              {renderInlineMarkdown(h)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {block.rows.map((r, ri) => (
                          <tr key={ri}>
                            {r.map((cell, ci) => (
                              <td key={ci} className="px-3 py-1.5">
                                {renderInlineMarkdown(cell)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              case "paragraph":
              default:
                return <p key={idx}>{renderInlineMarkdown(block.text)}</p>;
            }
          })}
        </div>
      </div>
    </div>
  );
}
