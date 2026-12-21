import { useCallback, useEffect, useState } from "react";
import {
  ArrowRightLeft,
  ClipboardCopy,
  Download,
  Gauge,
  Lock,
  Play,
  Radar,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import { oxiBridge } from "../lib/bridge";
import type {
  CapturedHttpDetail,
  CapturedHttpSummary,
  HttpHeader,
  MitmProxyStatus,
} from "../types/oxihelm";

interface MitmCapturePanelProps {
  onReplayToApi: (detail: CapturedHttpDetail) => void;
  onReplayToLoadTest: (detail: CapturedHttpDetail) => void;
  onNotify: (msg: string) => void;
}

const METHOD_OPTIONS = ["ALL", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const STATUS_GROUPS: { id: string; label: string }[] = [
  { id: "ALL", label: "全部" },
  { id: "2xx", label: "2xx" },
  { id: "3xx", label: "3xx" },
  { id: "4xx", label: "4xx" },
  { id: "5xx", label: "5xx" },
  { id: "err", label: "异常" },
];

const METHOD_COLOR: Record<string, string> = {
  GET: "text-emerald-400",
  POST: "text-amber-400",
  PUT: "text-blue-400",
  PATCH: "text-purple-400",
  DELETE: "text-red-400",
  HEAD: "text-slate-300",
  OPTIONS: "text-cyan-400",
};

function statusBadgeClass(status: number): string {
  if (status === 0) return "bg-red-500/20 text-red-300 border-red-500/30";
  if (status >= 200 && status < 300) return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
  if (status >= 300 && status < 400) return "bg-cyan-500/15 text-cyan-300 border-cyan-500/30";
  if (status >= 400 && status < 500) return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  return "bg-red-500/15 text-red-300 border-red-500/30";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function filterReplayHeaders(headers: HttpHeader[]): HttpHeader[] {
  const skip = new Set(["host", "content-length", "connection", "transfer-encoding", "accept-encoding"]);
  return headers.filter((h) => !skip.has(h.key.toLowerCase()));
}

function formatMaybeJson(text: string | null | undefined, isJson: boolean): string {
  if (!text) return "";
  if (!isJson) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * 本地 MITM HTTPS 抓包调试面板（纯 Rust + ring，不自动修改系统代理，支持一键回放 API / 压测）。
 */
export function MitmCapturePanel({
  onReplayToApi,
  onReplayToLoadTest,
  onNotify,
}: MitmCapturePanelProps) {
  const [status, setStatus] = useState<MitmProxyStatus | null>(null);
  const [port, setPort] = useState(9090);
  const [allowInsecureUpstream, setAllowInsecureUpstream] = useState(false);
  const [showCaPanel, setShowCaPanel] = useState(false);

  const [query, setQuery] = useState("");
  const [methodFilter, setMethodFilter] = useState("ALL");
  const [statusGroup, setStatusGroup] = useState("ALL");

  const [entries, setEntries] = useState<CapturedHttpSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CapturedHttpDetail | null>(null);
  const [detailTab, setDetailTab] = useState<"req" | "resp" | "headers">("resp");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshStatusAndList = useCallback(async () => {
    try {
      const [st, list] = await Promise.all([
        oxiBridge.mitmStatus(),
        oxiBridge.mitmListEntries({
          query: query.trim() || null,
          method: methodFilter === "ALL" ? null : methodFilter,
          statusGroup: statusGroup === "ALL" ? null : statusGroup,
          limit: 200,
        }),
      ]);
      setStatus(st);
      if (st.running && st.port > 0) {
        setPort(st.port);
      }
      setEntries(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [query, methodFilter, statusGroup]);

  useEffect(() => {
    void refreshStatusAndList();
  }, [refreshStatusAndList]);

  // 代理运行态每 2 秒自动拉取一次最新抓包列表与统计
  useEffect(() => {
    if (!status?.running) return;
    const timer = window.setInterval(() => {
      void refreshStatusAndList();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [status?.running, refreshStatusAndList]);

  const handleSelectEntry = async (item: CapturedHttpSummary) => {
    setSelectedId(item.id);
    setError(null);
    try {
      const d = await oxiBridge.mitmGetEntryDetail(item.id);
      setDetail(d);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStart = async () => {
    setBusy(true);
    setError(null);
    try {
      const st = await oxiBridge.mitmStart({
        port: Number(port) || 9090,
        maxEntries: 500,
        allowInsecureUpstream,
      });
      setStatus(st);
      await refreshStatusAndList();
      onNotify(`MITM 抓包代理已启动：${st.listenAddr}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    setError(null);
    try {
      const st = await oxiBridge.mitmStop();
      setStatus(st);
      onNotify("MITM 抓包代理已停止并释放端口");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    try {
      const cleared = await oxiBridge.mitmClearEntries();
      setSelectedId(null);
      setDetail(null);
      await refreshStatusAndList();
      onNotify(`已清空 ${cleared} 条抓包记录`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRegenerateCa = async () => {
    setError(null);
    try {
      const ca = await oxiBridge.mitmRegenerateCa();
      setStatus((prev) => (prev ? { ...prev, ca } : prev));
      onNotify("已重新生成本地私有根 CA 证书（请重新信任新证书）");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyText = async (text: string, tip: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(tip);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadCa = () => {
    if (!status?.ca.certPem) return;
    const blob = new Blob([status.ca.certPem], { type: "application/x-x509-ca-cert" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "oxihelm-ca.crt";
    a.click();
    URL.revokeObjectURL(url);
    onNotify("已导出 oxihelm-ca.crt 根证书");
  };

  const handleCopyCurl = async () => {
    if (!detail) return;
    try {
      const cmd = await oxiBridge.httpExportCurl({
        id: null,
        name: `${detail.summary.method} ${detail.summary.path}`,
        method: detail.summary.method,
        url: detail.summary.url,
        headers: filterReplayHeaders(detail.reqHeaders),
        body: detail.reqBodyTruncated ? null : (detail.reqBody ?? null),
        timeoutMs: 15000,
        followRedirects: true,
        env: "dev",
        confirmed: false,
        confirmPhrase: null,
      });
      await handleCopyText(cmd, "已复制该抓包请求的 cURL 命令");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const activePort = status?.running ? status.port : port || 9090;
  const curlGuide = `curl -x http://127.0.0.1:${activePort} --cacert "${status?.ca.certPath || "oxihelm-ca.crt"}" https://example.com`;
  const psGuide = `$env:HTTP_PROXY="http://127.0.0.1:${activePort}"; $env:HTTPS_PROXY="http://127.0.0.1:${activePort}"`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
      {/* 顶部控制栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
              status?.running
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-slate-700 bg-slate-800/70 text-slate-400"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.running ? "animate-pulse bg-emerald-400" : "bg-slate-500"
              }`}
            />
            {status?.running ? `代理运行中 ${status.listenAddr}` : "抓包未启动"}
          </span>

          <label className="flex items-center gap-1.5 text-xs text-slate-300">
            <span className="text-slate-400">端口：</span>
            <input
              type="number"
              min={1024}
              max={65535}
              disabled={status?.running}
              value={port}
              onChange={(e) => setPort(Number(e.target.value))}
              className="w-20 rounded border border-slate-700 bg-[#0B0D11] px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A] disabled:opacity-60"
            />
          </label>

          <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
            <input
              type="checkbox"
              disabled={status?.running}
              checked={allowInsecureUpstream}
              onChange={(e) => setAllowInsecureUpstream(e.target.checked)}
              className="accent-[#E06C3A]"
            />
            允许上游自签名证书
          </label>

          {status?.running ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStop()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              停止代理
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStart()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#ea7d4f] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              启动抓包代理
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowCaPanel((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs transition ${
              showCaPanel
                ? "border-[#E06C3A]/50 bg-[#E06C3A]/15 text-[#E06C3A]"
                : "border-slate-700 text-slate-200 hover:bg-slate-800"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            CA 证书与接入指南
          </button>
          <button
            type="button"
            onClick={() => void refreshStatusAndList()}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:border-red-500/40 hover:text-red-300"
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空记录
          </button>
        </div>
      </div>

      {/* CA 证书与显式接入指南 */}
      {showCaPanel && status && (
        <div className="shrink-0 space-y-2.5 border-b border-slate-800 bg-[#11151D] px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-100">{status.ca.subjectCn}</div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                SHA-256：{status.ca.fingerprintSha256 || "尚未生成"}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                路径：{status.ca.certPath || "仅桌面端可用"} · 有效期：{status.ca.notBefore} ~{" "}
                {status.ca.notAfter}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyText(status.ca.certPem, "已复制根 CA PEM 证书")}
                className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
              >
                <ClipboardCopy className="h-3 w-3" />
                复制 PEM
              </button>
              <button
                type="button"
                onClick={handleDownloadCa}
                className="inline-flex items-center gap-1 rounded border border-[#E06C3A]/40 bg-[#E06C3A]/15 px-2.5 py-1 text-[11px] text-[#E06C3A] hover:bg-[#E06C3A]/25"
              >
                <Download className="h-3 w-3" />
                下载 .crt 证书
              </button>
              <button
                type="button"
                disabled={status.running}
                onClick={() => void handleRegenerateCa()}
                className="rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                title={status.running ? "请先停止代理后再重新生成 CA" : "重新生成根证书"}
              >
                重新生成 CA
              </button>
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-[10px] text-slate-300">
              <span className="truncate">{curlGuide}</span>
              <button
                type="button"
                onClick={() => void handleCopyText(curlGuide, "已复制 cURL 抓包测试命令")}
                className="shrink-0 text-[#E06C3A] hover:underline"
              >
                复制
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-[10px] text-slate-300">
              <span className="truncate">{psGuide}</span>
              <button
                type="button"
                onClick={() => void handleCopyText(psGuide, "已复制 PowerShell 代理变量命令")}
                className="shrink-0 text-[#E06C3A] hover:underline"
              >
                复制
              </button>
            </div>
          </div>
          <div className="text-[10px] text-slate-500">
            安全原则：OxiHelm 固定只监听本机 `127.0.0.1` 且不会自动修改系统全局代理，避免异常退出导致断网。
          </div>
        </div>
      )}

      {/* 过滤栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C]/60 px-4 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="过滤 URL / Host / Path..."
            className="w-56 rounded-md border border-slate-700 bg-[#0B0D11] px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
          />
          <select
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value)}
            aria-label="抓包方法筛选"
            className="rounded-md border border-slate-700 bg-[#0B0D11] px-2 py-1 text-xs text-slate-200 outline-none"
          >
            {METHOD_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {m === "ALL" ? "全部方法" : m}
              </option>
            ))}
          </select>
          <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0D11] p-0.5 text-[11px]">
            {STATUS_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => setStatusGroup(g.id)}
                className={`rounded px-2 py-0.5 transition ${
                  statusGroup === g.id
                    ? "bg-[#E06C3A]/20 font-medium text-[#E06C3A]"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>
        <span className="font-mono text-[11px] text-slate-400">
          当前 {entries.length} 条（累计 {status?.totalSeen ?? 0}）
        </span>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* 主分栏：左侧捕获列表 + 右侧请求/响应检视器 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 捕获列表 */}
        <div className="flex w-[44%] min-w-[300px] shrink-0 flex-col border-r border-slate-800 bg-[#11141A]">
          <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60">
            {entries.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-slate-500">
                <Radar className="h-8 w-8 text-slate-700" />
                <p>暂无捕获请求</p>
                <p className="text-[11px] text-slate-600">
                  点击「启动抓包代理」后，将客户端或 cURL 代理指向 127.0.0.1:{activePort}
                </p>
              </div>
            ) : (
              entries.map((item) => (
                <div
                  key={item.id}
                  onClick={() => void handleSelectEntry(item)}
                  className={`cursor-pointer px-3 py-2 text-xs transition ${
                    selectedId === item.id
                      ? "bg-[#E06C3A]/15 text-white"
                      : "text-slate-300 hover:bg-slate-800/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-[10px] text-slate-500">#{item.seq}</span>
                      {item.scheme === "https" && (
                        <span
                          className="inline-flex items-center rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] text-emerald-300"
                          title="HTTPS 已本地解密"
                        >
                          <Lock className="h-2.5 w-2.5" />
                        </span>
                      )}
                      <span
                        className={`shrink-0 font-mono text-[10px] font-bold ${
                          METHOD_COLOR[item.method] ?? "text-slate-300"
                        }`}
                      >
                        {item.method}
                      </span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0 font-mono text-[10px] ${statusBadgeClass(
                          item.status,
                        )}`}
                      >
                        {item.status === 0 ? "ERR" : item.status}
                      </span>
                      <span className="truncate font-mono text-[11px] text-slate-200">
                        {item.path}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-slate-500">
                      {item.elapsedMs} ms
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                    <span className="truncate font-mono">{item.host}</span>
                    <span className="shrink-0 font-mono">{formatBytes(item.respSizeBytes)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* 右侧明细与一键回放 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {detail ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C]/80 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 font-mono text-xs">
                    <span
                      className={`font-bold ${
                        METHOD_COLOR[detail.summary.method] ?? "text-slate-200"
                      }`}
                    >
                      {detail.summary.method}
                    </span>
                    <span className="truncate text-slate-100">{detail.summary.url}</span>
                  </div>
                  {detail.summary.error && (
                    <div className="mt-1 text-[11px] text-red-300">
                      转发错误：{detail.summary.error}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onReplayToApi(detail)}
                    className="inline-flex items-center gap-1 rounded-md bg-[#E06C3A] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#ea7d4f]"
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                    回放到 API
                  </button>
                  <button
                    type="button"
                    onClick={() => onReplayToLoadTest(detail)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    <Gauge className="h-3.5 w-3.5 text-[#E06C3A]" />
                    加入压测
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyCurl()}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    复制 cURL
                  </button>
                </div>
              </div>

              <div className="flex shrink-0 gap-4 border-b border-slate-800 px-4 text-xs">
                {(
                  [
                    ["resp", "响应详情"],
                    ["req", "请求详情"],
                    ["headers", "Headers"],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setDetailTab(tabId)}
                    className={`border-b-2 py-2 font-medium transition ${
                      detailTab === tabId
                        ? "border-[#E06C3A] text-[#E06C3A]"
                        : "border-transparent text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex-1 overflow-auto p-3">
                {detailTab === "resp" && (
                  <div className="space-y-2">
                    {detail.respBodyTruncated && (
                      <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300">
                        响应体超出 256KB 预览上限或为二进制内容，已截断显示
                      </div>
                    )}
                    <pre className="whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs leading-relaxed text-slate-100">
                      {detail.respBody
                        ? formatMaybeJson(detail.respBody, detail.respIsJson)
                        : "<空响应体>"}
                    </pre>
                  </div>
                )}

                {detailTab === "req" && (
                  <div className="space-y-2">
                    {detail.reqBodyTruncated && (
                      <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300">
                        请求体超出 256KB 预览上限或为二进制内容，已截断显示
                      </div>
                    )}
                    <pre className="whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs leading-relaxed text-slate-100">
                      {detail.reqBody ? detail.reqBody : "<无请求体>"}
                    </pre>
                  </div>
                )}

                {detailTab === "headers" && (
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div>
                      <div className="mb-1.5 text-[11px] font-semibold text-slate-300">
                        请求头 ({detail.reqHeaders.length})
                      </div>
                      <div className="space-y-1 rounded-lg border border-slate-800 bg-[#0B0D11] p-2.5 font-mono text-[11px]">
                        {detail.reqHeaders.map((h, i) => (
                          <div key={i} className="flex gap-2 border-b border-slate-800/50 py-0.5">
                            <span className="w-36 shrink-0 text-slate-300">{h.key}</span>
                            <span className="break-all text-slate-400">{h.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 text-[11px] font-semibold text-slate-300">
                        响应头 ({detail.respHeaders.length})
                      </div>
                      <div className="space-y-1 rounded-lg border border-slate-800 bg-[#0B0D11] p-2.5 font-mono text-[11px]">
                        {detail.respHeaders.map((h, i) => (
                          <div key={i} className="flex gap-2 border-b border-slate-800/50 py-0.5">
                            <span className="w-36 shrink-0 text-slate-300">{h.key}</span>
                            <span className="break-all text-slate-400">{h.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
              点击左侧任意捕获请求查看完整请求头、响应体，并支持一键回放到 API 或并发压测
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
