import { useCallback, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import {
  Activity,
  Binary,
  Clock,
  Code2,
  Copy,
  Diff,
  Eraser,
  FileCode2,
  FileText,
  FileType,
  GitBranch,
  Globe2,
  Hash,
  ImageDown,
  Keyboard,
  KeyRound,
  Link2,
  Lock,
  MapPin,
  MessageSquare,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PlugZap,
  QrCode,
  RefreshCw,
  Regex,
  Search,
  Shield,
  ShieldCheck,
  Skull,
  Wifi,
  Wrench,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import { AddressGenPanel } from "./toolbox/AddressGenPanel";
import {
  Base64FilePanel,
  Base64TextPanel,
  HtmlEscapePanel,
  MarkdownPreviewPanel,
  TimestampPanel,
  UrlCodecPanel,
} from "./toolbox/ConverterToolsPanels";
import {
  AesCryptoPanel,
  RsaKeyGenPanel,
  TextHashPanel,
  TokenGenPanel,
} from "./toolbox/CryptoToolsPanels";
import {
  ChmodCalculatorPanel,
  CronParserPanel,
  DiffViewerPanel,
  FileInfoPanel,
  GitCheatsheetPanel,
  JsonParserPanel,
  RegexCheatsheetPanel,
  RegexTesterPanel,
  UrlTimingPanel,
  WsSsePanel,
} from "./toolbox/DevToolsPanels";
import { ImageBgRemovePanel, ImageCompressPanel, WifiQrPanel } from "./toolbox/MediaToolsPanels";
import { NetworkCheckPanel } from "./toolbox/NetworkCheckPanel";
import { QrCodePanel } from "./toolbox/QrCodePanel";
import { WechatMultiPanel } from "./toolbox/WechatMultiPanel";
import {
  HttpStatusPanel,
  JwtParserPanel,
  KeycodePanel,
  MimeTypesPanel,
  UrlParserPanel,
} from "./toolbox/WebToolsPanels";
import type {
  PortProcessInfo,
  RiskAssessInput,
  RiskAssessment,
  TotpEphemeralResult,
} from "../types/oxihelm";

type ToolboxTab =
  // 日常办公（6）
  | "wechat"
  | "ports"
  | "totp"
  | "qrcode"
  | "address"
  | "network"
  // 开发（11）
  | "json"
  | "git_cheatsheet"
  | "regex_cheatsheet"
  | "regex"
  | "url_timing"
  | "file_info"
  | "dev_ports"
  | "chmod"
  | "cron"
  | "diff"
  | "ws_sse"
  // 加密（4）
  | "token"
  | "hash"
  | "aes"
  | "rsa"
  // 转换器（6）
  | "timestamp"
  | "base64_text"
  | "base64_file"
  | "url_codec"
  | "html_escape"
  | "markdown"
  // Web（5）
  | "jwt"
  | "url_parser"
  | "http_status"
  | "mime_types"
  | "keycode"
  // 图片和视频（3）
  | "image_compress"
  | "image_bg_remove"
  | "wifi_qr";

const QUICK_PORTS = [3000, 5173, 5174, 8080, 8000, 3306, 6379, 9000];

const TOOL_GROUPS: {
  id: string;
  label: string;
  items: { id: ToolboxTab; label: string; icon: typeof Activity }[];
}[] = [
  {
    id: "office",
    label: "日常办公",
    items: [
      { id: "wechat", label: "微信多开", icon: MessageSquare },
      { id: "ports", label: "清除端口", icon: Activity },
      { id: "totp", label: "2FA 验证器", icon: KeyRound },
      { id: "qrcode", label: "二维码", icon: QrCode },
      { id: "address", label: "随机测试地址", icon: MapPin },
      { id: "network", label: "网络检测", icon: Network },
    ],
  },
  {
    id: "dev",
    label: "开发",
    items: [
      { id: "json", label: "JSON 解析", icon: Code2 },
      { id: "git_cheatsheet", label: "Git 备忘录", icon: GitBranch },
      { id: "regex_cheatsheet", label: "正则备忘录", icon: Regex },
      { id: "regex", label: "正则测试", icon: Regex },
      { id: "url_timing", label: "URL 请求计时分析", icon: Globe2 },
      { id: "file_info", label: "文件信息", icon: FileCode2 },
      { id: "dev_ports", label: "端口查杀", icon: Activity },
      { id: "chmod", label: "Chmod 计算器", icon: Shield },
      { id: "cron", label: "Cron 表达式解析器", icon: Clock },
      { id: "diff", label: "Diff 差异对比", icon: Diff },
      { id: "ws_sse", label: "WebSocket / SSE 连接", icon: PlugZap },
    ],
  },
  {
    id: "crypto",
    label: "加密",
    items: [
      { id: "token", label: "Token 生成器", icon: KeyRound },
      { id: "hash", label: "文本 Hash", icon: Hash },
      { id: "aes", label: "文本加解密 (AES)", icon: Lock },
      { id: "rsa", label: "RSA 密钥对生成", icon: ShieldCheck },
    ],
  },
  {
    id: "converter",
    label: "转换器",
    items: [
      { id: "timestamp", label: "时间戳转换", icon: Clock },
      { id: "base64_text", label: "Base64 字符串转换", icon: Binary },
      { id: "base64_file", label: "Base64 文件转换", icon: FileCode2 },
      { id: "url_codec", label: "URL 编解码", icon: Link2 },
      { id: "html_escape", label: "HTML 转义", icon: Code2 },
      { id: "markdown", label: "Markdown 预览", icon: FileText },
    ],
  },
  {
    id: "web",
    label: "Web",
    items: [
      { id: "jwt", label: "JWT 解析器", icon: ShieldCheck },
      { id: "url_parser", label: "URL 解析器", icon: Link2 },
      { id: "http_status", label: "HTTP 状态码速查", icon: Globe2 },
      { id: "mime_types", label: "MIME 类型速查", icon: FileType },
      { id: "keycode", label: "键盘 Keycode 信息", icon: Keyboard },
    ],
  },
  {
    id: "media",
    label: "图片和视频",
    items: [
      { id: "image_compress", label: "压缩图片", icon: ImageDown },
      { id: "image_bg_remove", label: "去背景", icon: Eraser },
      { id: "wifi_qr", label: "Wi-Fi 二维码生成", icon: Wifi },
    ],
  },
];

function formatTotpDisplay(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

interface ToolboxWorkbenchProps {
  onNotify: (msg: string) => void;
}

/**
 * 本地离线工具箱：2×3 分类药丸矩阵 + 扁平工具目录 + 原地切换工作区（无折叠圆球按钮）。
 */
export function ToolboxWorkbench({ onNotify }: ToolboxWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<ToolboxTab>("ports");
  const [activeGroupId, setActiveGroupId] = useState<string>("office");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [treeQuery, setTreeQuery] = useState("");

  // --- 正则备忘录 → 正则测试联动 ---
  const [regexSeed, setRegexSeed] = useState<{ pattern?: string; sample?: string }>({});

  // --- 端口查杀（日常办公「清除端口」与开发「端口查杀」共用） ---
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

  const isPortsTab = activeTab === "ports" || activeTab === "dev_ports";

  useEffect(() => {
    if (isPortsTab) {
      void refreshPorts();
    }
  }, [isPortsTab, refreshPorts]);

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

  const hasQuery = treeQuery.trim().length > 0;
  const visibleItems = hasQuery
    ? filteredGroups.flatMap((g) => g.items.map((item) => ({ ...item, groupLabel: g.label })))
    : (TOOL_GROUPS.find((g) => g.id === activeGroupId)?.items ?? []).map((item) => ({
        ...item,
        groupLabel: TOOL_GROUPS.find((g) => g.id === activeGroupId)?.label ?? "",
      }));

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左侧冷瓷底分类矩阵 + 扁平工具清单 */}
      {sidebarOpen && (
        <aside
          aria-label="工具箱目录"
          className="flex w-64 shrink-0 flex-col border-r border-slate-800 bg-canvas/55"
        >
          <div className="flex items-center justify-between px-4 pt-4 pb-2.5">
            <div className="flex items-center gap-2">
              <Wrench className="h-4.5 w-4.5 text-accent" />
              <span className="text-base font-bold text-slate-100">工具箱</span>
            </div>
            <span className="rounded-md bg-panel px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-500 ring-1 ring-slate-800/80">
              {TOOL_GROUPS.reduce((acc, g) => acc + g.items.length, 0)}
            </span>
          </div>

          <div className="space-y-3 border-b border-slate-800 px-3 pb-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={treeQuery}
                onChange={(e) => setTreeQuery(e.target.value)}
                placeholder="搜索工具名称"
                className="w-full rounded-lg border border-slate-800 bg-panel py-1.5 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
              />
            </div>

            {/* 2×3 紧凑分类药丸矩阵 */}
            <div className="grid grid-cols-2 gap-1.5">
              {TOOL_GROUPS.map((group) => {
                const active = !hasQuery && activeGroupId === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    aria-label={group.label}
                    aria-pressed={active}
                    onClick={() => {
                      setTreeQuery("");
                      setActiveGroupId(group.id);
                    }}
                    className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                      active
                        ? "bg-accent font-semibold text-accent-fg shadow-2xs"
                        : "bg-panel text-slate-400 ring-1 ring-slate-800/80 hover:text-slate-100"
                    }`}
                  >
                    <span className="truncate">{group.label}</span>
                    <span
                      aria-hidden="true"
                      className={`font-mono text-[10px] tabular-nums ${
                        active ? "text-white/80" : "text-slate-500"
                      }`}
                    >
                      {group.items.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 扁平工具列表 */}
          <div className="flex-1 space-y-1 overflow-y-auto px-2.5 py-2.5 text-sm">
            {visibleItems.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-slate-500">
                未找到匹配的工具
              </div>
            ) : (
              visibleItems.map(({ id, label, icon: Icon }) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    className={`relative flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm transition ${
                      active
                        ? "bg-panel font-semibold text-slate-100 shadow-2xs ring-1 ring-slate-800/80"
                        : "font-medium text-slate-400 hover:bg-panel/60 hover:text-slate-100"
                    }`}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-accent"
                      />
                    )}
                    <Icon className={`h-4 w-4 shrink-0 ${active ? "text-accent" : ""}`} />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* 右侧主工作区（顶栏内嵌侧栏收起/展开开关） */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas/45">
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-slate-800/70 bg-panel px-4 text-xs">
          <button
            type="button"
            title={sidebarOpen ? "折叠工具目录" : "展开工具目录"}
            aria-label={sidebarOpen ? "折叠工具目录" : "展开工具目录"}
            onClick={() => setSidebarOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-canvas/70 px-2 py-1 text-slate-400 transition hover:bg-elevated hover:text-slate-100"
          >
            {sidebarOpen ? (
              <PanelLeftClose className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            )}
            <span>{sidebarOpen ? "收起目录" : "展开目录"}</span>
          </button>
          <span className="text-slate-500">本地离线执行 · 零数据外传</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-7">
          <div className="mx-auto max-w-5xl space-y-5">
          {/* ====== 日常办公 ====== */}
          {activeTab === "wechat" && <WechatMultiPanel onNotify={onNotify} />}

          {isPortsTab && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-2xl font-bold tracking-tight text-slate-100">清除端口</h2>
                  <p className="mt-0.5 text-sm text-slate-500">
                    快速查询本机端口占用进程，一键结束残留服务，解决「Address already in use」冲突；强杀 -9 须输入 PID 口令解锁。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshPorts()}
                  disabled={portsLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${portsLoading ? "animate-spin" : ""}`} />
                  刷新
                </button>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  <div className="relative min-w-60 flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                    <input
                      type="text"
                      value={portQuery}
                      onChange={(e) => setPortQuery(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void refreshPorts()}
                      placeholder="过滤端口 / PID / 进程名..."
                      className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshPorts()}
                    className="rounded-lg bg-accent px-4 py-1.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
                  >
                    查询
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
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
                <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-400">
                  {portsError}
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-800 bg-surface">
                <table className="w-full text-left text-sm">
                  <thead className="border-y border-slate-800 bg-elevated/70 text-xs text-slate-500">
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
                            <span className="font-mono text-xs text-slate-500">
                              {entry.protocol}
                            </span>
                          </td>
                          <td className="px-4 py-2 text-right">
                            {entry.isProtected ? (
                              <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                                <Lock className="h-3 w-3" />
                                系统保护
                              </span>
                            ) : (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, false)}
                                  className="rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:bg-elevated hover:text-slate-100"
                                >
                                  优雅结束
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void requestKill(entry, true)}
                                  className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-transparent px-2.5 py-1 text-xs font-medium text-red-400 transition hover:bg-red-600 hover:text-white"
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

          {activeTab === "totp" && (
            <div className="space-y-4">
              <div>
                <h2 className="text-2xl font-bold tracking-tight text-slate-100">2FA 验证器</h2>
                <p className="mt-0.5 text-sm text-slate-500">
                  输入双重密钥，在本机生成 TOTP 验证码。密钥不会上传，验证码同时用二维码出示。
                </p>
              </div>

              <div className="rounded-2xl border border-slate-800 bg-surface p-5">
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between text-sm">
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
                      className="min-h-52 flex-1 resize-none rounded-xl border border-slate-700 bg-panel p-3.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
                    />
                    {instantTotpError && (
                      <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-sm text-red-500">
                        {instantTotpError}
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={instantTotpLoading}
                      onClick={() => void computeInstantTotp(instantTotpInput)}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-accent py-2.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${instantTotpLoading ? "animate-spin" : ""}`} />
                      提交
                    </button>
                  </div>

                  <div className="flex flex-col gap-2.5">
                    <div className="text-sm font-bold text-slate-100">2FA 验证码</div>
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
                          <span className="text-sm text-slate-500">
                            {instantTotpResult.remainingSecs}s 后刷新
                          </span>
                        </>
                      ) : (
                        <span className="font-mono text-sm text-slate-500">ABC | 2FA Code</span>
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
                          <span className="text-xs text-slate-500">
                            离线生成 · 兼容 Google / Microsoft Authenticator
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-700 bg-panel text-slate-400">
                            <KeyRound className="h-4 w-4" />
                          </span>
                          <span className="text-sm text-slate-500">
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
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-slate-600/80 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-600 disabled:opacity-45"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制
                    </button>
                  </div>
                </div>
                <p className="mt-3 text-xs text-slate-500">
                  兼容 Google Authenticator、Microsoft Authenticator 等 30 秒动态口令，也可以直接粘贴 otpauth:// 链接。
                </p>
              </div>
            </div>
          )}

          {activeTab === "qrcode" && <QrCodePanel onNotify={onNotify} />}
          {activeTab === "address" && <AddressGenPanel onNotify={onNotify} />}
          {activeTab === "network" && <NetworkCheckPanel onNotify={onNotify} />}

          {/* ====== 开发 ====== */}
          {activeTab === "json" && <JsonParserPanel onNotify={onNotify} />}
          {activeTab === "git_cheatsheet" && <GitCheatsheetPanel onNotify={onNotify} />}
          {activeTab === "regex_cheatsheet" && (
            <RegexCheatsheetPanel
              onNotify={onNotify}
              onTryRegex={(pattern, sample) => {
                setRegexSeed({ pattern, sample });
                setActiveTab("regex");
              }}
            />
          )}
          {activeTab === "regex" && (
            <RegexTesterPanel
              onNotify={onNotify}
              initialPattern={regexSeed.pattern}
              initialSample={regexSeed.sample}
            />
          )}
          {activeTab === "url_timing" && <UrlTimingPanel />}
          {activeTab === "file_info" && <FileInfoPanel onNotify={onNotify} />}
          {activeTab === "chmod" && <ChmodCalculatorPanel onNotify={onNotify} />}
          {activeTab === "cron" && <CronParserPanel />}
          {activeTab === "diff" && <DiffViewerPanel />}
          {activeTab === "ws_sse" && <WsSsePanel />}

          {/* ====== 加密 ====== */}
          {activeTab === "token" && <TokenGenPanel onNotify={onNotify} />}
          {activeTab === "hash" && <TextHashPanel onNotify={onNotify} />}
          {activeTab === "aes" && <AesCryptoPanel onNotify={onNotify} />}
          {activeTab === "rsa" && <RsaKeyGenPanel onNotify={onNotify} />}

          {/* ====== 转换器 ====== */}
          {activeTab === "timestamp" && <TimestampPanel onNotify={onNotify} />}
          {activeTab === "base64_text" && <Base64TextPanel onNotify={onNotify} />}
          {activeTab === "base64_file" && <Base64FilePanel onNotify={onNotify} />}
          {activeTab === "url_codec" && <UrlCodecPanel onNotify={onNotify} />}
          {activeTab === "html_escape" && <HtmlEscapePanel onNotify={onNotify} />}
          {activeTab === "markdown" && <MarkdownPreviewPanel onNotify={onNotify} />}

          {/* ====== Web ====== */}
          {activeTab === "jwt" && <JwtParserPanel onNotify={onNotify} />}
          {activeTab === "url_parser" && <UrlParserPanel onNotify={onNotify} />}
          {activeTab === "http_status" && <HttpStatusPanel onNotify={onNotify} />}
          {activeTab === "mime_types" && <MimeTypesPanel onNotify={onNotify} />}
          {activeTab === "keycode" && <KeycodePanel />}

          {/* ====== 图片和视频 ====== */}
          {activeTab === "image_compress" && <ImageCompressPanel />}
          {activeTab === "image_bg_remove" && <ImageBgRemovePanel />}
          {activeTab === "wifi_qr" && <WifiQrPanel />}
          </div>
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
