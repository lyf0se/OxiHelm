import { useEffect, useMemo, useState } from "react";
import { Copy, FileType, Keyboard, Link2, Search, ShieldCheck } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type { JwtDecodeResult } from "../../types/oxihelm";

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

// ===========================================================================
// 1. JWT 解析器
// ===========================================================================

const SAMPLE_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6Ik94aUhlbG0iLCJpYXQiOjE1MTYyMzkwMjJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

function decodeJwtLocalFallback(token: string): JwtDecodeResult {
  const clean = token.trim().replace(/^Bearer\s+/i, "");
  const parts = clean.split(".");
  if (parts.length !== 3) throw new Error("JWT 须包含 3 段（header.payload.signature）");
  const parsePart = (seg: string) => {
    let s = seg.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4 !== 0) s += "=";
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  };
  const header = parsePart(parts[0]);
  const payload = parsePart(parts[1]);
  return {
    header,
    payload,
    signatureB64: parts[2],
    algorithm: typeof header.alg === "string" ? header.alg : null,
  };
}

export function JwtParserPanel({ onNotify }: NotifyProps) {
  const [token, setToken] = useState(SAMPLE_JWT);
  const [result, setResult] = useState<JwtDecodeResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (!token.trim()) {
        setResult(null);
        setError(null);
        return;
      }
      try {
        const res = await oxiBridge.toolboxDecodeJwt(token);
        if (!cancelled) {
          setResult(res);
          setError(null);
        }
      } catch {
        try {
          const local = decodeJwtLocalFallback(token);
          if (!cancelled) {
            setResult(local);
            setError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setResult(null);
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const headerText = result ? JSON.stringify(result.header, null, 2) : "";
  const payloadText = result ? JSON.stringify(result.payload, null, 2) : "";

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <ShieldCheck className="h-6 w-6 text-accent" />
          JWT 解析器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">纯离线解析 JWT Header / Payload / 过期时间（自动剥离 Bearer 前缀）。</p>
      </div>

      <textarea
        rows={4}
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder="粘贴 JWT Token..."
        className="w-full rounded-2xl border border-slate-700 bg-code p-3.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
      />

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          {error}
        </div>
      )}

      {result && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded-full border border-slate-800 bg-surface px-3 py-1 font-mono text-slate-200">
              算法：{result.algorithm ?? "未知"}
            </span>
            {result.remainingHint && (
              <span
                className={`rounded-full border px-3 py-1 font-medium ${
                  result.expired
                    ? "border-red-500/35 bg-red-500/10 text-red-500"
                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                }`}
              >
                {result.remainingHint}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
              <div className="flex items-center justify-between text-sm">
                <span className="font-bold text-slate-200">Header</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(headerText, " JWT Header", onNotify)}
                  className="text-xs text-slate-400 hover:text-accent"
                >
                  复制
                </button>
              </div>
              <pre className="overflow-x-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-sm text-slate-100">
                {headerText}
              </pre>
            </div>
            <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
              <div className="flex items-center justify-between text-sm">
                <span className="font-bold text-slate-200">Payload</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(payloadText, " JWT Payload", onNotify)}
                  className="text-xs text-slate-400 hover:text-accent"
                >
                  复制
                </button>
              </div>
              <pre className="overflow-x-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-sm text-slate-100">
                {payloadText}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 2. URL 结构解析器
// ===========================================================================

export function UrlParserPanel({ onNotify }: NotifyProps) {
  const [rawUrl, setRawUrl] = useState(
    "https://github.com/lyf0se/OxiHelm/issues?state=open&label=enhancement#top",
  );

  const parsed = useMemo(() => {
    try {
      const u = new URL(rawUrl.trim());
      const params: [string, string][] = [];
      u.searchParams.forEach((v, k) => params.push([k, v]));
      return { url: u, params, error: null as string | null };
    } catch {
      return { url: null, params: [] as [string, string][], error: "请输入包含协议（如 https://）的合法 URL" };
    }
  }, [rawUrl]);

  const paramsJson = useMemo(() => {
    const obj: Record<string, string> = {};
    for (const [k, v] of parsed.params) obj[k] = v;
    return JSON.stringify(obj, null, 2);
  }, [parsed.params]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Link2 className="h-6 w-6 text-accent" />
          URL 结构解析器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">拆解 Protocol / Host / Port / Path / Hash 与 Query 参数。</p>
      </div>

      <input
        type="text"
        value={rawUrl}
        onChange={(e) => setRawUrl(e.target.value)}
        placeholder="输入完整 URL..."
        className="w-full rounded-xl border border-slate-700 bg-surface px-4 py-2.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
      />

      {parsed.error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          {parsed.error}
        </div>
      )}

      {parsed.url && (
        <div className="space-y-4">
          <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface divide-y divide-slate-800/70 text-sm">
            {(
              [
                ["Protocol", parsed.url.protocol],
                ["Host", parsed.url.hostname],
                ["Port", parsed.url.port || "(默认)"],
                ["Path", parsed.url.pathname],
                ["Hash", parsed.url.hash || "(无)"],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="flex items-center gap-3 px-4 py-2.5">
                <span className="w-24 shrink-0 text-slate-500">{k}</span>
                <span className="min-w-0 flex-1 break-all font-mono font-semibold text-slate-100">{v}</span>
                <button
                  type="button"
                  onClick={() => void copyHelper(v, ` ${k}`, onNotify)}
                  className="text-xs text-slate-400 hover:text-accent"
                >
                  复制
                </button>
              </div>
            ))}
          </div>

          <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5 text-sm">
              <span className="font-bold text-slate-100">Query 参数（{parsed.params.length}）</span>
              <button
                type="button"
                disabled={parsed.params.length === 0}
                onClick={() => void copyHelper(paramsJson, " Query JSON", onNotify)}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                <Copy className="h-3 w-3" />
                导出 JSON
              </button>
            </div>
            {parsed.params.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-slate-500">该 URL 不包含查询参数</div>
            ) : (
              <div className="divide-y divide-slate-800/70 text-sm">
                {parsed.params.map(([k, v], idx) => (
                  <div key={`${idx}-${k}`} className="flex items-center gap-3 px-4 py-2">
                    <span className="w-36 shrink-0 truncate font-mono font-semibold text-accent">{k}</span>
                    <span className="min-w-0 flex-1 break-all font-mono text-slate-200">{v}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 3. HTTP 状态码速查
// ===========================================================================

const HTTP_STATUS_LIST: [number, string, string][] = [
  [100, "Continue", "继续发送请求主体"],
  [101, "Switching Protocols", "协议切换（如升级 WebSocket）"],
  [102, "Processing", "服务器正在处理请求"],
  [200, "OK", "请求成功"],
  [201, "Created", "资源已成功创建"],
  [202, "Accepted", "请求已接受但尚未处理完成"],
  [204, "No Content", "处理成功但无返回内容"],
  [206, "Partial Content", "部分内容（断点续传）"],
  [301, "Moved Permanently", "永久重定向"],
  [302, "Found", "临时重定向"],
  [303, "See Other", "请改用 GET 访问另一位置"],
  [304, "Not Modified", "资源未修改，使用缓存"],
  [307, "Temporary Redirect", "保持原方法的临时重定向"],
  [308, "Permanent Redirect", "保持原方法的永久重定向"],
  [400, "Bad Request", "请求参数或语法错误"],
  [401, "Unauthorized", "未认证或 Token 无效"],
  [403, "Forbidden", "已认证但无权限访问"],
  [404, "Not Found", "请求的资源不存在"],
  [405, "Method Not Allowed", "请求方法不被允许"],
  [408, "Request Timeout", "请求超时"],
  [409, "Conflict", "资源状态冲突"],
  [410, "Gone", "资源已永久删除"],
  [413, "Payload Too Large", "请求体过大"],
  [414, "URI Too Long", "请求 URI 过长"],
  [415, "Unsupported Media Type", "不支持的媒体类型"],
  [418, "I'm a teapot", "我是一个茶壶（彩蛋状态码）"],
  [422, "Unprocessable Entity", "参数校验未通过"],
  [429, "Too Many Requests", "请求频率超限（限流）"],
  [499, "Client Closed Request", "Nginx 客户端主动断开连接"],
  [500, "Internal Server Error", "服务器内部错误"],
  [501, "Not Implemented", "服务器不支持该功能"],
  [502, "Bad Gateway", "上游网关返回无效响应"],
  [503, "Service Unavailable", "服务暂时不可用或维护中"],
  [504, "Gateway Timeout", "上游网关响应超时"],
  [505, "HTTP Version Not Supported", "不支持的 HTTP 版本"],
];

export function HttpStatusPanel({ onNotify }: NotifyProps) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<string>("all");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return HTTP_STATUS_LIST.filter(([code, en, zh]) => {
      if (group !== "all" && !String(code).startsWith(group)) return false;
      return !q || String(code).includes(q) || en.toLowerCase().includes(q) || zh.includes(q);
    });
  }, [query, group]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">HTTP 状态码速查</h2>
        <p className="mt-0.5 text-sm text-slate-500">点击状态码可快速复制说明。</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索状态码或说明..."
            className="w-full rounded-xl border border-slate-700 bg-surface py-2 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
        {["all", "1", "2", "3", "4", "5"].map((g) => (
          <button
            key={g}
            type="button"
            onClick={() => setGroup(g)}
            className={`rounded-lg border px-3 py-1.5 text-sm font-medium ${
              group === g
                ? "border-accent-border bg-accent-soft text-accent"
                : "border-slate-800 bg-surface text-slate-300"
            }`}
          >
            {g === "all" ? "全部" : `${g}xx`}
          </button>
        ))}
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface divide-y divide-slate-800/70">
        {filtered.map(([code, en, zh]) => (
          <button
            key={code}
            type="button"
            onClick={() => void copyHelper(`${code} ${en}`, "状态码", onNotify)}
            className="flex w-full items-center gap-4 px-4 py-2.5 text-left text-sm transition hover:bg-elevated/50"
          >
            <span
              className={`w-12 shrink-0 font-mono text-base font-bold ${
                code >= 500 ? "text-rose-500" : code >= 400 ? "text-amber-500" : code >= 300 ? "text-sky-500" : "text-emerald-500"
              }`}
            >
              {code}
            </span>
            <span className="w-48 shrink-0 font-mono font-semibold text-slate-200">{en}</span>
            <span className="text-slate-400">{zh}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
// 4. MIME 类型速查
// ===========================================================================

const MIME_LIST: [string, string, string][] = [
  [".json", "application/json", "JSON 数据"],
  [".html", "text/html", "HTML 网页"],
  [".css", "text/css", "样式表"],
  [".js", "application/javascript", "JavaScript 脚本"],
  [".mjs", "text/javascript", "ES Module 脚本"],
  [".ts", "video/mp2t", "TypeScript / TS 流"],
  [".txt", "text/plain", "纯文本"],
  [".md", "text/markdown", "Markdown 文档"],
  [".xml", "application/xml", "XML 文档"],
  [".yaml", "application/yaml", "YAML 配置"],
  [".csv", "text/csv", "CSV 表格"],
  [".svg", "image/svg+xml", "SVG 矢量图"],
  [".png", "image/png", "PNG 图片"],
  [".jpg", "image/jpeg", "JPEG 图片"],
  [".gif", "image/gif", "GIF 动图"],
  [".webp", "image/webp", "WebP 图片"],
  [".avif", "image/avif", "AVIF 图片"],
  [".ico", "image/x-icon", "网站图标"],
  [".pdf", "application/pdf", "PDF 文档"],
  [".doc", "application/msword", "Word 文档"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word 新版文档"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel 表格"],
  [".zip", "application/zip", "ZIP 压缩包"],
  [".gz", "application/gzip", "Gzip 压缩包"],
  [".tar", "application/x-tar", "TAR 归档"],
  [".7z", "application/x-7z-compressed", "7z 压缩包"],
  [".mp4", "video/mp4", "MP4 视频"],
  [".webm", "video/webm", "WebM 视频"],
  [".mp3", "audio/mpeg", "MP3 音频"],
  [".wav", "audio/wav", "WAV 音频"],
  [".ogg", "audio/ogg", "OGG 音频"],
  [".woff", "font/woff", "WOFF 字体"],
  [".woff2", "font/woff2", "WOFF2 字体"],
  [".ttf", "font/ttf", "TrueType 字体"],
  [".wasm", "application/wasm", "WebAssembly"],
  [".bin", "application/octet-stream", "二进制流"],
  [".form", "application/x-www-form-urlencoded", "表单编码"],
  [".multipart", "multipart/form-data", "文件上传表单"],
];

export function MimeTypesPanel({ onNotify }: NotifyProps) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return MIME_LIST.filter(
      ([ext, mime, desc]) => !q || ext.includes(q) || mime.toLowerCase().includes(q) || desc.includes(q),
    );
  }, [query]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <FileType className="h-6 w-6 text-accent" />
          MIME 类型速查
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">点击任意条目即可复制完整 MIME 类型。</p>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索扩展名或 MIME..."
          className="w-full rounded-xl border border-slate-700 bg-surface py-2 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
        />
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface divide-y divide-slate-800/70">
        {filtered.map(([ext, mime, desc]) => (
          <button
            key={ext}
            type="button"
            onClick={() => void copyHelper(mime, " MIME 类型", onNotify)}
            className="flex w-full flex-wrap items-center gap-4 px-4 py-2.5 text-left text-sm transition hover:bg-elevated/50"
          >
            <span className="w-24 shrink-0 font-mono font-bold text-accent">{ext}</span>
            <span className="min-w-48 flex-1 break-all font-mono text-slate-200">{mime}</span>
            <span className="text-slate-400">{desc}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
// 5. 键盘 Keycode 实时检测
// ===========================================================================

interface KeySnapshot {
  key: string;
  code: string;
  keyCode: number;
  which: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function KeycodePanel({ isActive = true }: { isActive?: boolean }) {
  const [current, setCurrent] = useState<KeySnapshot | null>(null);
  const [history, setHistory] = useState<KeySnapshot[]>([]);

  // 仅当前面板可见时监听全局按键，避免保活隐藏期间在终端或编辑器输入时触发后台重渲染
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const snap: KeySnapshot = {
        key: e.key === " " ? "Space" : e.key,
        code: e.code,
        keyCode: e.keyCode,
        which: e.which,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
      };
      setCurrent(snap);
      setHistory((prev) => [snap, ...prev.slice(0, 9)]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Keyboard className="h-6 w-6 text-accent" />
          键盘 Keycode 实时检测
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">按下键盘任意按键即可查看 Keycode、Code 与修饰键状态。</p>
      </div>

      {!current ? (
        <div className="flex h-52 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface text-sm text-slate-500">
          <Keyboard className="h-9 w-9 text-accent/60" />
          <span>按下键盘任意按键即可查看 Keycode 信息</span>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ["event.key", current.key],
              ["event.code", current.code],
              ["event.keyCode", String(current.keyCode)],
              ["event.which", String(current.which)],
            ].map(([label, val]) => (
              <div key={label} className="rounded-2xl border border-slate-800 bg-surface p-4 text-center">
                <div className="text-xs text-slate-500">{label}</div>
                <div className="mt-2 font-mono text-xl font-bold text-accent">{val}</div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2 text-sm">
            {[
              ["Ctrl", current.ctrlKey],
              ["Shift", current.shiftKey],
              ["Alt", current.altKey],
              ["Meta", current.metaKey],
            ].map(([name, active]) => (
              <span
                key={name as string}
                className={`rounded-full border px-3 py-1 font-mono ${
                  active
                    ? "border-accent-border bg-accent-soft font-semibold text-accent"
                    : "border-slate-800 bg-panel text-slate-500"
                }`}
              >
                {name as string}: {active ? "ON" : "OFF"}
              </span>
            ))}
          </div>

          <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
            <div className="border-b border-slate-800 px-4 py-2 text-sm font-bold text-slate-100">
              最近按键记录（{history.length}）
            </div>
            <div className="divide-y divide-slate-800/60 font-mono text-sm">
              {history.map((item, idx) => (
                <div key={`${idx}-${item.code}-${item.keyCode}`} className="flex items-center justify-between px-4 py-2">
                  <span className="font-semibold text-slate-100">{item.key}</span>
                  <span className="text-slate-400">{item.code}</span>
                  <span className="text-accent">{item.keyCode}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
