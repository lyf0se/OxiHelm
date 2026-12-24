import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Binary,
  Clock,
  Code2,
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
import { TotpPanel } from "./toolbox/TotpPanel";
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

interface ToolboxWorkbenchProps {
  isActive?: boolean;
  onNotify: (msg: string) => void;
}

/**
 * 本地离线工具箱：2×3 分类药丸矩阵 + 扁平工具目录 + 懒挂载 Keep-Alive 切换工作区（切工具或切页保留输入与结果）。
 */
export function ToolboxWorkbench({ isActive = true, onNotify }: ToolboxWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<ToolboxTab>("ports");
  const [mountedTabs, setMountedTabs] = useState<Partial<Record<ToolboxTab, boolean>>>({
    ports: true,
  });

  useEffect(() => {
    setMountedTabs((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }));
  }, [activeTab]);

  const isTabMounted = (id: ToolboxTab) => activeTab === id || Boolean(mountedTabs[id]);
  const tabClass = (id: ToolboxTab) => (activeTab === id ? "block" : "hidden");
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

  const filteredGroups = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    return TOOL_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter(
        (it) => !q || it.label.toLowerCase().includes(q) || g.label.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
  }, [treeQuery]);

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
    if (isActive && isPortsTab) {
      void refreshPorts();
    }
  }, [isActive, isPortsTab, refreshPorts]);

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
          {isTabMounted("wechat") && (
            <div hidden={activeTab !== "wechat"} className={tabClass("wechat")}>
              <WechatMultiPanel onNotify={onNotify} />
            </div>
          )}

          <div hidden={!isPortsTab} className={isPortsTab ? "space-y-4" : "hidden"}>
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

          {isTabMounted("totp") && (
            <div hidden={activeTab !== "totp"} className={tabClass("totp")}>
              <TotpPanel isActive={isActive && activeTab === "totp"} onNotify={onNotify} />
            </div>
          )}

          {isTabMounted("qrcode") && (
            <div hidden={activeTab !== "qrcode"} className={tabClass("qrcode")}>
              <QrCodePanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("address") && (
            <div hidden={activeTab !== "address"} className={tabClass("address")}>
              <AddressGenPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("network") && (
            <div hidden={activeTab !== "network"} className={tabClass("network")}>
              <NetworkCheckPanel onNotify={onNotify} />
            </div>
          )}

          {/* ====== 开发 ====== */}
          {isTabMounted("json") && (
            <div hidden={activeTab !== "json"} className={tabClass("json")}>
              <JsonParserPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("git_cheatsheet") && (
            <div hidden={activeTab !== "git_cheatsheet"} className={tabClass("git_cheatsheet")}>
              <GitCheatsheetPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("regex_cheatsheet") && (
            <div hidden={activeTab !== "regex_cheatsheet"} className={tabClass("regex_cheatsheet")}>
              <RegexCheatsheetPanel
                onNotify={onNotify}
                onTryRegex={(pattern, sample) => {
                  setRegexSeed({ pattern, sample });
                  setActiveTab("regex");
                }}
              />
            </div>
          )}
          {isTabMounted("regex") && (
            <div hidden={activeTab !== "regex"} className={tabClass("regex")}>
              <RegexTesterPanel
                onNotify={onNotify}
                initialPattern={regexSeed.pattern}
                initialSample={regexSeed.sample}
              />
            </div>
          )}
          {isTabMounted("url_timing") && (
            <div hidden={activeTab !== "url_timing"} className={tabClass("url_timing")}>
              <UrlTimingPanel />
            </div>
          )}
          {isTabMounted("file_info") && (
            <div hidden={activeTab !== "file_info"} className={tabClass("file_info")}>
              <FileInfoPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("chmod") && (
            <div hidden={activeTab !== "chmod"} className={tabClass("chmod")}>
              <ChmodCalculatorPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("cron") && (
            <div hidden={activeTab !== "cron"} className={tabClass("cron")}>
              <CronParserPanel />
            </div>
          )}
          {isTabMounted("diff") && (
            <div hidden={activeTab !== "diff"} className={tabClass("diff")}>
              <DiffViewerPanel />
            </div>
          )}
          {isTabMounted("ws_sse") && (
            <div hidden={activeTab !== "ws_sse"} className={tabClass("ws_sse")}>
              <WsSsePanel />
            </div>
          )}

          {/* ====== 加密 ====== */}
          {isTabMounted("token") && (
            <div hidden={activeTab !== "token"} className={tabClass("token")}>
              <TokenGenPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("hash") && (
            <div hidden={activeTab !== "hash"} className={tabClass("hash")}>
              <TextHashPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("aes") && (
            <div hidden={activeTab !== "aes"} className={tabClass("aes")}>
              <AesCryptoPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("rsa") && (
            <div hidden={activeTab !== "rsa"} className={tabClass("rsa")}>
              <RsaKeyGenPanel onNotify={onNotify} />
            </div>
          )}

          {/* ====== 转换器 ====== */}
          {isTabMounted("timestamp") && (
            <div hidden={activeTab !== "timestamp"} className={tabClass("timestamp")}>
              <TimestampPanel onNotify={onNotify} isActive={isActive && activeTab === "timestamp"} />
            </div>
          )}
          {isTabMounted("base64_text") && (
            <div hidden={activeTab !== "base64_text"} className={tabClass("base64_text")}>
              <Base64TextPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("base64_file") && (
            <div hidden={activeTab !== "base64_file"} className={tabClass("base64_file")}>
              <Base64FilePanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("url_codec") && (
            <div hidden={activeTab !== "url_codec"} className={tabClass("url_codec")}>
              <UrlCodecPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("html_escape") && (
            <div hidden={activeTab !== "html_escape"} className={tabClass("html_escape")}>
              <HtmlEscapePanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("markdown") && (
            <div hidden={activeTab !== "markdown"} className={tabClass("markdown")}>
              <MarkdownPreviewPanel onNotify={onNotify} />
            </div>
          )}

          {/* ====== Web ====== */}
          {isTabMounted("jwt") && (
            <div hidden={activeTab !== "jwt"} className={tabClass("jwt")}>
              <JwtParserPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("url_parser") && (
            <div hidden={activeTab !== "url_parser"} className={tabClass("url_parser")}>
              <UrlParserPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("http_status") && (
            <div hidden={activeTab !== "http_status"} className={tabClass("http_status")}>
              <HttpStatusPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("mime_types") && (
            <div hidden={activeTab !== "mime_types"} className={tabClass("mime_types")}>
              <MimeTypesPanel onNotify={onNotify} />
            </div>
          )}
          {isTabMounted("keycode") && (
            <div hidden={activeTab !== "keycode"} className={tabClass("keycode")}>
              <KeycodePanel isActive={isActive && activeTab === "keycode"} />
            </div>
          )}

          {/* ====== 图片和视频 ====== */}
          {isTabMounted("image_compress") && (
            <div hidden={activeTab !== "image_compress"} className={tabClass("image_compress")}>
              <ImageCompressPanel />
            </div>
          )}
          {isTabMounted("image_bg_remove") && (
            <div hidden={activeTab !== "image_bg_remove"} className={tabClass("image_bg_remove")}>
              <ImageBgRemovePanel />
            </div>
          )}
          {isTabMounted("wifi_qr") && (
            <div hidden={activeTab !== "wifi_qr"} className={tabClass("wifi_qr")}>
              <WifiQrPanel />
            </div>
          )}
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
