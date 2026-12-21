import { useMemo, useState } from "react";
import { Activity, Gauge, Globe2 } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type {
  HttpSpeedTestResult,
  NetworkDiagnoseResult,
  NetworkEgressInfo,
  NetworkLatencyNode,
} from "../../types/oxihelm";

const RISK_SEGMENTS = [
  { label: "极度纯净", color: "bg-emerald-500" },
  { label: "纯净", color: "bg-lime-500" },
  { label: "中性", color: "bg-yellow-500" },
  { label: "轻微", color: "bg-amber-500" },
  { label: "稍高", color: "bg-orange-500" },
  { label: "极高", color: "bg-rose-500" },
] as const;

const REGION_ORDER = ["本机", "国内", "港澳台", "海外"] as const;

function latencyBarColor(ms: number | null, reachable: boolean): string {
  if (!reachable || ms === null) return "bg-rose-500";
  if (ms < 80) return "bg-emerald-500";
  if (ms < 160) return "bg-lime-500";
  if (ms < 300) return "bg-amber-500";
  if (ms < 500) return "bg-orange-500";
  return "bg-rose-500";
}

function latencyBarWidth(ms: number | null, reachable: boolean): number {
  if (!reachable || ms === null) return 100;
  return Math.max(8, Math.min(100, Math.round((ms / 500) * 100)));
}

interface NetworkCheckPanelProps {
  onNotify: (msg: string) => void;
}

/**
 * 网络检测面板：手动触发出口 IP 纯净度估算、多地区延迟诊断与网页 TTFB 测速（零后台遥测）。
 */
export function NetworkCheckPanel(_props: NetworkCheckPanelProps) {
  const [egress, setEgress] = useState<NetworkEgressInfo | null>(null);
  const [egressLoading, setEgressLoading] = useState(false);
  const [egressError, setEgressError] = useState<string | null>(null);

  const [hostInput, setHostInput] = useState("example.com");
  const [portInput, setPortInput] = useState("");
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState<NetworkDiagnoseResult | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  const [speedLoading, setSpeedLoading] = useState(false);
  const [speedResult, setSpeedResult] = useState<HttpSpeedTestResult | null>(null);
  const [speedError, setSpeedError] = useState<string | null>(null);

  const handleCheckEgress = async () => {
    setEgressLoading(true);
    setEgressError(null);
    try {
      const info = await oxiBridge.toolboxNetworkEgress();
      setEgress(info);
    } catch (err) {
      setEgressError(err instanceof Error ? err.message : String(err));
    } finally {
      setEgressLoading(false);
    }
  };

  const handleDiagnose = async () => {
    const host = hostInput.trim();
    if (!host) {
      setDiagError("请输入域名或 IP 地址");
      return;
    }
    const parsedPort = portInput.trim() ? Number(portInput.trim()) : null;
    if (parsedPort !== null && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
      setDiagError("公网端口须为 1 至 65535 的整数");
      return;
    }
    setDiagLoading(true);
    setDiagError(null);
    const egressPromise = handleCheckEgress();
    const diagPromise = (async () => {
      try {
        const res = await oxiBridge.toolboxNetworkDiagnose(host, parsedPort);
        setDiagResult(res);
      } catch (err) {
        setDiagError(err instanceof Error ? err.message : String(err));
      } finally {
        setDiagLoading(false);
      }
    })();
    await Promise.all([egressPromise, diagPromise]);
  };

  const handleSpeedTest = async () => {
    const target = hostInput.trim();
    if (!target) {
      setSpeedError("请输入域名或网址后再测速");
      return;
    }
    setSpeedLoading(true);
    setSpeedError(null);
    try {
      const res = await oxiBridge.toolboxHttpSpeedTest(target);
      setSpeedResult(res);
    } catch (err) {
      setSpeedError(err instanceof Error ? err.message : String(err));
    } finally {
      setSpeedLoading(false);
    }
  };

  const groupedNodes = useMemo(() => {
    const map: Record<string, NetworkLatencyNode[]> = {
      本机: [],
      国内: [],
      港澳台: [],
      海外: [],
    };
    if (!diagResult) return map;
    for (const node of diagResult.nodes) {
      if (!map[node.region]) map[node.region] = [];
      map[node.region].push(node);
    }
    return map;
  }, [diagResult]);

  const activeSegmentIdx = egress ? Math.min(5, Math.floor(egress.riskScore / 17)) : -1;
  const totalNodes = diagResult?.nodes.length ?? 0;
  const reachableNodes = diagResult ? diagResult.nodes.filter((n) => n.reachable).length : 0;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-bold text-slate-100">
          <Activity className="h-5 w-5 text-accent" />
          网络检测
        </h2>
        <p className="mt-0.5 text-xs text-slate-500">
          服务器能 ping 通、某个地区打不开时，用多地结果区分是机器故障还是局部线路。NAT 填映射后的公网端口，网站不通时同时看 80 和 443。
        </p>
      </div>

      {/* 出口 IP 纯净度卡片（仅手动触发） */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 space-y-2">
            <div className="text-xs font-medium text-slate-500">当前出口</div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-base font-bold text-slate-100">
                {egress ? egress.ip : "—"}
              </span>
              <span className="rounded-full border border-slate-800 bg-panel px-2.5 py-0.5 text-[11px] text-slate-400">
                {egress?.asn || "ASN"}
              </span>
              <span className="rounded-full border border-slate-800 bg-panel px-2.5 py-0.5 text-[11px] text-slate-400">
                {egress?.lineType || "线路类型"}
              </span>
              <span className="rounded-full border border-slate-800 bg-panel px-2.5 py-0.5 text-[11px] text-slate-400">
                {egress?.isNativeIp === true
                  ? "原生 IP"
                  : egress?.isNativeIp === false
                    ? "非原生/机房"
                    : "原生 IP"}
              </span>
              <span className="rounded-full border border-slate-800 bg-panel px-2.5 py-0.5 text-[11px] text-slate-400">
                {egress?.isShared === true
                  ? "可能共享"
                  : egress?.isShared === false
                    ? "低共享风险"
                    : "共享"}
              </span>
            </div>

            <div className="text-xs text-slate-500">
              {egressLoading
                ? "正在检测出口..."
                : egress
                  ? `${[egress.country, egress.region, egress.city].filter(Boolean).join(" · ")} — ${egress.isp}`
                  : egressError
                    ? `检测失败：${egressError}`
                    : "运营商信息会显示在这里"}
            </div>
          </div>

          {/* 6 段纯净度风险条 */}
          <div className="w-full max-w-xs space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-200">
                风控值 {egress ? egress.riskScore : "—"}
              </span>
              <span className="text-slate-500">
                {egressLoading ? "检测中..." : egress ? egress.riskLabel : "未检测"}
              </span>
            </div>
            <div className="grid grid-cols-6 gap-0.5 overflow-hidden rounded-full">
              {RISK_SEGMENTS.map((seg, idx) => (
                <div
                  key={seg.label}
                  className={`h-2 ${seg.color} ${
                    activeSegmentIdx === -1
                      ? "opacity-35"
                      : idx === activeSegmentIdx
                        ? "opacity-100 ring-1 ring-white/50"
                        : "opacity-45"
                  }`}
                />
              ))}
            </div>
            <div className="grid grid-cols-6 text-center text-[10px] text-slate-500">
              {RISK_SEGMENTS.map((seg, idx) => (
                <span key={seg.label} className={idx === activeSegmentIdx ? "font-bold text-slate-100" : ""}>
                  {seg.label}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 输入与动作行 */}
      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="text"
          value={hostInput}
          onChange={(e) => setHostInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void handleDiagnose()}
          placeholder="域名或 IP，例如 example.com"
          className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
        />
        <input
          type="text"
          value={portInput}
          onChange={(e) => setPortInput(e.target.value)}
          placeholder="公网端口"
          className="w-28 rounded-xl border border-slate-700 bg-surface px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => void handleDiagnose()}
          disabled={diagLoading}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          <Globe2 className="h-3.5 w-3.5" />
          {diagLoading ? "检测中..." : "开始检测"}
        </button>
        <button
          type="button"
          onClick={() => void handleSpeedTest()}
          disabled={speedLoading}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
        >
          <Gauge className="h-3.5 w-3.5" />
          {speedLoading ? "测速中..." : "网页测速"}
        </button>
      </div>

      {/* 结论横幅 */}
      <div
        className={`rounded-xl border px-4 py-3 text-xs ${
          diagError
            ? "border-red-500/35 bg-red-500/10 text-red-500"
            : !diagResult
              ? "border-amber-500/30 bg-amber-500/10 text-slate-200"
              : diagResult.level === "ok"
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : diagResult.level === "error"
                  ? "border-red-500/35 bg-red-500/10 text-red-500"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-400"
        }`}
      >
        <div className="font-medium">
          {diagError
            ? `检测失败：${diagError}`
            : diagResult
              ? diagResult.summary
              : "还没有检测结论"}
        </div>
        {diagResult && diagResult.resolvedIps.length > 0 && (
          <div className="mt-1 font-mono text-[11px] opacity-85">
            DNS 解析：{diagResult.resolvedIps.join("、")}
          </div>
        )}
      </div>

      {/* 网页测速摘要（触发后展示） */}
      {(speedResult || speedError) && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            speedError
              ? "border-red-500/35 bg-red-500/10 text-red-500"
              : "border-accent-border bg-accent-soft text-slate-100"
          }`}
        >
          {speedError
            ? `网页测速失败：${speedError}`
            : speedResult && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">网页测速：{speedResult.message}</span>
                  <span className="font-mono text-[11px] text-slate-400">
                    {speedResult.url} · {(speedResult.sizeBytes / 1024).toFixed(1)} KB
                  </span>
                </div>
              )}
        </div>
      )}

      {/* 3 个核心 KPI 卡 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-800 bg-surface px-5 py-4">
          <div className="font-mono text-xl font-bold text-slate-100">
            {diagResult ? `${reachableNodes} / ${totalNodes}` : "—"}
          </div>
          <div className="mt-1 text-xs text-slate-500">多地 Ping / TCP 通</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-surface px-5 py-4">
          <div className="font-mono text-xl font-bold text-slate-100">
            {diagResult?.domesticAvgMs !== null && diagResult?.domesticAvgMs !== undefined
              ? `${diagResult.domesticAvgMs} ms`
              : "—"}
          </div>
          <div className="mt-1 text-xs text-slate-500">国内平均 ms</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-surface px-5 py-4">
          <div className="font-mono text-xl font-bold text-slate-100">
            {diagResult?.overseasAvgMs !== null && diagResult?.overseasAvgMs !== undefined
              ? `${diagResult.overseasAvgMs} ms`
              : "—"}
          </div>
          <div className="mt-1 text-xs text-slate-500">海外平均 ms</div>
        </div>
      </div>

      {/* 多地延迟可视化 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-bold text-slate-100">多地延迟</span>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1">
              <i className="h-2 w-2 rounded-full bg-emerald-500" />
              {"< 80ms"}
            </span>
            <span className="inline-flex items-center gap-1">
              <i className="h-2 w-2 rounded-full bg-lime-500" />
              {"< 160ms"}
            </span>
            <span className="inline-flex items-center gap-1">
              <i className="h-2 w-2 rounded-full bg-amber-500" />
              {"< 300ms"}
            </span>
            <span className="inline-flex items-center gap-1">
              <i className="h-2 w-2 rounded-full bg-orange-500" />
              {"< 500ms"}
            </span>
            <span className="inline-flex items-center gap-1">
              <i className="h-2 w-2 rounded-full bg-rose-500" />
              更慢或不通
            </span>
          </div>
        </div>

        <div className="space-y-4">
          {REGION_ORDER.map((region) => {
            const list = groupedNodes[region] ?? [];
            return (
              <div key={region} className="space-y-2">
                {list.length === 0 ? (
                  <div className="flex items-center gap-4">
                    <div className="w-28 shrink-0">
                      <div className="text-xs font-medium text-slate-200">{region}</div>
                      <div className="text-[11px] text-slate-500">等待检测</div>
                    </div>
                    <div className="h-2 flex-1 rounded-full bg-elevated" />
                    <span className="w-16 shrink-0 text-right font-mono text-xs text-slate-500">—</span>
                  </div>
                ) : (
                  list.map((node) => (
                    <div key={`${region}-${node.label}-${node.target}`} className="flex items-center gap-4">
                      <div className="w-28 shrink-0">
                        <div className="text-xs font-medium text-slate-200">
                          {region} · {node.label}
                        </div>
                        <div className="truncate font-mono text-[10px] text-slate-500" title={node.message}>
                          {node.target}
                        </div>
                      </div>
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-elevated">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${latencyBarColor(
                            node.latencyMs,
                            node.reachable,
                          )}`}
                          style={{ width: `${latencyBarWidth(node.latencyMs, node.reachable)}%` }}
                        />
                      </div>
                      <span
                        className={`w-16 shrink-0 text-right font-mono text-xs ${
                          node.reachable ? "text-slate-200" : "text-rose-500"
                        }`}
                      >
                        {node.reachable && node.latencyMs !== null ? `${node.latencyMs} ms` : "不通"}
                      </span>
                    </div>
                  ))
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
