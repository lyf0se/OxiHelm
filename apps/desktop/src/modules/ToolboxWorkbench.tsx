import { useCallback, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import {
  Activity,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  KeyRound,
  Lock,
  MapPin,
  MessageSquare,
  Network,
  QrCode,
  RefreshCw,
  Regex,
  Search,
  ShieldCheck,
  Skull,
  Wand2,
  Wrench,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import { AddressGenPanel } from "./toolbox/AddressGenPanel";
import { NetworkCheckPanel } from "./toolbox/NetworkCheckPanel";
import { QrCodePanel } from "./toolbox/QrCodePanel";
import { WechatMultiPanel } from "./toolbox/WechatMultiPanel";
import type {
  HashDigestResult,
  JwtDecodeResult,
  PortProcessInfo,
  RiskAssessInput,
  RiskAssessment,
  TotpEphemeralResult,
} from "../types/oxihelm";

type ToolboxTab =
  | "wechat"
  | "ports"
  | "totp"
  | "qrcode"
  | "address"
  | "network"
  | "codec"
  | "crypto"
  | "timestamp"
  | "regex";

const QUICK_PORTS = [3000, 5173, 5174, 8080, 8000, 3306, 6379, 9000];

const REGEX_PRESETS: { label: string; pattern: string; sample: string }[] = [
  { label: "邮箱", pattern: "[\\w.+-]+@[\\w-]+\\.[\\w.-]+", sample: "联系我们：dev@oxihelm.local 或 ops@example.com" },
  { label: "IPv4", pattern: "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b", sample: "节点：127.0.0.1、10.0.8.12、192.168.1.99" },
  { label: "URL", pattern: "https?:\\/\\/[^\\s]+", sample: "文档 https://example.com/docs 与 http://localhost:3000" },
  { label: "UUID", pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", sample: "id=550e8400-e29b-41d4-a716-446655440000" },
  { label: "手机号", pattern: "1[3-9]\\d{9}", sample: "测试号码：13800138000，备用 18612345678" },
  { label: "中文", pattern: "[\\u4e00-\\u9fa5]+", sample: "OxiHelm 锈舵 本地安全工作台 v1" },
];

const TOOL_GROUPS: {
  id: string;
  label: string;
  items: { id: ToolboxTab; label: string; icon: typeof Activity }[];
}[] = [
  {
    id: "ops",
    label: "日常办公",
    items: [
      { id: "wechat", label: "微信多开", icon: MessageSquare },
      { id: "ports", label: "清除端口", icon: Activity },
      { id: "totp", label: "2FA 验证器", icon: KeyRound },
      { id: "qrcode", label: "二维码", icon: QrCode },
      { id: "address", label: "地址生成器", icon: MapPin },
      { id: "network", label: "网络检测", icon: Network },
    ],
  },
  {
    id: "sec",
    label: "安全与加密",
    items: [
      { id: "crypto", label: "JWT · 哈希 · 密钥", icon: ShieldCheck },
    ],
  },
  {
    id: "dev",
    label: "开发转换",
    items: [
      { id: "codec", label: "编解码 & JSON", icon: Code2 },
      { id: "timestamp", label: "时间戳转换", icon: Clock },
      { id: "regex", label: "正则测试", icon: Regex },
    ],
  },
];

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

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUtf8(b64: string): string {
  const binary = atob(b64.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function formatTotpDisplay(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

interface ToolboxWorkbenchProps {
  onNotify: (msg: string) => void;
}

/**
 * 本地离线工具箱：左侧 192px 可折叠分类目录树 + 右侧原地切换精修工作区。
 */
export function ToolboxWorkbench({ onNotify }: ToolboxWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<ToolboxTab>("ports");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [treeQuery, setTreeQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    ops: true,
    sec: true,
    dev: true,
  });

  // --- 端口查杀 ---
  const [ports, setPorts] = useState<PortProcessInfo[]>([]);
  const [selectedPort, setSelectedPort] = useState<number | null>(null);
  const [portQuery, setPortQuery] = useState("");
  const [portsLoading, setPortsLoading] = useState(false);
  const [portsError, setPortsError] = useState<string | null>(null);
  const [pendingKill, setPendingKill] = useState<{
    entry: PortProcessInfo;
    force: boolean;
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);

  // --- 2FA 验证器（纯本地即时生成） ---
  const [instantTotpInput, setInstantTotpInput] = useState("");
  const [instantTotpResult, setInstantTotpResult] = useState<TotpEphemeralResult | null>(null);
  const [instantTotpQrUrl, setInstantTotpQrUrl] = useState<string | null>(null);
  const [instantTotpError, setInstantTotpError] = useState<string | null>(null);
  const [instantTotpLoading, setInstantTotpLoading] = useState(false);

  // --- 编解码 & JSON ---
  const [codecInput, setCodecInput] = useState('{"b":2,"a":"锈舵"}');
  const [codecOutput, setCodecOutput] = useState("");
  const [codecError, setCodecError] = useState<string | null>(null);
  const [tsInput, setTsInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  const [dateInput, setDateInput] = useState(() => new Date().toISOString());
  const [tsOutput, setTsOutput] = useState("");

  // --- JWT · 哈希 · 密钥 ---
  const [jwtInput, setJwtInput] = useState("");
  const [jwtResult, setJwtResult] = useState<JwtDecodeResult | null>(null);
  const [jwtError, setJwtError] = useState<string | null>(null);
  const [hashInput, setHashInput] = useState("");
  const [hashResult, setHashResult] = useState<HashDigestResult | null>(null);
  const [pwdLen, setPwdLen] = useState(20);
  const [pwdCount, setPwdCount] = useState(3);
  const [pwdUpper, setPwdUpper] = useState(true);
  const [pwdLower, setPwdLower] = useState(true);
  const [pwdDigits, setPwdDigits] = useState(true);
  const [pwdSymbols, setPwdSymbols] = useState(true);
  const [pwdList, setPwdList] = useState<string[]>([]);
  const [uuidList, setUuidList] = useState<string[]>([]);

  // --- 时间戳转换（独立工具） ---
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [unixValue, setUnixValue] = useState(() => String(Math.floor(Date.now() / 1000)));
  const [unixUnit, setUnixUnit] = useState<"s" | "ms">("s");
  const [isoInput, setIsoInput] = useState(() => new Date().toISOString().slice(0, 19).replace("T", " "));

  // --- 正则测试（独立工具） ---
  const [regexPattern, setRegexPattern] = useState("[\\w.+-]+@[\\w-]+\\.[\\w.-]+");
  const [regexFlags, setRegexFlags] = useState("g");
  const [regexText, setRegexText] = useState("联系邮箱：dev@oxihelm.local，备用：ops@example.com");

  useEffect(() => {
    if (activeTab !== "timestamp") return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeTab]);

  const parsedUnixDate = useMemo(() => {
    const raw = Number(unixValue.trim());
    if (!Number.isFinite(raw)) return null;
    const d = new Date(unixUnit === "s" ? raw * 1000 : raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [unixValue, unixUnit]);

  const parsedIsoMs = useMemo(() => {
    const raw = isoInput.trim();
    if (!raw) return null;
    const d = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }, [isoInput]);

  const regexEval = useMemo(() => {
    if (!regexPattern) return { matches: [] as RegExpExecArray[], error: null as string | null };
    try {
      const safeFlags = regexFlags.includes("g") ? regexFlags : `${regexFlags}g`;
      const re = new RegExp(regexPattern, safeFlags);
      const matches: RegExpExecArray[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(regexText)) !== null) {
        matches.push(m);
        if (m[0].length === 0) re.lastIndex += 1;
        if (matches.length >= 100) break;
      }
      return { matches, error: null };
    } catch (err) {
      return {
        matches: [] as RegExpExecArray[],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [regexPattern, regexFlags, regexText]);

  const filteredGroups = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    return TOOL_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter(
        (it) => !q || it.label.toLowerCase().includes(q) || g.label.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
  }, [treeQuery]);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        onNotify(`已复制${label}`);
      } catch {
        onNotify("复制失败，请手动选中复制");
      }
    },
    [onNotify],
  );

  const refreshPorts = useCallback(
    async (portOverride?: number | null, queryOverride?: string) => {
      const targetPort = portOverride !== undefined ? portOverride : selectedPort;
      const targetQuery = queryOverride !== undefined ? queryOverride : portQuery;
      setPortsLoading(true);
      setPortsError(null);
      try {
        const list = await oxiBridge.toolboxListPorts(targetPort, targetQuery);
        setPorts(list);
      } catch (err) {
        setPortsError(err instanceof Error ? err.message : String(err));
      } finally {
        setPortsLoading(false);
      }
    },
    [selectedPort, portQuery],
  );

  useEffect(() => {
    if (activeTab === "ports") {
      void refreshPorts();
    }
  }, [activeTab, refreshPorts]);

  const computeInstantTotp = useCallback(async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setInstantTotpError("请输入 Base32 密钥或 otpauth:// 链接");
      return;
    }
    setInstantTotpLoading(true);
    setInstantTotpError(null);
    try {
      const res = await oxiBridge.toolboxComputeTotpEphemeral(trimmed);
      setInstantTotpResult(res);
      try {
        const svg = await QRCode.toString(res.otpauthUri, {
          type: "svg",
          width: 180,
          errorCorrectionLevel: "M",
          margin: 1,
        });
        setInstantTotpQrUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      } catch {
        setInstantTotpQrUrl(null);
      }
    } catch (err) {
      setInstantTotpResult(null);
      setInstantTotpQrUrl(null);
      setInstantTotpError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstantTotpLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab !== "totp" || !instantTotpResult) return;
    const timer = window.setInterval(() => {
      setInstantTotpResult((prev) => {
        if (!prev) return null;
        if (prev.remainingSecs <= 1) {
          void computeInstantTotp(prev.secretBase32);
          return { ...prev, remainingSecs: 0 };
        }
        return { ...prev, remainingSecs: prev.remainingSecs - 1 };
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeTab, instantTotpResult?.secretBase32, computeInstantTotp]);

  const requestKill = async (entry: PortProcessInfo, force: boolean) => {
    const req: RiskAssessInput = {
      domain: "shell",
      command: force ? `kill -9 ${entry.pid}` : `kill ${entry.pid}`,
      env: "dev",
      targetName: `PID:${entry.pid}`,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingKill({ entry, force, request: req, assessment });
  };

  const confirmKill = async (confirmPhrase?: string) => {
    if (!pendingKill) return;
    const { entry, force } = pendingKill;
    setPendingKill(null);
    try {
      const res = await oxiBridge.toolboxKillProcess({
        pid: entry.pid,
        processName: entry.processName,
        force,
        confirmed: true,
        confirmPhrase: confirmPhrase ?? null,
      });
      onNotify(res.message);
      window.setTimeout(() => void refreshPorts(), 300);
    } catch (err) {
      setPortsError(err instanceof Error ? err.message : String(err));
    }
  };

  const runCodecAction = (
    action: "json_fmt" | "json_min" | "json_sort" | "b64_enc" | "b64_dec" | "url_enc" | "url_dec",
  ) => {
    setCodecError(null);
    try {
      if (action === "json_fmt") {
        setCodecOutput(JSON.stringify(JSON.parse(codecInput), null, 2));
      } else if (action === "json_min") {
        setCodecOutput(JSON.stringify(JSON.parse(codecInput)));
      } else if (action === "json_sort") {
        setCodecOutput(JSON.stringify(sortJsonKeys(JSON.parse(codecInput)), null, 2));
      } else if (action === "b64_enc") {
        setCodecOutput(utf8ToBase64(codecInput));
      } else if (action === "b64_dec") {
        setCodecOutput(base64ToUtf8(codecInput));
      } else if (action === "url_enc") {
        setCodecOutput(encodeURIComponent(codecInput));
      } else {
        setCodecOutput(decodeURIComponent(codecInput));
      }
    } catch (err) {
      setCodecError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTsToDate = () => {
    const raw = Number(tsInput.trim());
    if (!Number.isFinite(raw)) {
      setTsOutput("请输入有效的数字时间戳");
      return;
    }
    const ms = Math.abs(raw) >= 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) {
      setTsOutput("时间戳超出有效范围");
      return;
    }
    setTsOutput(`本地时间：${d.toLocaleString()}\nUTC / ISO：${d.toISOString()}`);
  };

  const handleDateToTs = () => {
    const d = new Date(dateInput.trim());
    if (Number.isNaN(d.getTime())) {
      setTsOutput("日期时间格式无效，示例：2026-12-21T12:00:00Z");
      return;
    }
    const ms = d.getTime();
    setTsOutput(`秒级时间戳：${Math.floor(ms / 1000)}\n毫秒时间戳：${ms}`);
  };

  const handleDecodeJwt = async () => {
    setJwtError(null);
    try {
      const res = await oxiBridge.toolboxDecodeJwt(jwtInput);
      setJwtResult(res);
    } catch (err) {
      setJwtResult(null);
      setJwtError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleComputeHashes = async () => {
    try {
      const res = await oxiBridge.toolboxComputeHashes(hashInput);
      setHashResult(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGeneratePasswords = async () => {
    try {
      const list = await oxiBridge.toolboxGeneratePasswords({
        length: pwdLen,
        count: pwdCount,
        uppercase: pwdUpper,
        lowercase: pwdLower,
        digits: pwdDigits,
        symbols: pwdSymbols,
      });
      setPwdList(list);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateUuids = async () => {
    try {
      const list = await oxiBridge.toolboxGenerateUuids(5);
      setUuidList(list);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左侧可折叠分类目录树 */}
      <aside
        className={`flex shrink-0 flex-col border-r border-slate-800 bg-panel transition-all duration-150 ${
          sidebarOpen ? "w-48" : "w-0 overflow-hidden border-r-0"
        }`}
      >
        <div className="flex items-center gap-2 px-3.5 pt-3.5 pb-2">
          <Wrench className="h-4 w-4 text-accent" />
          <span className="text-sm font-bold text-slate-100">工具箱</span>
        </div>

        <div className="border-b border-slate-800 px-2.5 pb-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={treeQuery}
              onChange={(e) => setTreeQuery(e.target.value)}
              placeholder="搜索工具箱"
              className="w-full rounded-lg border border-slate-800 bg-elevated/60 py-1.5 pl-8 pr-2 text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
            />
          </div>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto px-2 py-2.5 text-xs">
          {filteredGroups.map((group) => {
            const open = Boolean(expandedGroups[group.id]);
            return (
              <div key={group.id}>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedGroups((prev) => ({ ...prev, [group.id]: !open }))
                  }
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-elevated/50 hover:text-slate-200"
                >
                  <span>{group.label}</span>
                  {open ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
                {open && (
                  <div className="mt-0.5 space-y-0.5 pl-3">
                    {group.items.map(({ id, label, icon: Icon }) => {
                      const active = activeTab === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setActiveTab(id)}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                            active
                              ? "bg-elevated font-semibold text-slate-100"
                              : "text-slate-400 hover:bg-elevated/60 hover:text-slate-100"
                          }`}
                        >
                          <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? "text-accent" : ""}`} />
                          <span className="truncate">{label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </aside>

      {/* 目录折叠悬浮小圆钮 */}
      <button
        type="button"
        title={sidebarOpen ? "折叠工具目录" : "展开工具目录"}
        onClick={() => setSidebarOpen((v) => !v)}
        style={{ left: sidebarOpen ? 180 : 4 }}
        className="absolute top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full border border-slate-700 bg-panel text-slate-400 shadow-xs transition hover:border-accent hover:text-accent"
      >
        {sidebarOpen ? (
          <ChevronLeft className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
      </button>

      {/* 右侧主工作区 */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-canvas/45 p-6">
        <div className="mx-auto max-w-5xl space-y-4">
          {/* 0. 微信多开 */}
          {activeTab === "wechat" && <WechatMultiPanel onNotify={onNotify} />}

          {/* 1. 清除端口（独立检索卡 + 6 列数据表） */}
          {activeTab === "ports" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-lg font-bold text-slate-100">清除端口</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    快速查询本机端口占用进程，一键结束残留服务，解决「Address already in use」冲突；强杀 -9 须输入 PID 口令解锁。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshPorts()}
                  disabled={portsLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${portsLoading ? "animate-spin" : ""}`} />
                  刷新
                </button>
              </div>

              {/* 紧凑单行过滤条 + 常用端口胶囊 */}
              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  <div className="relative min-w-60 flex-1">
                    <Search className="pointer-events-none absolute left-3 top-2 h-3.5 w-3.5 text-slate-500" />
                    <input
                      type="text"
                      value={portQuery}
                      onChange={(e) => setPortQuery(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void refreshPorts()}
                      placeholder="过滤端口 / PID / 进程名..."
                      className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-9 pr-3 text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshPorts()}
                    className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                  >
                    查询
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="mr-0.5 text-slate-500">常用端口：</span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPort(null);
                      void refreshPorts(null, portQuery);
                    }}
                    className={`rounded-md border px-2 py-0.5 font-medium transition ${
                      selectedPort === null
                        ? "border-accent-border bg-accent-soft text-accent"
                        : "border-slate-800 bg-panel text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    全部端口
                  </button>
                  {QUICK_PORTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => {
                        setSelectedPort(p);
                        void refreshPorts(p, portQuery);
                      }}
                      className={`rounded-md border px-2 py-0.5 font-mono tabular-nums transition ${
                        selectedPort === p
                          ? "border-accent-border bg-accent-soft font-semibold text-accent"
                          : "border-slate-800 bg-panel text-slate-400 hover:text-slate-100"
                      }`}
                    >
                      :{p}
                    </button>
                  ))}
                </div>
              </div>

              {portsError && (
                <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-xs text-red-400">
                  {portsError}
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-800 bg-surface">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-slate-800 bg-elevated/70 text-[11px] text-slate-500">
                    <tr>
                      <th className="px-4 py-2 font-medium">端口</th>
                      <th className="px-4 py-2 font-medium">进程名</th>
                      <th className="px-4 py-2 font-medium">PID</th>
                      <th className="px-4 py-2 font-medium">本地地址</th>
                      <th className="px-4 py-2 font-medium">协议</th>
                      <th className="px-4 py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {ports.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                          {portsLoading ? "正在扫描本机监听端口..." : "未找到匹配的监听端口"}
                        </td>
                      </tr>
                    ) : (
                      ports.map((entry) => (
                        <tr
                          key={`${entry.localAddr}-${entry.port}-${entry.pid}`}
                          className="transition hover:bg-elevated/40"
                        >
                          <td className="px-4 py-2 font-mono tabular-nums font-semibold text-slate-100">
                            :{entry.port}
                          </td>
                          <td className="px-4 py-2 font-medium text-slate-200">
                            {entry.processName}
                          </td>
                          <td className="px-4 py-2 font-mono tabular-nums text-slate-400">
                            {entry.pid}
                          </td>
                          <td className="px-4 py-2 font-mono tabular-nums text-slate-400">
                            {entry.localAddr}
                          </td>
                          <td className="px-4 py-2">
                            <span className="font-mono text-[10px] text-slate-500">
                              {entry.protocol}
                            </span>
                          </td>
                          <td className="px-4 py-2 text-right">
                            {entry.isProtected ? (
                              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                                <Lock className="h-3 w-3" />
                                系统保护
                              </span>
                            ) : (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, false)}
                                  className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-[11px] font-medium text-slate-300 transition hover:border-slate-600 hover:bg-elevated hover:text-slate-100"
                                >
                                  优雅结束
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, true)}
                                  className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-transparent px-2.5 py-1 text-[11px] font-medium text-red-400 transition hover:bg-red-600 hover:text-white"
                                >
                                  <Skull className="h-3 w-3" />
                                  强杀 -9
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 2. 2FA 验证器（临时即时生成卡 + 加密保险库账号管理） */}
          {activeTab === "totp" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-slate-100">2FA 验证器</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  输入双重密钥，在本机生成 TOTP 验证码。密钥不会上传，验证码同时用二维码出示。
                </p>
              </div>

              {/* 即时 2FA 生成器双栏卡 */}
              <div className="rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-100">2FA 密钥</span>
                      <button
                        type="button"
                        onClick={() => {
                          setInstantTotpInput("JBSWY3DPEHPK3PXP");
                          setInstantTotpError(null);
                        }}
                        className="font-medium text-slate-400 underline underline-offset-2 hover:text-accent"
                      >
                        填入演示密钥
                      </button>
                    </div>
                    <textarea
                      rows={8}
                      value={instantTotpInput}
                      onChange={(e) => setInstantTotpInput(e.target.value)}
                      placeholder="BK5V TVQ7 D2RB..."
                      className="min-h-52 flex-1 resize-none rounded-xl border border-slate-700 bg-panel p-3.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    {instantTotpError && (
                      <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-xs text-red-500">
                        {instantTotpError}
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={instantTotpLoading}
                      onClick={() => void computeInstantTotp(instantTotpInput)}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-accent py-2.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${instantTotpLoading ? "animate-spin" : ""}`} />
                      提交
                    </button>
                  </div>

                  <div className="flex flex-col gap-2.5">
                    <div className="text-xs font-bold text-slate-100">2FA 验证码</div>
                    <div className="flex h-20 items-center justify-between rounded-xl border border-slate-700 bg-panel px-4">
                      {instantTotpResult ? (
                        <>
                          <span
                            className={`font-mono text-2xl font-bold tracking-widest ${
                              instantTotpResult.remainingSecs <= 5 ? "text-red-500" : "text-slate-100"
                            }`}
                          >
                            {formatTotpDisplay(instantTotpResult.code)}
                          </span>
                          <span className="text-xs text-slate-500">
                            {instantTotpResult.remainingSecs}s 后刷新
                          </span>
                        </>
                      ) : (
                        <span className="font-mono text-xs text-slate-500">ABC | 2FA Code</span>
                      )}
                    </div>

                    <div className="flex min-h-36 flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/35 p-4 text-center">
                      {instantTotpQrUrl ? (
                        <>
                          <div className="rounded-lg bg-white p-2 shadow-xs">
                            <img
                              src={instantTotpQrUrl}
                              alt="2FA 绑定二维码"
                              className="h-32 w-32 object-contain"
                            />
                          </div>
                          <span className="text-[11px] text-slate-500">
                            离线生成 · 兼容 Google / Microsoft Authenticator
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-700 bg-panel text-slate-400">
                            <KeyRound className="h-4 w-4" />
                          </span>
                          <span className="text-xs text-slate-500">
                            提交密钥后，这里会显示验证码和二维码
                          </span>
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={!instantTotpResult}
                      onClick={() =>
                        instantTotpResult && void copyText(instantTotpResult.code, "临时 2FA 验证码")
                      }
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-slate-600/80 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-600 disabled:opacity-45"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制
                    </button>
                  </div>
                </div>
                <p className="mt-3 text-[11px] text-slate-500">
                  兼容 Google Authenticator、Microsoft Authenticator 等 30 秒动态口令，也可以直接粘贴 otpauth:// 链接。
                </p>
              </div>
            </div>
          )}

          {/* 2.5 纯离线二维码 */}
          {activeTab === "qrcode" && <QrCodePanel onNotify={onNotify} />}

          {/* 2.6 纯离线随机地址生成器 */}
          {activeTab === "address" && <AddressGenPanel onNotify={onNotify} />}

          {/* 3. 编解码 & JSON */}
          {activeTab === "codec" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-slate-100">编解码 &amp; JSON</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  100% 离线 JSON 格式化/排序、Base64 / URL 编解码与时间戳互转。
                </p>
              </div>

              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-100">JSON / Base64 / URL 转换</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      ["json_fmt", "JSON 格式化"],
                      ["json_min", "JSON 压缩"],
                      ["json_sort", "按键排序"],
                      ["b64_enc", "Base64 编码"],
                      ["b64_dec", "Base64 解码"],
                      ["url_enc", "URL 编码"],
                      ["url_dec", "URL 解码"],
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() =>
                          runCodecAction(
                            id as
                              | "json_fmt"
                              | "json_min"
                              | "json_sort"
                              | "b64_enc"
                              | "b64_dec"
                              | "url_enc"
                              | "url_dec",
                          )
                        }
                        className="rounded-lg border border-slate-800 bg-elevated/60 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <div className="mb-1 text-[11px] text-slate-500">输入文本</div>
                    <textarea
                      value={codecInput}
                      onChange={(e) => setCodecInput(e.target.value)}
                      rows={9}
                      className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
                      <span>转换结果</span>
                      {codecOutput && (
                        <button
                          type="button"
                          onClick={() => void copyText(codecOutput, "转换结果")}
                          className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"
                        >
                          <Copy className="h-3 w-3" /> 复制
                        </button>
                      )}
                    </div>
                    <textarea
                      readOnly
                      value={codecOutput}
                      rows={9}
                      className="w-full rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-accent outline-none"
                    />
                  </div>
                </div>

                {codecError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                    解析错误：{codecError}
                  </div>
                )}
              </div>

              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                <h3 className="text-sm font-bold text-slate-100">Unix 时间戳互转</h3>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={tsInput}
                      onChange={(e) => setTsInput(e.target.value)}
                      placeholder="秒或毫秒时间戳"
                      className="flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={handleTsToDate}
                      className="rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
                    >
                      转日期
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={dateInput}
                      onChange={(e) => setDateInput(e.target.value)}
                      placeholder="ISO / 本地日期时间"
                      className="flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={handleDateToTs}
                      className="rounded-lg border border-accent-border bg-accent-soft px-3 py-2 text-xs font-semibold text-accent hover:brightness-95"
                    >
                      转时间戳
                    </button>
                  </div>
                </div>
                {tsOutput && (
                  <pre className="rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-accent">
                    {tsOutput}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* 4. JWT · 哈希 · 密钥 */}
          {activeTab === "crypto" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-slate-100">JWT · 哈希 · 密钥</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  全部由 Rust 本地加密原语离线完成，杜绝将敏感令牌或密码粘贴至在线网站。
                </p>
              </div>

              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-100">JWT 离线解码</h3>
                  <button
                    type="button"
                    onClick={() => void handleDecodeJwt()}
                    className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover"
                  >
                    解码 JWT
                  </button>
                </div>
                <textarea
                  value={jwtInput}
                  onChange={(e) => setJwtInput(e.target.value)}
                  rows={3}
                  placeholder="粘贴 JWT 字符串（支持自动剥离 Bearer 前缀）"
                  className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                {jwtError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                    {jwtError}
                  </div>
                )}
                {jwtResult && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
                        算法：{jwtResult.algorithm ?? "未知"}
                      </span>
                      {jwtResult.expired !== null && jwtResult.expired !== undefined && (
                        <span
                          className={`rounded-full px-2.5 py-0.5 font-semibold ${
                            jwtResult.expired
                              ? "bg-red-500/15 text-red-400"
                              : "bg-accent-soft text-accent"
                          }`}
                        >
                          {jwtResult.remainingHint ?? (jwtResult.expired ? "已过期" : "有效")}
                        </span>
                      )}
                      {jwtResult.expiresAt && (
                        <span className="text-slate-500">过期时间：{jwtResult.expiresAt}</span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <pre className="overflow-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-sky-400">
                        {JSON.stringify(jwtResult.header, null, 2)}
                      </pre>
                      <pre className="overflow-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-accent">
                        {JSON.stringify(jwtResult.payload, null, 2)}
                      </pre>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-100">
                    文本哈希摘要（SHA-1 / SHA-256 / SHA-512）
                  </h3>
                  <button
                    type="button"
                    onClick={() => void handleComputeHashes()}
                    className="rounded-lg border border-accent-border bg-accent-soft px-3.5 py-1.5 text-xs font-semibold text-accent hover:brightness-95"
                  >
                    计算摘要
                  </button>
                </div>
                <input
                  type="text"
                  value={hashInput}
                  onChange={(e) => setHashInput(e.target.value)}
                  placeholder="输入任意 UTF-8 文本..."
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                {hashResult && (
                  <div className="space-y-2 text-xs">
                    {[
                      ["SHA-1", hashResult.sha1],
                      ["SHA-256", hashResult.sha256],
                      ["SHA-512", hashResult.sha512],
                    ].map(([label, digest]) => (
                      <div
                        key={label}
                        className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-code px-3 py-2"
                      >
                        <span className="w-16 shrink-0 font-semibold text-slate-500">{label}</span>
                        <code className="flex-1 truncate font-mono text-accent">{digest}</code>
                        <button
                          type="button"
                          onClick={() => void copyText(digest, `${label} 摘要`)}
                          className="text-slate-400 hover:text-slate-100"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-100">安全随机密码（OsRng）</h3>
                    <button
                      type="button"
                      onClick={() => void handleGeneratePasswords()}
                      className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover"
                    >
                      <Wand2 className="h-3.5 w-3.5" />
                      生成密码
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
                    <label className="flex items-center gap-1">
                      长度
                      <input
                        type="number"
                        min={6}
                        max={128}
                        value={pwdLen}
                        onChange={(e) => setPwdLen(Number(e.target.value))}
                        className="w-14 rounded-lg border border-slate-700 bg-panel px-1.5 py-0.5 text-center text-slate-100"
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      数量
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={pwdCount}
                        onChange={(e) => setPwdCount(Number(e.target.value))}
                        className="w-12 rounded-lg border border-slate-700 bg-panel px-1.5 py-0.5 text-center text-slate-100"
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdUpper} onChange={(e) => setPwdUpper(e.target.checked)} className="accent-accent" />
                      大写
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdLower} onChange={(e) => setPwdLower(e.target.checked)} className="accent-accent" />
                      小写
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdDigits} onChange={(e) => setPwdDigits(e.target.checked)} className="accent-accent" />
                      数字
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdSymbols} onChange={(e) => setPwdSymbols(e.target.checked)} className="accent-accent" />
                      符号
                    </label>
                  </div>
                  {pwdList.length > 0 && (
                    <div className="space-y-1.5">
                      {pwdList.map((p, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-code px-3 py-1.5 font-mono text-xs text-slate-100"
                        >
                          <span className="truncate">{p}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(p, "密码")}
                            className="text-slate-400 hover:text-slate-100"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-100">UUID v4 批量生成</h3>
                    <button
                      type="button"
                      onClick={() => void handleGenerateUuids()}
                      className="rounded-lg border border-accent-border bg-accent-soft px-3 py-1.5 text-xs font-semibold text-accent hover:brightness-95"
                    >
                      生成 5 个
                    </button>
                  </div>
                  {uuidList.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
                      点击右上角生成随机 UUID v4
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {uuidList.map((u) => (
                        <div
                          key={u}
                          className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-code px-3 py-1.5 font-mono text-xs text-accent"
                        >
                          <span className="truncate">{u}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(u, "UUID")}
                            className="text-slate-400 hover:text-slate-100"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 5. 网络检测 */}
          {activeTab === "network" && <NetworkCheckPanel onNotify={onNotify} />}
          {/* 6. 时间戳转换（独立纯离线高频工具） */}
          {activeTab === "timestamp" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-slate-100">时间戳转换</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  实时 Unix 时钟与本地 / UTC / ISO 日期格式双向即时换算。
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-surface px-4 py-3">
                  <div>
                    <div className="text-[11px] text-slate-500">当前秒级时间戳</div>
                    <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-slate-100">
                      {Math.floor(nowMs / 1000)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(String(Math.floor(nowMs / 1000)), "秒级时间戳")}
                    className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:bg-elevated"
                  >
                    复制
                  </button>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-surface px-4 py-3">
                  <div>
                    <div className="text-[11px] text-slate-500">当前毫秒时间戳</div>
                    <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-slate-100">
                      {nowMs}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(String(nowMs), "毫秒时间戳")}
                    className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:bg-elevated"
                  >
                    复制
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-slate-100">时间戳 → 日期</span>
                    <div className="flex rounded-lg bg-elevated p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setUnixUnit("s")}
                        className={`rounded px-2 py-0.5 font-medium ${
                          unixUnit === "s" ? "bg-panel text-slate-100 shadow-xs" : "text-slate-400"
                        }`}
                      >
                        秒
                      </button>
                      <button
                        type="button"
                        onClick={() => setUnixUnit("ms")}
                        className={`rounded px-2 py-0.5 font-medium ${
                          unixUnit === "ms" ? "bg-panel text-slate-100 shadow-xs" : "text-slate-400"
                        }`}
                      >
                        毫秒
                      </button>
                    </div>
                  </div>
                  <input
                    type="text"
                    value={unixValue}
                    onChange={(e) => setUnixValue(e.target.value)}
                    placeholder="输入 Unix 时间戳"
                    className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  {parsedUnixDate ? (
                    <div className="space-y-1.5 rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">本地时间</span>
                        <span className="tabular-nums text-slate-100">
                          {parsedUnixDate.toLocaleString()}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">ISO 8601</span>
                        <span className="tabular-nums text-slate-100">
                          {parsedUnixDate.toISOString()}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">UTC</span>
                        <span className="tabular-nums text-slate-100">
                          {parsedUnixDate.toUTCString()}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-red-400">请输入合法的数字时间戳</div>
                  )}
                </div>

                <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                  <div className="text-sm font-bold text-slate-100">日期 → 时间戳</div>
                  <input
                    type="text"
                    value={isoInput}
                    onChange={(e) => setIsoInput(e.target.value)}
                    placeholder="例如：2026-12-21 18:30:00"
                    className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  {parsedIsoMs !== null ? (
                    <div className="space-y-1.5 rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">秒 (s)</span>
                        <span className="tabular-nums text-slate-100">
                          {Math.floor(parsedIsoMs / 1000)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">毫秒 (ms)</span>
                        <span className="tabular-nums text-slate-100">{parsedIsoMs}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-red-400">无法解析当前日期格式</div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 7. 正则测试（独立纯离线高频工具） */}
          {activeTab === "regex" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-slate-100">正则测试</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  实时匹配文本、展示捕获组并内置常用规则模板。
                </p>
              </div>

              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-slate-500">常用预设：</span>
                  {REGEX_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => {
                        setRegexPattern(p.pattern);
                        setRegexText(p.sample);
                      }}
                      className="rounded-md border border-slate-800 bg-panel px-2 py-0.5 text-slate-400 transition hover:border-accent-border hover:text-accent"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={regexPattern}
                    onChange={(e) => setRegexPattern(e.target.value)}
                    placeholder="输入正则表达式..."
                    aria-label="正则表达式"
                    className="min-w-60 flex-1 rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <div className="flex items-center gap-1 rounded-lg border border-slate-700 bg-code px-2 py-1 text-xs">
                    {(["g", "i", "m"] as const).map((flag) => {
                      const on = regexFlags.includes(flag);
                      return (
                        <button
                          key={flag}
                          type="button"
                          onClick={() =>
                            setRegexFlags((prev) =>
                              prev.includes(flag) ? prev.replace(flag, "") : `${prev}${flag}`,
                            )
                          }
                          className={`rounded px-1.5 py-0.5 font-mono font-bold ${
                            on ? "bg-accent-soft text-accent" : "text-slate-500"
                          }`}
                        >
                          {flag}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {regexEval.error && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                    正则语法错误：{regexEval.error}
                  </div>
                )}

                <textarea
                  rows={5}
                  value={regexText}
                  onChange={(e) => setRegexText(e.target.value)}
                  placeholder="在此粘贴待测试文本..."
                  className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-200">
                    匹配结果（{regexEval.matches.length} 项）
                  </div>
                  {regexEval.matches.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-500">
                      未命中任何匹配
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {regexEval.matches.map((m, idx) => (
                        <span
                          key={`${idx}-${m.index}`}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 font-mono text-xs text-accent"
                        >
                          <span className="text-[10px] opacity-70">#{idx + 1}</span>
                          <span>{m[0]}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 终止进程安全风控确认弹窗 */}
      {pendingKill && (
        <RiskConfirmModal
          request={pendingKill.request}
          assessment={pendingKill.assessment}
          onCancel={() => setPendingKill(null)}
          onConfirm={(phrase) => void confirmKill(phrase)}
        />
      )}
    </div>
  );
}
