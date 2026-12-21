import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Code2,
  Copy,
  KeyRound,
  Link2,
  Network,
  Plus,
  RefreshCw,
  ShieldCheck,
  Skull,
  Trash2,
  Wand2,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  HashDigestResult,
  JwtDecodeResult,
  PortProcessInfo,
  RiskAssessInput,
  RiskAssessment,
  TcpProbeResult,
  TotpAlgorithm,
  TotpCodeSnapshot,
} from "../types/oxihelm";

type ToolboxTab = "ports" | "totp" | "codec" | "crypto" | "network";

const QUICK_PORTS = [3000, 5173, 8080, 3306, 6379, 9000];

const TABS: { id: ToolboxTab; label: string; icon: typeof Activity }[] = [
  { id: "ports", label: "端口查杀", icon: Activity },
  { id: "totp", label: "2FA 验证器", icon: KeyRound },
  { id: "codec", label: "编解码 & JSON", icon: Code2 },
  { id: "crypto", label: "JWT · 哈希 · 密钥", icon: ShieldCheck },
  { id: "network", label: "网络探测", icon: Network },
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
 * OxiHelm（锈舵）本地离线工具箱工作台（Phase 2.1）。
 * 100% 本地零遥测运行：端口查杀、加密 2FA TOTP、编解码、JWT/哈希/密钥与 TCP 探测。
 */
export function ToolboxWorkbench({ onNotify }: ToolboxWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<ToolboxTab>("ports");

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

  // --- 2FA 验证器 ---
  const [totpList, setTotpList] = useState<TotpCodeSnapshot[]>([]);
  const [totpError, setTotpError] = useState<string | null>(null);
  const [otpUriInput, setOtpUriInput] = useState("");
  const [issuer, setIssuer] = useState("");
  const [account, setAccount] = useState("");
  const [secretBase32, setSecretBase32] = useState("");
  const [totpAlgo, setTotpAlgo] = useState<TotpAlgorithm>("sha1");
  const [totpDigits, setTotpDigits] = useState(6);
  const [totpPeriod, setTotpPeriod] = useState(30);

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

  // --- 网络探测 ---
  const [probeHost, setProbeHost] = useState("127.0.0.1");
  const [probePort, setProbePort] = useState("3306");
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeResult, setProbeResult] = useState<TcpProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        onNotify(`已复制${label}`);
      } catch {
        onNotify(`复制失败，请手动选中复制`);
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

  const refreshTotp = useCallback(async () => {
    try {
      const list = await oxiBridge.toolboxListTotpCodes();
      setTotpList(list);
      setTotpError(null);
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (activeTab === "ports") {
      void refreshPorts();
    } else if (activeTab === "totp") {
      void refreshTotp();
    }
  }, [activeTab, refreshPorts, refreshTotp]);

  // 2FA 倒计时每秒递减，窗口到期时自动重新向 Rust 请求新口令
  useEffect(() => {
    if (activeTab !== "totp" || totpList.length === 0) return;
    const timer = window.setInterval(() => {
      let needReload = false;
      setTotpList((prev) =>
        prev.map((item) => {
          if (item.remainingSecs <= 1) {
            needReload = true;
            return { ...item, remainingSecs: 0 };
          }
          return { ...item, remainingSecs: item.remainingSecs - 1 };
        }),
      );
      if (needReload) {
        void refreshTotp();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeTab, totpList.length, refreshTotp]);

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

  const handleParseOtpAuth = async () => {
    if (!otpUriInput.trim()) return;
    setTotpError(null);
    try {
      const parsed = await oxiBridge.toolboxParseOtpAuthUri(otpUriInput.trim());
      setIssuer(parsed.issuer);
      setAccount(parsed.account);
      setSecretBase32(parsed.secretBase32);
      setTotpAlgo(parsed.algorithm);
      setTotpDigits(parsed.digits);
      setTotpPeriod(parsed.period);
      onNotify(`已解析 ${parsed.issuer}（${parsed.account}）配置`);
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveTotp = async () => {
    setTotpError(null);
    try {
      await oxiBridge.toolboxSaveTotp({
        issuer,
        account,
        secretBase32,
        algorithm: totpAlgo,
        digits: totpDigits,
        period: totpPeriod,
      });
      setOtpUriInput("");
      setIssuer("");
      setAccount("");
      setSecretBase32("");
      await refreshTotp();
      onNotify("已加密保存 2FA 账号到本地保险库");
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTotp = async (id: string, name: string) => {
    try {
      await oxiBridge.toolboxDeleteTotp(id);
      await refreshTotp();
      onNotify(`已删除 2FA 账号「${name}」`);
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    }
  };

  const runCodecAction = (action: "json_fmt" | "json_min" | "json_sort" | "b64_enc" | "b64_dec" | "url_enc" | "url_dec") => {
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

  const handleProbeTcp = async (hostVal?: string, portVal?: string) => {
    const h = (hostVal ?? probeHost).trim();
    const p = Number((portVal ?? probePort).trim());
    if (!h || !Number.isInteger(p) || p <= 0 || p > 65535) {
      setProbeError("请输入合法的主机地址与端口号（1~65535）");
      return;
    }
    setProbeLoading(true);
    setProbeError(null);
    try {
      const res = await oxiBridge.toolboxProbeTcp(h, p, 3000);
      setProbeResult(res);
    } catch (err) {
      setProbeResult(null);
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbeLoading(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0F1115]">
      {/* 顶部子标签页栏 */}
      <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-[#13161C] px-5 py-2.5">
        <div className="flex items-center gap-1.5">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                    : "text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            );
          })}
        </div>
        <span className="text-[11px] text-slate-500">
          100% 本地离线运算 · 2FA 密钥经 AES-256-GCM 加密
        </span>
      </div>

      {/* 主体内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-5xl space-y-5">
          {/* 1. 端口查杀 */}
          {activeTab === "ports" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#161920] p-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPort(null);
                      void refreshPorts(null, portQuery);
                    }}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                      selectedPort === null
                        ? "bg-[#E06C3A] text-white"
                        : "bg-slate-800 text-slate-300 hover:bg-slate-700"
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
                      className={`rounded-lg px-2.5 py-1 font-mono text-xs ${
                        selectedPort === p
                          ? "bg-[#E06C3A] text-white"
                          : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      }`}
                    >
                      :{p}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={portQuery}
                    onChange={(e) => setPortQuery(e.target.value)}
                    placeholder="过滤端口 / PID / 进程名..."
                    className="w-52 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                  />
                  <button
                    type="button"
                    onClick={() => void refreshPorts()}
                    disabled={portsLoading}
                    className="flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${portsLoading ? "animate-spin" : ""}`} />
                    刷新
                  </button>
                </div>
              </div>

              {portsError && (
                <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
                  {portsError}
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#161920]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 bg-[#13161C] text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">协议</th>
                      <th className="px-4 py-2.5 font-medium">本地监听地址</th>
                      <th className="px-4 py-2.5 font-medium">端口</th>
                      <th className="px-4 py-2.5 font-medium">PID</th>
                      <th className="px-4 py-2.5 font-medium">进程名</th>
                      <th className="px-4 py-2.5 text-right font-medium">操作</th>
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
                        <tr key={`${entry.localAddr}-${entry.port}-${entry.pid}`} className="hover:bg-slate-800/40">
                          <td className="px-4 py-2.5 font-mono text-slate-400">{entry.protocol}</td>
                          <td className="px-4 py-2.5 font-mono text-slate-300">{entry.localAddr}</td>
                          <td className="px-4 py-2.5 font-mono font-semibold text-[#E06C3A]">
                            {entry.port}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-300">{entry.pid}</td>
                          <td className="px-4 py-2.5 text-slate-200">{entry.processName}</td>
                          <td className="px-4 py-2.5 text-right">
                            {entry.isProtected ? (
                              <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-[11px] text-slate-400">
                                系统保护
                              </span>
                            ) : (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, false)}
                                  className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20"
                                >
                                  优雅结束
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, true)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-300 hover:bg-red-500/20"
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

          {/* 2. 2FA 验证器 */}
          {activeTab === "totp" && (
            <div className="space-y-5">
              <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-4">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                  <Plus className="h-4 w-4 text-[#E06C3A]" />
                  添加加密 2FA 动态口令账号
                </div>

                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Link2 className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
                    <input
                      type="text"
                      value={otpUriInput}
                      onChange={(e) => setOtpUriInput(e.target.value)}
                      placeholder="粘贴 otpauth://totp/... URI 一键解析填充"
                      className="w-full rounded-lg border border-slate-700 bg-[#0F1115] py-2 pl-9 pr-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleParseOtpAuth()}
                    className="rounded-lg bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                  >
                    解析 URI
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <input
                    type="text"
                    value={issuer}
                    onChange={(e) => setIssuer(e.target.value)}
                    placeholder="签发方（如 GitHub）"
                    className="rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                  />
                  <input
                    type="text"
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    placeholder="账号（如 dev@example.com）"
                    className="rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                  />
                  <input
                    type="text"
                    value={secretBase32}
                    onChange={(e) => setSecretBase32(e.target.value)}
                    placeholder="Base32 密钥（加密落盘）"
                    className="rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3 text-xs text-slate-400">
                    <label className="flex items-center gap-1.5">
                      算法
                      <select
                        value={totpAlgo}
                        onChange={(e) => setTotpAlgo(e.target.value as TotpAlgorithm)}
                        className="rounded border border-slate-700 bg-[#0F1115] px-2 py-1 text-slate-200"
                      >
                        <option value="sha1">SHA-1</option>
                        <option value="sha256">SHA-256</option>
                        <option value="sha512">SHA-512</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-1.5">
                      位数
                      <select
                        value={totpDigits}
                        onChange={(e) => setTotpDigits(Number(e.target.value))}
                        className="rounded border border-slate-700 bg-[#0F1115] px-2 py-1 text-slate-200"
                      >
                        <option value={6}>6 位</option>
                        <option value={8}>8 位</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-1.5">
                      周期(秒)
                      <input
                        type="number"
                        min={15}
                        max={120}
                        value={totpPeriod}
                        onChange={(e) => setTotpPeriod(Number(e.target.value))}
                        className="w-16 rounded border border-slate-700 bg-[#0F1115] px-2 py-1 text-slate-200"
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSaveTotp()}
                    className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#ea7d4f]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    加密保存账号
                  </button>
                </div>

                {totpError && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                    {totpError}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {totpList.length === 0 ? (
                  <div className="col-span-full rounded-xl border border-dashed border-slate-800 p-10 text-center text-xs text-slate-500">
                    暂无 2FA 账号，粘贴 `otpauth://` URI 或手动填写密钥即可离线生成动态口令。
                  </div>
                ) : (
                  totpList.map((item) => {
                    const pct = Math.max(0, Math.min(100, (item.remainingSecs / item.period) * 100));
                    const urgent = item.remainingSecs <= 5;
                    return (
                      <div
                        key={item.id}
                        className="rounded-xl border border-slate-800 bg-[#161920] p-4"
                      >
                        <div className="flex items-start justify-between">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-slate-100">
                              {item.issuer}
                            </div>
                            <div className="truncate text-xs text-slate-400">{item.account}</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTotp(item.id, item.issuer)}
                            className="rounded p-1 text-slate-500 hover:bg-red-500/20 hover:text-red-400"
                            title="删除账号"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => void copyText(item.code, `${item.issuer} 动态口令`)}
                          className="mt-4 flex w-full items-center justify-between rounded-lg bg-[#0F1115] px-3 py-2.5 text-left hover:bg-slate-800/80"
                          title="点击复制动态口令"
                        >
                          <span
                            className={`font-mono text-2xl font-bold tracking-widest ${
                              urgent ? "text-red-400" : "text-[#E06C3A]"
                            }`}
                          >
                            {formatTotpDisplay(item.code)}
                          </span>
                          <Copy className="h-4 w-4 text-slate-500" />
                        </button>

                        <div className="mt-3 space-y-1">
                          <div className="flex justify-between text-[11px] text-slate-500">
                            <span>{item.digits} 位动态口令</span>
                            <span>{item.remainingSecs}s 后刷新</span>
                          </div>
                          <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
                            <div
                              className={`h-full transition-all duration-700 ${
                                urgent ? "bg-red-500" : "bg-[#E06C3A]"
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* 3. 编解码 & JSON */}
          {activeTab === "codec" && (
            <div className="space-y-5">
              <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">
                    JSON 格式化 / Base64 (UTF-8) / URL 编解码
                  </h3>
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
                        className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-[#E06C3A] hover:text-white"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <div className="mb-1 text-[11px] text-slate-400">输入文本</div>
                    <textarea
                      value={codecInput}
                      onChange={(e) => setCodecInput(e.target.value)}
                      rows={8}
                      className="w-full rounded-lg border border-slate-700 bg-[#0F1115] p-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                      <span>转换结果</span>
                      {codecOutput && (
                        <button
                          type="button"
                          onClick={() => void copyText(codecOutput, "转换结果")}
                          className="inline-flex items-center gap-1 text-[#E06C3A] hover:underline"
                        >
                          <Copy className="h-3 w-3" /> 复制
                        </button>
                      )}
                    </div>
                    <textarea
                      readOnly
                      value={codecOutput}
                      rows={8}
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-emerald-300 outline-none"
                    />
                  </div>
                </div>

                {codecError && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                    解析错误：{codecError}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                <h3 className="text-sm font-semibold text-slate-100">Unix 时间戳互转</h3>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={tsInput}
                      onChange={(e) => setTsInput(e.target.value)}
                      placeholder="秒或毫秒时间戳"
                      className="flex-1 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                    <button
                      type="button"
                      onClick={handleTsToDate}
                      className="rounded-lg bg-slate-800 px-3 py-2 text-xs text-slate-200 hover:bg-[#E06C3A]"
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
                      className="flex-1 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                    <button
                      type="button"
                      onClick={handleDateToTs}
                      className="rounded-lg bg-slate-800 px-3 py-2 text-xs text-slate-200 hover:bg-[#E06C3A]"
                    >
                      转时间戳
                    </button>
                  </div>
                </div>
                {tsOutput && (
                  <pre className="rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-emerald-300">
                    {tsOutput}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* 4. JWT · 哈希 · 密钥 */}
          {activeTab === "crypto" && (
            <div className="space-y-5">
              {/* JWT 解码 */}
              <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-100">JWT 离线解码</h3>
                  <button
                    type="button"
                    onClick={() => void handleDecodeJwt()}
                    className="rounded-lg bg-[#E06C3A] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f]"
                  >
                    解码 JWT
                  </button>
                </div>
                <textarea
                  value={jwtInput}
                  onChange={(e) => setJwtInput(e.target.value)}
                  rows={3}
                  placeholder="粘贴 JWT 字符串（支持自动剥离 Bearer 前缀）"
                  className="w-full rounded-lg border border-slate-700 bg-[#0F1115] p-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                />
                {jwtError && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                    {jwtError}
                  </div>
                )}
                {jwtResult && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-slate-200">
                        算法：{jwtResult.algorithm ?? "未知"}
                      </span>
                      {jwtResult.expired !== null && jwtResult.expired !== undefined && (
                        <span
                          className={`rounded-full px-2.5 py-0.5 font-medium ${
                            jwtResult.expired
                              ? "bg-red-500/20 text-red-300"
                              : "bg-emerald-500/20 text-emerald-300"
                          }`}
                        >
                          {jwtResult.remainingHint ?? (jwtResult.expired ? "已过期" : "有效")}
                        </span>
                      )}
                      {jwtResult.expiresAt && (
                        <span className="text-slate-400">过期时间：{jwtResult.expiresAt}</span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <pre className="overflow-auto rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-sky-300">
                        {JSON.stringify(jwtResult.header, null, 2)}
                      </pre>
                      <pre className="overflow-auto rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-emerald-300">
                        {JSON.stringify(jwtResult.payload, null, 2)}
                      </pre>
                    </div>
                  </div>
                )}
              </div>

              {/* 哈希摘要 */}
              <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-100">
                    文本哈希摘要（SHA-1 / SHA-256 / SHA-512）
                  </h3>
                  <button
                    type="button"
                    onClick={() => void handleComputeHashes()}
                    className="rounded-lg bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#E06C3A] hover:text-white"
                  >
                    计算摘要
                  </button>
                </div>
                <input
                  type="text"
                  value={hashInput}
                  onChange={(e) => setHashInput(e.target.value)}
                  placeholder="输入任意 UTF-8 文本..."
                  className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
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
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0B0D11] px-3 py-2"
                      >
                        <span className="w-16 shrink-0 font-semibold text-slate-400">{label}</span>
                        <code className="flex-1 truncate font-mono text-emerald-300">{digest}</code>
                        <button
                          type="button"
                          onClick={() => void copyText(digest, `${label} 摘要`)}
                          className="text-slate-400 hover:text-white"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 强密码 & UUID */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-100">
                      安全随机密码（OsRng）
                    </h3>
                    <button
                      type="button"
                      onClick={() => void handleGeneratePasswords()}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f]"
                    >
                      <Wand2 className="h-3.5 w-3.5" />
                      生成密码
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
                    <label className="flex items-center gap-1">
                      长度
                      <input
                        type="number"
                        min={6}
                        max={128}
                        value={pwdLen}
                        onChange={(e) => setPwdLen(Number(e.target.value))}
                        className="w-14 rounded border border-slate-700 bg-[#0F1115] px-1.5 py-0.5 text-center"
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
                        className="w-12 rounded border border-slate-700 bg-[#0F1115] px-1.5 py-0.5 text-center"
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdUpper} onChange={(e) => setPwdUpper(e.target.checked)} />
                      大写
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdLower} onChange={(e) => setPwdLower(e.target.checked)} />
                      小写
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdDigits} onChange={(e) => setPwdDigits(e.target.checked)} />
                      数字
                    </label>
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={pwdSymbols} onChange={(e) => setPwdSymbols(e.target.checked)} />
                      符号
                    </label>
                  </div>
                  {pwdList.length > 0 && (
                    <div className="space-y-1.5">
                      {pwdList.map((p, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[#0B0D11] px-3 py-1.5 font-mono text-xs text-slate-100"
                        >
                          <span className="truncate">{p}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(p, "密码")}
                            className="text-slate-400 hover:text-white"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-100">UUID v4 批量生成</h3>
                    <button
                      type="button"
                      onClick={() => void handleGenerateUuids()}
                      className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#E06C3A] hover:text-white"
                    >
                      生成 5 个
                    </button>
                  </div>
                  {uuidList.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
                      点击右上角生成随机 UUID v4
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {uuidList.map((u) => (
                        <div
                          key={u}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[#0B0D11] px-3 py-1.5 font-mono text-xs text-emerald-300"
                        >
                          <span className="truncate">{u}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(u, "UUID")}
                            className="text-slate-400 hover:text-white"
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

          {/* 5. 网络探测 */}
          {activeTab === "network" && (
            <div className="rounded-xl border border-slate-800 bg-[#161920] p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-slate-100">TCP 端口连通性与 DNS 解析探测</h3>
                <div className="flex items-center gap-1.5 text-xs">
                  {[
                    ["127.0.0.1", "3306", "MySQL :3306"],
                    ["127.0.0.1", "6379", "Redis :6379"],
                    ["127.0.0.1", "5173", "Vite :5173"],
                  ].map(([h, p, label]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => {
                        setProbeHost(h);
                        setProbePort(p);
                        void handleProbeTcp(h, p);
                      }}
                      className="rounded-lg bg-slate-800 px-2.5 py-1 text-slate-300 hover:bg-slate-700"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={probeHost}
                  onChange={(e) => setProbeHost(e.target.value)}
                  placeholder="主机名或 IP（如 127.0.0.1）"
                  className="min-w-60 flex-1 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                />
                <input
                  type="text"
                  value={probePort}
                  onChange={(e) => setProbePort(e.target.value)}
                  placeholder="端口"
                  className="w-24 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                />
                <button
                  type="button"
                  onClick={() => void handleProbeTcp()}
                  disabled={probeLoading}
                  className="rounded-lg bg-[#E06C3A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#ea7d4f] disabled:opacity-50"
                >
                  {probeLoading ? "探测中..." : "开始探测"}
                </button>
              </div>

              {probeError && (
                <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                  {probeError}
                </div>
              )}

              {probeResult && (
                <div
                  className={`rounded-xl border p-4 text-xs ${
                    probeResult.reachable
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                      : "border-red-500/40 bg-red-500/10 text-red-200"
                  }`}
                >
                  <div className="font-semibold">
                    {probeResult.reachable ? "端口可达" : "无法连接"} · 耗时 {probeResult.elapsedMs} ms
                  </div>
                  <div className="mt-1.5">{probeResult.message}</div>
                  {probeResult.resolvedIps.length > 0 && (
                    <div className="mt-2 font-mono text-[11px] opacity-90">
                      解析 IP：{probeResult.resolvedIps.join(", ")}
                    </div>
                  )}
                </div>
              )}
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
