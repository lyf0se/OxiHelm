import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Download,
  Gauge,
  Play,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  EnvironmentTag,
  HttpHeader,
  LoadTestMode,
  LoadTestResult,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

export interface LoadTestDraft {
  version: number;
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body: string;
  timeoutMs: number;
  followRedirects: boolean;
  env: EnvironmentTag;
}

interface LoadTestPanelProps {
  draft: LoadTestDraft | null;
  onNotify: (msg: string) => void;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const VU_PRESETS = [10, 20, 50, 100];

const METHOD_COLOR: Record<string, string> = {
  GET: "text-emerald-400",
  POST: "text-amber-400",
  PUT: "text-blue-400",
  PATCH: "text-purple-400",
  DELETE: "text-red-400",
  HEAD: "text-slate-300",
  OPTIONS: "text-cyan-400",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusBadgeClass(status: number): string {
  if (status >= 200 && status < 300) return "bg-emerald-500/80";
  if (status >= 300 && status < 400) return "bg-cyan-500/80";
  if (status >= 400 && status < 500) return "bg-amber-500/80";
  return "bg-red-500/80";
}

function statusTextClass(status: number): string {
  if (status >= 200 && status < 300) return "text-emerald-300";
  if (status >= 300 && status < 400) return "text-cyan-300";
  if (status >= 400 && status < 500) return "text-amber-300";
  return "text-red-300";
}

/**
 * 轻量内联 SVG 吞吐与延迟按秒趋势图（零重型图表库依赖）。
 */
function TimelineChart({ points }: { points: LoadTestResult["timeline"] }) {
  if (points.length === 0) {
    return (
      <div className="flex h-32 items-center justify-center text-[11px] text-slate-500">
        暂无趋势数据
      </div>
    );
  }

  const maxRps = Math.max(...points.map((p) => p.rps), 1);
  const maxAvgMs = Math.max(...points.map((p) => p.avgMs), 1);
  const width = 460;
  const height = 136;
  const padX = 28;
  const padTop = 14;
  const padBottom = 22;
  const chartW = width - padX * 2;
  const chartH = height - padTop - padBottom;
  const barW = Math.max(8, Math.min(28, chartW / points.length - 6));

  const xAt = (idx: number) =>
    points.length === 1
      ? padX + chartW / 2
      : padX + (chartW * idx) / (points.length - 1);

  const linePath = points
    .map((p, idx) => {
      const x = xAt(idx);
      const y = padTop + chartH - (p.avgMs / maxAvgMs) * chartH;
      return `${idx === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <div className="space-y-1.5">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-36 w-full rounded-lg border border-slate-800/80 bg-code"
        role="img"
        aria-label="吞吐与平均延迟按秒趋势图"
      >
        <line
          x1={padX}
          y1={padTop + chartH}
          x2={width - padX}
          y2={padTop + chartH}
          stroke="var(--color-slate-800)"
          strokeWidth="1"
        />
        {points.map((p, idx) => {
          const x = xAt(idx);
          const barH = Math.max(2, (p.rps / maxRps) * chartH);
          const y = padTop + chartH - barH;
          return (
            <g key={p.sec}>
              <rect
                x={x - barW / 2}
                y={y}
                width={barW}
                height={barH}
                rx="3"
                fill={p.errors > 0 ? "rgba(248,113,113,0.55)" : "rgba(22,163,74,0.48)"}
              >
                <title>
                  第 {p.sec}s：{p.rps} RPS · 平均 {p.avgMs} ms · 错误 {p.errors}
                </title>
              </rect>
              <text
                x={x}
                y={height - 6}
                textAnchor="middle"
                fill="var(--color-slate-500)"
                fontSize="9"
                fontFamily="monospace"
              >
                {p.sec}s
              </text>
            </g>
          );
        })}
        {points.length > 1 && (
          <path d={linePath} fill="none" stroke="var(--color-sky-400)" strokeWidth="2" />
        )}
        {points.map((p, idx) => {
          const x = xAt(idx);
          const y = padTop + chartH - (p.avgMs / maxAvgMs) * chartH;
          return (
            <circle key={`pt-${p.sec}`} cx={x} cy={y} r="3" fill="var(--color-sky-400)">
              <title>第 {p.sec}s 平均延迟 {p.avgMs} ms</title>
            </circle>
          );
        })}
      </svg>
      <div className="flex items-center justify-between text-[10px] text-slate-500">
        <span className="inline-flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-xs bg-accent/70" />
            吞吐 (峰值 {maxRps.toFixed(1)} RPS)
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-sky-400" />
            平均延迟 (峰值 {maxAvgMs.toFixed(2)} ms)
          </span>
        </span>
        <span className="font-mono">共 {points.length} 个采样段</span>
      </div>
    </div>
  );
}

/**
 * Rust 原生高并发 HTTP 压测面板（含风控红线拦截、即时停止、直方图与 Markdown 报告导出）。
 */
export function LoadTestPanel({ draft, onNotify }: LoadTestPanelProps) {
  const [name, setName] = useState("接口压测任务");
  const [method, setMethod] = useState("GET");
  const [url, setUrl] = useState("https://httpbin.org/get");
  const [env, setEnv] = useState<EnvironmentTag>("dev");
  const [mode, setMode] = useState<LoadTestMode>("total_requests");
  const [concurrency, setConcurrency] = useState(10);
  const [totalRequests, setTotalRequests] = useState(100);
  const [durationSecs, setDurationSecs] = useState(10);
  const [rampUpSecs, setRampUpSecs] = useState(0);
  const [timeoutMs, setTimeoutMs] = useState(10000);
  const [followRedirects, setFollowRedirects] = useState(true);
  const [headers, setHeaders] = useState<HttpHeader[]>([
    { key: "Accept", value: "application/json", enabled: true },
  ]);
  const [body, setBody] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showMarkdown, setShowMarkdown] = useState(false);

  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LoadTestResult | null>(null);

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  // 当用户从「API 调试」点击「加入压测」时自动同步请求草稿
  useEffect(() => {
    if (!draft) return;
    setName(draft.name || "接口压测任务");
    setMethod(draft.method || "GET");
    setUrl(draft.url || "");
    setHeaders(draft.headers.length > 0 ? draft.headers : [{ key: "", value: "", enabled: true }]);
    setBody(draft.body || "");
    setTimeoutMs(Math.min(Math.max(draft.timeoutMs || 10000, 500), 60000));
    setFollowRedirects(draft.followRedirects);
    setEnv(draft.env);
    setError(null);
  }, [draft]);

  const isReadonly = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const willTriggerL2 =
    env === "prod" || concurrency >= 50 || (!isReadonly && concurrency >= 20);

  const runDirect = async (confirmed: boolean, confirmPhrase?: string) => {
    setRunning(true);
    setStopping(false);
    setError(null);
    try {
      const res = await oxiBridge.testRunLoadTest({
        name: name.trim() || url.trim(),
        method,
        url: url.trim(),
        headers: headers.filter((h) => h.key.trim().length > 0),
        body: body.trim() ? body : null,
        mode,
        concurrency: Number(concurrency) || 1,
        totalRequests: mode === "total_requests" ? Number(totalRequests) || 100 : null,
        durationSecs: mode === "duration_secs" ? Number(durationSecs) || 10 : null,
        rampUpSecs: Number(rampUpSecs) || 0,
        timeoutMs: Number(timeoutMs) || 10000,
        followRedirects,
        env,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      setResult(res);
      onNotify(
        res.aborted
          ? `压测已提前停止：完成 ${res.totalRequests} 次请求（QPS ${res.qps}）`
          : `压测完成：QPS ${res.qps} · 成功率 ${res.successRatePct}% · P95 ${res.p95Ms} ms`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setStopping(false);
    }
  };

  const handleStart = async () => {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError("请输入压测目标 URL");
      return;
    }
    setError(null);
    const req: RiskAssessInput = {
      domain: "http",
      command: `LOADTEST ${method} VU=${concurrency} ${trimmedUrl}`,
      env,
      targetName: name.trim() || trimmedUrl,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: (phrase) => runDirect(true, phrase),
    });
  };

  const handleStop = async () => {
    setStopping(true);
    try {
      const ok = await oxiBridge.testStopLoadTest();
      onNotify(ok ? "已发送即时停止信号，正在汇总已完成样本..." : "当前无运行中压测任务");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStopping(false);
    }
  };

  const handleCopyReport = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.markdownReport);
      onNotify("已复制 Markdown 压测报告到剪贴板");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadReport = () => {
    if (!result) return;
    const blob = new Blob([result.markdownReport], { type: "text/markdown;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const safeName = (result.name || "oxihelm-loadtest").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "_");
    anchor.href = objectUrl;
    anchor.download = `${safeName}.md`;
    anchor.click();
    URL.revokeObjectURL(objectUrl);
    onNotify("已导出 Markdown 压测报告文件");
  };

  const maxBucketCount = result
    ? Math.max(...result.latencyBuckets.map((b) => b.count), 1)
    : 1;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-canvas">
      {/* 配置区 */}
      <div className="shrink-0 space-y-3 border-b border-slate-800 bg-panel px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="压测任务名称"
              className="w-48 rounded-md border border-slate-700 bg-canvas px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-accent"
            />
            <select
              value={env}
              onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
              aria-label="压测环境"
              className="rounded-md border border-slate-700 bg-canvas px-2 py-1 text-xs text-slate-200 outline-none"
            >
              <option value="dev">DEV</option>
              <option value="test">TEST</option>
              <option value="staging">STAGING</option>
              <option value="prod">PROD 红线</option>
            </select>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                willTriggerL2
                  ? "border-red-500/40 bg-red-500/10 text-red-300"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-300"
              }`}
            >
              <ShieldAlert className="h-3 w-3" />
              {willTriggerL2 ? "L2 高危红线（需口令解锁）" : "L1 变更拦截（需二次确认）"}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            {showAdvanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            请求头 / 请求体 ({headers.filter((h) => h.enabled && h.key.trim()).length})
          </button>
        </div>

        {/* 快捷测试场景预设胶囊 */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-slate-500">测试场景：</span>
          {[
            { label: "冒烟 1×10", vu: 1, total: 10 },
            { label: "轻量 5×50", vu: 5, total: 50 },
            { label: "标准 20×100", vu: 20, total: 100 },
            { label: "压力 50×300", vu: 50, total: 300 },
          ].map((preset) => {
            const active = mode === "total_requests" && concurrency === preset.vu && totalRequests === preset.total;
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setMode("total_requests");
                  setConcurrency(preset.vu);
                  setTotalRequests(preset.total);
                }}
                className={`rounded-full border px-2.5 py-0.5 font-mono transition ${
                  active
                    ? "border-accent-border bg-accent-soft font-semibold text-accent"
                    : "border-slate-800 bg-panel text-slate-400 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* 目标 URL 与启停按钮 */}
        <div className="flex gap-2">
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            aria-label="压测 HTTP 方法"
            className={`w-28 rounded-lg border border-slate-700 bg-code px-2.5 py-2 font-mono text-xs font-bold outline-none ${
              METHOD_COLOR[method] ?? "text-slate-100"
            }`}
          >
            {HTTP_METHODS.map((m) => (
              <option key={m} value={m} className="bg-surface text-slate-100">
                {m}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="输入压测目标 URL，如 https://api.example.com/health"
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
          {running ? (
            <button
              type="button"
              disabled={stopping}
              onClick={() => void handleStop()}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              {stopping ? "停止中..." : "停止压测"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStart()}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              开始压测
            </button>
          )}
        </div>

        {/* 压测参数行 */}
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
          <div className="flex items-center gap-1 rounded-md border border-slate-700 bg-code p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setMode("total_requests")}
              className={`rounded px-2.5 py-1 transition ${
                mode === "total_requests"
                  ? "bg-accent/20 font-medium text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              按总请求数
            </button>
            <button
              type="button"
              onClick={() => setMode("duration_secs")}
              className={`rounded px-2.5 py-1 transition ${
                mode === "duration_secs"
                  ? "bg-accent/20 font-medium text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              按持续秒数
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-slate-400">并发 (VUs)：</span>
            <input
              type="number"
              min={1}
              max={200}
              value={concurrency}
              onChange={(e) => setConcurrency(Number(e.target.value))}
              className="w-16 rounded border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
            <div className="flex items-center gap-1">
              {VU_PRESETS.map((vu) => (
                <button
                  key={vu}
                  type="button"
                  onClick={() => setConcurrency(vu)}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition ${
                    concurrency === vu
                      ? "border-accent bg-accent/15 text-accent"
                      : "border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                  }`}
                >
                  {vu}
                </button>
              ))}
            </div>
          </div>

          {mode === "total_requests" ? (
            <label className="flex items-center gap-1.5">
              <span className="text-slate-400">总请求数：</span>
              <input
                type="number"
                min={1}
                max={20000}
                value={totalRequests}
                onChange={(e) => setTotalRequests(Number(e.target.value))}
                className="w-20 rounded border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </label>
          ) : (
            <label className="flex items-center gap-1.5">
              <span className="text-slate-400">持续秒数：</span>
              <input
                type="number"
                min={1}
                max={60}
                value={durationSecs}
                onChange={(e) => setDurationSecs(Number(e.target.value))}
                className="w-16 rounded border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </label>
          )}

          <label className="flex items-center gap-1.5">
            <span className="text-slate-400">预热 (s)：</span>
            <input
              type="number"
              min={0}
              max={15}
              value={rampUpSecs}
              onChange={(e) => setRampUpSecs(Number(e.target.value))}
              className="w-14 rounded border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
          </label>

          <label className="flex items-center gap-1.5">
            <span className="text-slate-400">超时 (ms)：</span>
            <input
              type="number"
              min={500}
              max={60000}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value))}
              className="w-20 rounded border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
          </label>

          <label className="flex items-center gap-1.5 text-slate-400">
            <input
              type="checkbox"
              checked={followRedirects}
              onChange={(e) => setFollowRedirects(e.target.checked)}
              className="accent-accent"
            />
            跟随 3xx
          </label>
        </div>

        {/* 可折叠 Headers / Body */}
        {showAdvanced && (
          <div className="grid gap-3 rounded-lg border border-slate-800 bg-canvas p-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-300">请求头 (Headers)</div>
              {headers.map((h, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={h.enabled}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, enabled: e.target.checked } : row,
                        ),
                      )
                    }
                    className="accent-accent"
                  />
                  <input
                    type="text"
                    value={h.key}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, key: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="Key"
                    className="w-32 rounded border border-slate-800 bg-surface px-2 py-1 font-mono text-[11px] text-slate-100 outline-none"
                  />
                  <input
                    type="text"
                    value={h.value}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, value: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="Value"
                    className="flex-1 rounded border border-slate-800 bg-surface px-2 py-1 font-mono text-[11px] text-slate-100 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-red-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setHeaders((prev) => [...prev, { key: "", value: "", enabled: true }])}
                className="rounded border border-dashed border-slate-700 px-2 py-0.5 text-[10px] text-slate-400 hover:border-accent hover:text-slate-200"
              >
                + 添加请求头
              </button>
            </div>
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-300">请求体 (Body)</div>
              <textarea
                rows={4}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder='{"hello":"oxihelm"}'
                className="w-full resize-none rounded border border-slate-800 bg-code p-2 font-mono text-[11px] text-slate-100 outline-none focus:border-accent"
              />
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* 结果可视化仪表盘 */}
      {running ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
          <Gauge className="h-10 w-10 animate-pulse text-accent" />
          <div className="text-sm font-medium text-slate-100">
            正在使用 Rust 原生并发池发压（{concurrency} VUs）...
          </div>
          <div className="text-xs text-slate-400">
            目标：{method} {url} · 若需中止请点击右上角「停止压测」
          </div>
        </div>
      ) : result ? (
        <div className="space-y-4 p-4">
          {/* 报告操作栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-100">{result.name}</h3>
              <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
                {result.method} · {result.concurrency} VUs
              </span>
              {result.aborted && (
                <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">
                  已手动提前停止
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyReport()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
              >
                <ClipboardCopy className="h-3.5 w-3.5" />
                复制 Markdown 报告
              </button>
              <button
                type="button"
                onClick={handleDownloadReport}
                className="inline-flex items-center gap-1 rounded-md border border-accent/40 bg-accent/15 px-2.5 py-1 text-xs text-accent hover:bg-accent/25"
              >
                <Download className="h-3.5 w-3.5" />
                导出 .md
              </button>
            </div>
          </div>

          {/* 5 张核心 KPI 卡片 */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-800 bg-panel p-3">
              <div className="text-[11px] text-slate-400">QPS 吞吐</div>
              <div className="mt-1 font-mono text-xl font-bold text-accent">
                {result.qps.toFixed(2)}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">req/s 平均每秒请求</div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-panel p-3">
              <div className="text-[11px] text-slate-400">成功率</div>
              <div
                className={`mt-1 font-mono text-xl font-bold ${
                  result.successRatePct >= 99
                    ? "text-emerald-400"
                    : result.successRatePct >= 95
                      ? "text-amber-400"
                      : "text-red-400"
                }`}
              >
                {result.successRatePct.toFixed(2)}%
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                成功 {result.successCount} / 失败 {result.errorCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-panel p-3">
              <div className="text-[11px] text-slate-400">P50 / P95 / P99</div>
              <div className="mt-1 font-mono text-sm font-bold text-sky-300">
                {result.p50Ms} / {result.p95Ms} / {result.p99Ms} ms
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">P90：{result.p90Ms} ms</div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-panel p-3">
              <div className="text-[11px] text-slate-400">平均 / 极值延迟</div>
              <div className="mt-1 font-mono text-sm font-bold text-slate-100">
                {result.avgMs} ms
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                {result.minMs} ~ {result.maxMs} ms
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-panel p-3">
              <div className="text-[11px] text-slate-400">总耗时与流量</div>
              <div className="mt-1 font-mono text-sm font-bold text-slate-100">
                {result.elapsedMs} ms
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                {result.totalRequests} 次 · {formatBytes(result.totalBytes)}
              </div>
            </div>
          </div>

          {/* 双栏可视化图表 */}
          <div className="grid gap-4 lg:grid-cols-2">
            {/* 左侧：延迟分布直方图 */}
            <div className="rounded-xl border border-slate-800 bg-panel p-4">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Gauge className="h-3.5 w-3.5 text-accent" />
                  延迟分布直方图
                </div>
                <span className="font-mono text-[10px] text-slate-500">
                  {result.latencyBuckets.length} 个自适应区间
                </span>
              </div>
              <div className="space-y-2">
                {result.latencyBuckets.map((bucket) => (
                  <div key={bucket.label} className="flex items-center gap-2 text-[11px]">
                    <span className="w-28 shrink-0 font-mono text-slate-400">{bucket.label}</span>
                    <div className="h-4 flex-1 overflow-hidden rounded bg-code">
                      <div
                        className="h-full rounded bg-linear-to-r from-accent to-emerald-400 transition-all"
                        style={{
                          width: `${Math.max(bucket.count > 0 ? 3 : 0, (bucket.count / maxBucketCount) * 100)}%`,
                        }}
                      />
                    </div>
                    <span className="w-20 shrink-0 text-right font-mono text-slate-300">
                      {bucket.count} ({bucket.ratioPct}%)
                    </span>
                  </div>
                ))}
              </div>
              <div className="mt-4 grid grid-cols-6 gap-1.5 border-t border-slate-800 pt-3 text-center font-mono text-[10px]">
                {[
                  ["Min", result.minMs],
                  ["P50", result.p50Ms],
                  ["P90", result.p90Ms],
                  ["P95", result.p95Ms],
                  ["P99", result.p99Ms],
                  ["Max", result.maxMs],
                ].map(([label, val]) => (
                  <div key={String(label)} className="rounded bg-code px-1 py-1.5">
                    <div className="text-slate-500">{label}</div>
                    <div className="mt-0.5 font-semibold text-slate-200">{val} ms</div>
                  </div>
                ))}
              </div>
            </div>

            {/* 右侧：状态码分布与按秒曲线 */}
            <div className="space-y-4">
              <div className="rounded-xl border border-slate-800 bg-panel p-4">
                <div className="mb-3 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Activity className="h-3.5 w-3.5 text-sky-400" />
                  吞吐与平均延迟趋势
                </div>
                <TimelineChart points={result.timeline} />
              </div>

              <div className="rounded-xl border border-slate-800 bg-panel p-4">
                <div className="mb-2.5 text-xs font-semibold text-slate-200">状态码分布</div>
                <div className="space-y-1.5">
                  {result.statusCounts.map((s) => {
                    const pct = result.totalRequests > 0 ? (s.count * 100) / result.totalRequests : 0;
                    return (
                      <div key={s.status} className="flex items-center gap-2 text-[11px]">
                        <span className={`w-16 font-mono font-semibold ${statusTextClass(s.status)}`}>
                          HTTP {s.status}
                        </span>
                        <div className="h-3 flex-1 overflow-hidden rounded bg-code">
                          <div
                            className={`h-full rounded ${statusBadgeClass(s.status)}`}
                            style={{ width: `${Math.max(2, pct)}%` }}
                          />
                        </div>
                        <span className="w-24 text-right font-mono text-slate-300">
                          {s.count} ({pct.toFixed(1)}%)
                        </span>
                      </div>
                    );
                  })}
                  {result.networkErrorCount > 0 && (
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="w-16 font-mono font-semibold text-red-400">网络异常</span>
                      <div className="h-3 flex-1 overflow-hidden rounded bg-code">
                        <div
                          className="h-full rounded bg-red-600/80"
                          style={{
                            width: `${Math.max(
                              2,
                              result.totalRequests > 0
                                ? (result.networkErrorCount * 100) / result.totalRequests
                                : 0,
                            )}%`,
                          }}
                        />
                      </div>
                      <span className="w-24 text-right font-mono text-red-300">
                        {result.networkErrorCount}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 错误抽样 */}
          {result.sampleErrors.length > 0 && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/5 p-3">
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-red-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                代表性错误样本（Top {result.sampleErrors.length}）
              </div>
              <ul className="space-y-1 font-mono text-[11px] text-red-200/90">
                {result.sampleErrors.map((errItem, idx) => (
                  <li key={idx}>• {errItem}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Markdown 报告折叠预览 */}
          <div className="rounded-xl border border-slate-800 bg-panel">
            <button
              type="button"
              onClick={() => setShowMarkdown((v) => !v)}
              className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-slate-300 hover:bg-slate-800/40"
            >
              <span>Markdown 原始报告预览</span>
              {showMarkdown ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            </button>
            {showMarkdown && (
              <pre className="max-h-72 overflow-auto border-t border-slate-800 bg-code p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                {result.markdownReport}
              </pre>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-10 text-center text-xs text-slate-500">
          <Gauge className="h-9 w-9 text-slate-700" />
          <p>支持 1~200 并发虚拟用户、按总请求数（上限 20,000）或持续秒数（上限 60s）发压</p>
          <p className="text-[11px] text-slate-600">
            内置 Rust 强制风控守卫：所有压测至少需 L1 确认；PROD 环境、VU ≥ 50 或中高并发写请求必须输入口令解锁
          </p>
        </div>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消本次压测任务");
          }}
          onConfirm={(phrase) => {
            const action = pendingRisk.run;
            setPendingRisk(null);
            void action(phrase);
          }}
        />
      )}
    </div>
  );
}
