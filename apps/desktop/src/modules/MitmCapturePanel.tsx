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
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  CapturedHttpDetail,
  CapturedHttpSummary,
  HttpHeader,
  MitmProxyStatus,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

interface MitmCapturePanelProps {
  isActive?: boolean;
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

const METHOD_BADGE: Record<string, string> = {
  GET: "bg-accent-soft text-accent",
  POST: "bg-amber-500/15 text-amber-400",
  PUT: "bg-blue-500/15 text-blue-400",
  PATCH: "bg-purple-500/15 text-purple-400",
  DELETE: "bg-red-500/15 text-red-400",
  HEAD: "bg-elevated text-slate-400",
  OPTIONS: "bg-elevated text-slate-400",
};

function statusBadgeClass(status: number): string {
  if (status === 0) return "bg-red-500/15 text-red-400 border-red-500/30";
  if (status >= 200 && status < 300) return "bg-accent-soft text-accent border-accent-border";
  if (status >= 300 && status < 400) return "bg-cyan-500/15 text-cyan-400 border-cyan-500/30";
  if (status >= 400 && status < 500) return "bg-amber-500/15 text-amber-400 border-amber-500/30";
  return "bg-red-500/15 text-red-400 border-red-500/30";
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
 * 本地 MITM HTTPS 抓包调试面板（全宽 7 列请求表 + 底部抽屉详情检视器）。
 */
export function MitmCapturePanel({
  isActive = true,
  onReplayToApi,
  onReplayToLoadTest,
  onNotify,
}: MitmCapturePanelProps) {
  const [status, setStatus] = useState<MitmProxyStatus | null>(null);
  const [port, setPort] = useState(9090);
  const [allowInsecureUpstream, setAllowInsecureUpstream] = useState(false);
  const [setSystemProxy, setSetSystemProxy] = useState(false);
  const [installingCa, setInstallingCa] = useState(false);
  const [pendingCaRisk, setPendingCaRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);
  const [showCaPanel, setShowCaPanel] = useState(false);

  const [query, setQuery] = useState("");
  const [methodFilter, setMethodFilter] = useState("ALL");
  const [statusGroup, setStatusGroup] = useState("ALL");
  const [contentFilter, setContentFilter] = useState<"all" | "json" | "text">("all");

  const [entries, setEntries] = useState<CapturedHttpSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CapturedHttpDetail | null>(null);
  const [detailTab, setDetailTab] = useState<"resp" | "req" | "headers">("resp");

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
    if (!isActive) return;
    void refreshStatusAndList();
  }, [isActive, refreshStatusAndList]);

  useEffect(() => {
    if (!isActive || !status?.running) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void oxiBridge
      .subscribeMitmCaptures((summary) => {
        if (disposed) return;
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                totalSeen: Math.max(prev.totalSeen + 1, summary.seq),
                capturedCount: prev.capturedCount + 1,
              }
            : prev,
        );
        const q = query.trim().toLowerCase();
        if (q) {
          const hay = `${summary.url} ${summary.host} ${summary.path}`.toLowerCase();
          if (!hay.includes(q)) return;
        }
        if (methodFilter !== "ALL" && summary.method !== methodFilter) return;
        if (statusGroup !== "ALL") {
          const ok =
            statusGroup === "2xx"
              ? summary.status >= 200 && summary.status <= 299
              : statusGroup === "3xx"
                ? summary.status >= 300 && summary.status <= 399
                : statusGroup === "4xx"
                  ? summary.status >= 400 && summary.status <= 499
                  : statusGroup === "5xx"
                    ? summary.status >= 500 && summary.status <= 599
                    : statusGroup === "err"
                      ? summary.status === 0 || summary.status >= 400
                      : true;
          if (!ok) return;
        }
        setEntries((prev) => {
          if (prev.some((e) => e.id === summary.id)) return prev;
          return [summary, ...prev].slice(0, 200);
        });
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      });

    // 保留 12 秒低频兜底同步，实时增量由后端事件推流驱动
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshStatusAndList();
    }, 12000);
    return () => {
      disposed = true;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, [isActive, status?.running, query, methodFilter, statusGroup, refreshStatusAndList]);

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
        ...(setSystemProxy ? { setSystemProxy: true } : {}),
      });
      setStatus(st);
      await refreshStatusAndList();
      onNotify(
        st.systemProxyActive
          ? `MITM 抓包代理已启动：${st.listenAddr}（已接管系统代理，停止或退出时自动还原）`
          : `MITM 抓包代理已启动：${st.listenAddr}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestInstallCa = async () => {
    setError(null);
    const req: RiskAssessInput = {
      domain: "shell",
      command: "certutil -user -addstore Root oxihelm-ca.crt",
      env: "dev",
      targetName: "OxiHelm Local MITM Root CA",
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      setPendingCaRisk({ req, assessment });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmInstallCa = async (phrase?: string) => {
    setPendingCaRisk(null);
    setInstallingCa(true);
    setError(null);
    try {
      const msg = await oxiBridge.mitmInstallCaCert(true, phrase ?? null);
      onNotify(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingCa(false);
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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部代理控制栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
              status?.running
                ? "border-accent-border bg-accent-soft text-accent"
                : "border-slate-800 bg-elevated text-slate-400"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.running ? "animate-pulse bg-accent" : "bg-slate-500"
              }`}
            />
            {status?.running ? `代理运行中 ${status.listenAddr}` : "抓包未启动"}
          </span>

          <label className="flex items-center gap-1.5 text-xs text-slate-400">
            <span>端口</span>
            <input
              type="number"
              min={1024}
              max={65535}
              disabled={status?.running}
              value={port}
              onChange={(e) => setPort(Number(e.target.value))}
              className="w-20 rounded-lg border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent disabled:opacity-60"
            />
          </label>

          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
            <input
              type="checkbox"
              disabled={status?.running}
              checked={allowInsecureUpstream}
              onChange={(e) => setAllowInsecureUpstream(e.target.checked)}
              className="accent-accent"
            />
            允许上游自签名证书
          </label>

          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
            <input
              type="checkbox"
              disabled={status?.running}
              checked={setSystemProxy}
              onChange={(e) => setSetSystemProxy(e.target.checked)}
              className="accent-accent"
            />
            接管系统代理（退出自动还原）
          </label>

          {status?.systemProxyActive && (
            <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
              系统代理已接管
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowCaPanel((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
              showCaPanel
                ? "border-accent-border bg-accent-soft text-accent"
                : "border-accent-border/60 bg-accent-soft/50 text-accent hover:bg-accent-soft"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            CA 证书与接入指南
          </button>
          <button
            type="button"
            onClick={() => void refreshStatusAndList()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-300 hover:border-red-500/40 hover:text-red-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空记录
          </button>
          {status?.running ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStop()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              停止代理
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStart()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              启动抓包代理
            </button>
          )}
        </div>
      </div>

      {/* CA 证书与显式接入指南 */}
      {showCaPanel && status && (
        <div className="shrink-0 space-y-2.5 border-b border-slate-800 bg-canvas px-4 py-3 text-xs">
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
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-[11px] text-slate-200 hover:bg-elevated"
              >
                <ClipboardCopy className="h-3 w-3" />
                复制 PEM
              </button>
              <button
                type="button"
                disabled={installingCa}
                onClick={() => void handleRequestInstallCa()}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                <ShieldCheck className="h-3 w-3" />
                {installingCa ? "导入中..." : "一键信任根 CA"}
              </button>
              <button
                type="button"
                onClick={handleDownloadCa}
                className="inline-flex items-center gap-1 rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:brightness-95"
              >
                <Download className="h-3 w-3" />
                下载 .crt 证书
              </button>
              <button
                type="button"
                disabled={status.running}
                onClick={() => void handleRegenerateCa()}
                className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-[11px] text-slate-300 hover:bg-elevated disabled:opacity-40"
              >
                重新生成 CA
              </button>
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 font-mono text-[10px] text-slate-300">
              <span className="truncate">{curlGuide}</span>
              <button
                type="button"
                onClick={() => void handleCopyText(curlGuide, "已复制 cURL 抓包测试命令")}
                className="shrink-0 font-semibold text-accent hover:underline"
              >
                复制
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 font-mono text-[10px] text-slate-300">
              <span className="truncate">{psGuide}</span>
              <button
                type="button"
                onClick={() => void handleCopyText(psGuide, "已复制 PowerShell 代理变量命令")}
                className="shrink-0 font-semibold text-accent hover:underline"
              >
                复制
              </button>
            </div>
          </div>
          <div className="text-[10px] text-slate-500">
            安全原则：固定只监听本机 127.0.0.1；默认不改系统代理，若勾选「接管系统代理」则会先落盘备份原配置，在停止代理、退出应用或异常重启后自动还原。
          </div>
        </div>
      )}

      {/* 过滤栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/35 px-4 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-200">请求列表</span>
          <span className="rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-accent">
            {entries.length}
          </span>
          <div className="flex items-center gap-1 rounded-lg bg-panel p-0.5 ring-1 ring-slate-800 text-[11px]">
            {STATUS_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => setStatusGroup(g.id)}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  statusGroup === g.id
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:text-slate-100"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1 rounded-lg bg-panel p-0.5 ring-1 ring-slate-800 text-[11px]">
            {(
              [
                ["all", "全部格式"],
                ["json", "JSON"],
                ["text", "HTML/文本"],
              ] as const
            ).map(([cid, clabel]) => (
              <button
                key={cid}
                type="button"
                onClick={() => setContentFilter(cid)}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  contentFilter === cid
                    ? "bg-elevated font-semibold text-slate-100"
                    : "text-slate-400 hover:text-slate-100"
                }`}
              >
                {clabel}
              </button>
            ))}
          </div>
          <select
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value)}
            aria-label="抓包方法筛选"
            className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent"
          >
            {METHOD_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {m === "ALL" ? "全部方法" : m}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="过滤 URL / Host / Path..."
            className="w-56 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-accent"
          />
          <span className="hidden font-mono text-[11px] text-slate-500 sm:inline">
            累计 {status?.totalSeen ?? 0}
          </span>
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* 全宽 7 列请求表 */}
      <div className="min-h-0 flex-1 overflow-auto bg-panel">
        {entries.filter((item) => {
          if (contentFilter === "json") return (item.contentType || "").toLowerCase().includes("json");
          if (contentFilter === "text") {
            const ct = (item.contentType || "").toLowerCase();
            return ct.includes("html") || ct.includes("text") || ct.includes("xml");
          }
          return true;
        }).length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent-border bg-accent-soft text-accent">
              <Radar className="h-6 w-6" />
            </div>
            <p className="text-sm font-semibold text-slate-200">
              {status?.running ? "等待网络请求" : "准备抓包"}
            </p>
            <p className="text-xs text-slate-500">
              {status?.running
                ? `将客户端或 cURL 代理指向 127.0.0.1:${activePort}，请求将实时出现在这里`
                : "点击右上角「启动抓包代理」，在这里查看请求与响应详情"}
            </p>
          </div>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 border-b border-slate-800 bg-elevated/70 text-[11px] text-slate-500">
              <tr>
                <th className="w-12 px-3 py-2 font-medium">#</th>
                <th className="w-16 px-2 py-2 font-medium">协议</th>
                <th className="w-20 px-2 py-2 font-medium">方法</th>
                <th className="px-3 py-2 font-medium">路径</th>
                <th className="w-44 px-3 py-2 font-medium">主机</th>
                <th className="w-20 px-2 py-2 font-medium">状态码</th>
                <th className="w-28 px-3 py-2 text-right font-medium">耗时 / 体积</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {entries
                .filter((item) => {
                  if (contentFilter === "json") {
                    return (item.contentType || "").toLowerCase().includes("json");
                  }
                  if (contentFilter === "text") {
                    const ct = (item.contentType || "").toLowerCase();
                    return ct.includes("html") || ct.includes("text") || ct.includes("xml");
                  }
                  return true;
                })
                .map((item) => {
                const selected = selectedId === item.id;
                return (
                  <tr
                    key={item.id}
                    onClick={() => void handleSelectEntry(item)}
                    className={`cursor-pointer transition ${
                      selected ? "bg-accent-soft" : "hover:bg-elevated/50"
                    }`}
                  >
                    <td className="px-3 py-2 font-mono tabular-nums text-[11px] text-slate-500">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                        {item.seq}
                      </span>
                    </td>
                    <td className="px-2 py-2 font-mono text-[10px]">
                      {item.scheme === "https" ? (
                        <span className="inline-flex items-center gap-0.5 rounded bg-accent-soft px-1.5 py-0.5 font-semibold text-accent">
                          <Lock className="h-2.5 w-2.5" />
                          TLS
                        </span>
                      ) : (
                        <span className="rounded bg-elevated px-1.5 py-0.5 text-slate-500">
                          HTTP
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                          METHOD_BADGE[item.method] ?? "bg-elevated text-slate-400"
                        }`}
                      >
                        {item.method}
                      </span>
                    </td>
                    <td className="max-w-md truncate px-3 py-2 font-mono text-[11px] text-slate-100">
                      {item.path}
                    </td>
                    <td className="max-w-[180px] truncate px-3 py-2 font-mono text-[11px] text-slate-500">
                      {item.host}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeClass(
                          item.status,
                        )}`}
                      >
                        {item.status === 0 ? "ERR" : item.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[10px] text-slate-500">
                      {item.elapsedMs} ms · {formatBytes(item.respSizeBytes)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 底部抽屉式详情检视器 */}
      {detail && (
        <div className="flex h-64 shrink-0 flex-col border-t-2 border-accent-border bg-panel">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/40 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 font-mono text-xs">
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                  METHOD_BADGE[detail.summary.method] ?? "bg-elevated text-slate-400"
                }`}
              >
                {detail.summary.method}
              </span>
              <span className="truncate text-slate-100">{detail.summary.url}</span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyCurl()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
              >
                <ClipboardCopy className="h-3.5 w-3.5" />
                复制 cURL
              </button>
              <button
                type="button"
                onClick={() => onReplayToLoadTest(detail)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
              >
                <Gauge className="h-3.5 w-3.5 text-accent" />
                加入压测
              </button>
              <button
                type="button"
                onClick={() => onReplayToApi(detail)}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" />
                回放到 API
              </button>
            </div>
          </div>

          <div className="flex shrink-0 gap-5 border-b border-slate-800 px-4 text-xs">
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
                className={`border-b-2 py-1.5 font-medium transition ${
                  detailTab === tabId
                    ? "border-accent font-semibold text-accent"
                    : "border-transparent text-slate-400 hover:text-slate-100"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-auto p-3">
            {detail.summary.error && (
              <div className="mb-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-400">
                转发错误：{detail.summary.error}
              </div>
            )}
            {detailTab === "resp" && (
              <pre className="whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs leading-relaxed text-slate-100">
                {detail.respBody
                  ? formatMaybeJson(detail.respBody, detail.respIsJson)
                  : "<空响应体>"}
              </pre>
            )}
            {detailTab === "req" && (
              <pre className="whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs leading-relaxed text-slate-100">
                {detail.reqBody ? detail.reqBody : "<无请求体>"}
              </pre>
            )}
            {detailTab === "headers" && (
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-code p-2.5 font-mono text-[11px]">
                  <div className="mb-1.5 font-sans text-[11px] font-semibold text-slate-300">
                    请求头 ({detail.reqHeaders.length})
                  </div>
                  {detail.reqHeaders.map((h, i) => (
                    <div key={i} className="flex gap-2 border-b border-slate-800/50 py-0.5">
                      <span className="w-36 shrink-0 text-slate-400">{h.key}</span>
                      <span className="break-all text-slate-100">{h.value}</span>
                    </div>
                  ))}
                </div>
                <div className="rounded-xl border border-slate-800 bg-code p-2.5 font-mono text-[11px]">
                  <div className="mb-1.5 font-sans text-[11px] font-semibold text-slate-300">
                    响应头 ({detail.respHeaders.length})
                  </div>
                  {detail.respHeaders.map((h, i) => (
                    <div key={i} className="flex gap-2 border-b border-slate-800/50 py-0.5">
                      <span className="w-36 shrink-0 text-slate-400">{h.key}</span>
                      <span className="break-all text-slate-100">{h.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {pendingCaRisk && (
        <RiskConfirmModal
          request={pendingCaRisk.req}
          assessment={pendingCaRisk.assessment}
          onCancel={() => setPendingCaRisk(null)}
          onConfirm={(phrase) => void handleConfirmInstallCa(phrase)}
        />
      )}
    </div>
  );
}
