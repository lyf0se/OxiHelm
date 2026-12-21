import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Boxes,
  CheckCircle2,
  ChevronRight,
  ClipboardCopy,
  CloudDownload,
  Copy,
  Database,
  FileText,
  FolderOpen,
  Globe,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  Settings,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  ConnectionKind,
  ConnectionSummary,
  ManagedServiceStatus,
  RiskAssessInput,
  RiskAssessment,
  RuntimeServiceAction,
  RuntimeServiceLogsResult,
  SoftwareCatalogItem,
  SoftwareConfigFile,
  SoftwareInstallDirInfo,
  SoftwareInstallResult,
} from "../types/oxihelm";

interface ServicesWorkbenchProps {
  onNotify: (msg: string) => void;
  onConnectionRegistered: (conn: ConnectionSummary) => void;
}

/** 与 Xboard 1:1 对齐的 7 项横向分类标签。 */
const CATEGORIES = [
  "全部分类",
  "Web 服务器",
  "数据库服务器",
  "缓存 & 消息队列",
  "语言 & 运行时",
  "AI 编码",
  "对象存储",
] as const;

type StatusFilter = "all" | "installed" | "running";

/** 39 款软件的品牌浅色底徽章样式映射（零外部 CDN，100% 离线可用）。 */
const BRAND_BADGES: Record<string, { bg: string; fg: string; abbr: string }> = {
  apache: { bg: "#FEE2E2", fg: "#DC2626", abbr: "Ap" },
  caddy: { bg: "#E0F2FE", fg: "#0284C7", abbr: "Ca" },
  frankenphp: { bg: "#EDE9FE", fg: "#7C3AED", abbr: "FP" },
  "http-serve": { bg: "#DBEAFE", fg: "#2563EB", abbr: "HS" },
  nginx: { bg: "#DCFCE7", fg: "#16A34A", abbr: "N" },
  tomcat: { bg: "#FEF3C7", fg: "#D97706", abbr: "Tc" },
  mysql: { bg: "#CFFAFE", fg: "#0891B2", abbr: "My" },
  mariadb: { bg: "#E0E7FF", fg: "#4338CA", abbr: "MD" },
  postgresql: { bg: "#DBEAFE", fg: "#1D4ED8", abbr: "PG" },
  mongodb: { bg: "#DCFCE7", fg: "#15803D", abbr: "Mg" },
  neo4j: { bg: "#E0F2FE", fg: "#0369A1", abbr: "N4" },
  qdrant: { bg: "#FFE4E6", fg: "#E11D48", abbr: "Qd" },
  redis: { bg: "#FEE2E2", fg: "#DC2626", abbr: "Rd" },
  memcached: { bg: "#CCFBF1", fg: "#0F766E", abbr: "Mc" },
  rabbitmq: { bg: "#FFEDD5", fg: "#EA580C", abbr: "RQ" },
  nodejs: { bg: "#DCFCE7", fg: "#16A34A", abbr: "JS" },
  java: { bg: "#FFEDD5", fg: "#C2410C", abbr: "Jv" },
  go: { bg: "#CFFAFE", fg: "#0891B2", abbr: "Go" },
  python: { bg: "#DBEAFE", fg: "#1D4ED8", abbr: "Py" },
  php: { bg: "#E0E7FF", fg: "#4F46E5", abbr: "php" },
  bun: { bg: "#FCE7F3", fg: "#BE185D", abbr: "Bun" },
  deno: { bg: "#E2E8F0", fg: "#334155", abbr: "Dn" },
  dotnet: { bg: "#EDE9FE", fg: "#6D28D9", abbr: ".N" },
  gradle: { bg: "#CCFBF1", fg: "#0E7490", abbr: "Gr" },
  erlang: { bg: "#FFE4E6", fg: "#BE123C", abbr: "Er" },
  flutter: { bg: "#E0F2FE", fg: "#0284C7", abbr: "Fl" },
  perl: { bg: "#E2E8F0", fg: "#475569", abbr: "Pl" },
  ruby: { bg: "#FEE2E2", fg: "#B91C1C", abbr: "Rb" },
  rust: { bg: "#FFEDD5", fg: "#9A3412", abbr: "Rs" },
  git: { bg: "#FEE2E2", fg: "#DC2626", abbr: "Git" },
  zig: { bg: "#FEF3C7", fg: "#B45309", abbr: "Zig" },
  "antigravity-cli": { bg: "#DBEAFE", fg: "#2563EB", abbr: ">_" },
  "claude-code": { bg: "#FFEDD5", fg: "#C2410C", abbr: "CC" },
  codex: { bg: "#DCFCE7", fg: "#047857", abbr: "Cx" },
  "copilot-cli": { bg: "#E0E7FF", fg: "#4338CA", abbr: "CP" },
  kimi: { bg: "#E0F2FE", fg: "#0284C7", abbr: "K+" },
  opencode: { bg: "#E2E8F0", fg: "#334155", abbr: "OC" },
  minio: { bg: "#FCE7F3", fg: "#BE185D", abbr: "S3" },
  rustfs: { bg: "#FFEDD5", fg: "#C2410C", abbr: "RF" },
};

function BrandIcon({ item }: { item: SoftwareCatalogItem }) {
  const badge = BRAND_BADGES[item.id];
  if (badge) {
    return (
      <span
        aria-hidden="true"
        style={{ backgroundColor: badge.bg, color: badge.fg }}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl font-mono text-xs font-extrabold tracking-tight shadow-2xs"
      >
        {badge.abbr}
      </span>
    );
  }
  if (item.category === "数据库服务器") {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
        <Database className="h-5 w-5" />
      </span>
    );
  }
  if (item.category === "AI 编码") {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-500">
        <Sparkles className="h-5 w-5" />
      </span>
    );
  }
  if (item.category === "对象存储") {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-500">
        <HardDrive className="h-5 w-5" />
      </span>
    );
  }
  if (item.category === "Web 服务器") {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-500/15 text-blue-500">
        <Server className="h-5 w-5" />
      </span>
    );
  }
  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-elevated text-slate-300">
      <Terminal className="h-5 w-5" />
    </span>
  );
}

/**
 * 本地软件服务管理中心：
 * - 顶部三段状态胶囊（全部 / 已安装 / 运行中）+ 搜索 + 安装目录 + 刷新 + 托管进程入口；
 * - 7 大分类下划线切换标签；
 * - 39 款本地开发服务与 AI 编码工具 4 列卡片网格，支持并发探测、选择版本安装、在线编辑配置文件与托管进程控制。
 */
export function ServicesWorkbench({
  onNotify,
  onConnectionRegistered,
}: ServicesWorkbenchProps) {
  const [catalog, setCatalog] = useState<SoftwareCatalogItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [services, setServices] = useState<ManagedServiceStatus[]>([]);
  const [installDirInfo, setInstallDirInfo] = useState<SoftwareInstallDirInfo | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("全部分类");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  // 安装目录弹窗
  const [dirModalOpen, setDirModalOpen] = useState(false);
  const [dirInput, setDirInput] = useState("");
  const [savingDir, setSavingDir] = useState(false);

  // 版本选择与安装弹窗
  const [versionItem, setVersionItem] = useState<SoftwareCatalogItem | null>(null);
  const [selectedVersion, setSelectedVersion] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installResult, setInstallResult] = useState<SoftwareInstallResult | null>(null);

  // 软件管理与在线配置抽屉
  const [drawerItem, setDrawerItem] = useState<SoftwareCatalogItem | null>(null);
  const [drawerTab, setDrawerTab] = useState<"overview" | "config" | "versions">("overview");
  const [configFile, setConfigFile] = useState<SoftwareConfigFile | null>(null);
  const [configContent, setConfigContent] = useState("");
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  // 托管进程管理抽屉（保留原有完整自定义进程守护能力）
  const [managedDrawerOpen, setManagedDrawerOpen] = useState(false);
  const [selectedSvcLogs, setSelectedSvcLogs] = useState<RuntimeServiceLogsResult | null>(null);
  const [activeLogSvcId, setActiveLogSvcId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [svcName, setSvcName] = useState("");
  const [svcCategory, setSvcCategory] = useState("Web 服务器");
  const [svcCommand, setSvcCommand] = useState("");
  const [svcArgsText, setSvcArgsText] = useState("");
  const [svcCwd, setSvcCwd] = useState("");
  const [svcPort, setSvcPort] = useState("");
  const [svcNotes, setSvcNotes] = useState("");

  // 一键注册连接弹窗（数据库 / 缓存）
  const [regItem, setRegItem] = useState<SoftwareCatalogItem | null>(null);
  const [regName, setRegName] = useState("");
  const [regHost, setRegHost] = useState("127.0.0.1");
  const [regPort, setRegPort] = useState("5432");
  const [regUser, setRegUser] = useState("");
  const [regDb, setRegDb] = useState("");
  const [regPassword, setRegPassword] = useState("");

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  const loadAll = useCallback(async () => {
    setLoadingCatalog(true);
    setError(null);
    try {
      const [catList, svcList, dirInfo] = await Promise.all([
        oxiBridge.runtimeSoftwareCatalog(),
        oxiBridge.runtimeListServices(),
        oxiBridge.runtimeGetInstallDir(),
      ]);
      setCatalog(catList);
      setServices(svcList);
      setInstallDirInfo(dirInfo);
      setDrawerItem((prev) => (prev ? catList.find((c) => c.id === prev.id) ?? null : null));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const installedCount = useMemo(() => catalog.filter((c) => c.installed).length, [catalog]);
  const runningCount = useMemo(() => {
    const runningCatalog = catalog.filter((c) => c.running).length;
    const runningManaged = services.filter((s) => s.running).length;
    return Math.max(runningCatalog, runningManaged);
  }, [catalog, services]);

  const filteredCatalog = useMemo(() => {
    const qLower = query.trim().toLowerCase();
    return catalog.filter((item) => {
      if (statusFilter === "installed" && !item.installed) return false;
      if (statusFilter === "running" && !item.running) return false;
      if (categoryFilter !== "全部分类" && item.category !== categoryFilter) return false;
      if (!qLower) return true;
      return (
        item.name.toLowerCase().includes(qLower) ||
        item.description.toLowerCase().includes(qLower) ||
        item.id.toLowerCase().includes(qLower)
      );
    });
  }, [catalog, statusFilter, categoryFilter, query]);

  const loadConfigFor = useCallback(async (item: SoftwareCatalogItem) => {
    if (!item.hasConfig) {
      setConfigFile(null);
      setConfigContent("");
      return;
    }
    setLoadingConfig(true);
    try {
      const cfg = await oxiBridge.runtimeReadSoftwareConfig(item.id);
      setConfigFile(cfg);
      setConfigContent(cfg.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  const openDrawer = (item: SoftwareCatalogItem, tab: "overview" | "config" | "versions") => {
    setDrawerItem(item);
    setDrawerTab(tab);
    setInstallResult(null);
    if (tab === "config" || item.hasConfig) {
      void loadConfigFor(item);
    }
  };

  const openVersionModal = (item: SoftwareCatalogItem) => {
    setVersionItem(item);
    setSelectedVersion(item.availableVersions[0]?.version ?? item.latestVersion);
    setInstallResult(null);
  };

  const handleRequestInstall = async (item: SoftwareCatalogItem, version?: string) => {
    const targetVer = version || item.availableVersions[0]?.version || item.latestVersion;
    const req: RiskAssessInput = {
      domain: "shell",
      command: `runtime install ${item.id} ${targetVer}`,
      env: "dev",
      targetName: item.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        setInstalling(true);
        setInstallResult(null);
        setError(null);
        try {
          const res = await oxiBridge.runtimeInstallSoftware({
            softwareId: item.id,
            version: targetVer,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          setInstallResult(res);
          onNotify(res.message);
          if (res.ok) {
            await loadAll();
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setInstalling(false);
        }
      },
    });
  };

  const handleSaveConfig = async () => {
    if (!drawerItem) return;
    setSavingConfig(true);
    setError(null);
    try {
      const saved = await oxiBridge.runtimeWriteSoftwareConfig(drawerItem.id, configContent);
      setConfigFile(saved);
      onNotify(`已保存 ${drawerItem.name} 配置文件`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveInstallDir = async () => {
    if (!dirInput.trim()) return;
    setSavingDir(true);
    setError(null);
    try {
      const updated = await oxiBridge.runtimeSetInstallDir(dirInput.trim());
      setInstallDirInfo(updated);
      setDirModalOpen(false);
      onNotify("已更新本地软件安装目录");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDir(false);
    }
  };

  const handleOpenInstallDirInOs = async () => {
    try {
      await oxiBridge.runtimeOpenInstallDir();
      onNotify("已在文件管理器打开安装目录");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenHomepage = async (item: SoftwareCatalogItem) => {
    try {
      await oxiBridge.runtimeOpenHomepage(item.id);
      onNotify(`已打开 ${item.name} 官网`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenRegisterModal = (item: SoftwareCatalogItem) => {
    setRegItem(item);
    setRegName(`本地 ${item.name}`);
    setRegHost("127.0.0.1");
    setRegPort(String(item.defaultPort ?? 3306));
    setRegUser(
      item.connectKind === "postgres" ? "postgres" : item.connectKind === "mysql" ? "root" : "",
    );
    setRegDb(
      item.connectKind === "postgres"
        ? "postgres"
        : item.connectKind === "mysql"
          ? "mysql"
          : "0",
    );
    setRegPassword("");
  };

  const handleSubmitRegisterConnection = async () => {
    if (!regItem?.connectKind) return;
    setError(null);
    try {
      const conn = await oxiBridge.runtimeRegisterConnection({
        name: regName.trim() || regItem.name,
        kind: regItem.connectKind as ConnectionKind,
        host: regHost.trim() || "127.0.0.1",
        port: Number(regPort) || regItem.defaultPort || 3306,
        username: regUser.trim() || null,
        database: regDb.trim() || null,
        password: regPassword || null,
      });
      setRegItem(null);
      setRegPassword("");
      onNotify(`已将「${conn.name}」加密注册至开发工作台`);
      onConnectionRegistered(conn);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ==================== 自定义托管进程控制 ====================
  const fetchServiceLogs = async (serviceId: string) => {
    try {
      const data = await oxiBridge.runtimeServiceLogs(serviceId, 200);
      setSelectedSvcLogs(data);
      setActiveLogSvcId(serviceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleServiceAction = async (
    svc: ManagedServiceStatus,
    action: RuntimeServiceAction,
  ) => {
    const req: RiskAssessInput = {
      domain: "shell",
      command: `runtime ${action} ${svc.config.name}`,
      env: "dev",
      targetName: svc.config.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          const msg = await oxiBridge.runtimeServiceAction({
            serviceId: svc.config.id,
            action,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          onNotify(msg);
          await loadAll();
          if (activeLogSvcId === svc.config.id) {
            await fetchServiceLogs(svc.config.id);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleDeleteService = async (svc: ManagedServiceStatus) => {
    const req: RiskAssessInput = {
      domain: "shell",
      command: `runtime delete ${svc.config.name}`,
      env: "dev",
      targetName: svc.config.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          const msg = await oxiBridge.runtimeDeleteService({
            serviceId: svc.config.id,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          onNotify(msg);
          if (activeLogSvcId === svc.config.id) {
            setActiveLogSvcId(null);
            setSelectedSvcLogs(null);
          }
          await loadAll();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleSaveManagedService = async () => {
    setError(null);
    try {
      const args = svcArgsText
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const parsedPort = svcPort.trim() ? Number(svcPort.trim()) : null;
      await oxiBridge.runtimeSaveService({
        id: null,
        name: svcName.trim(),
        category: svcCategory.trim() || "自定义服务",
        command: svcCommand.trim(),
        args,
        workingDir: svcCwd.trim() || null,
        port: parsedPort && Number.isFinite(parsedPort) ? parsedPort : null,
        envVars: [],
        notes: svcNotes.trim() || null,
      });
      setFormOpen(false);
      setSvcName("");
      setSvcCommand("");
      setSvcArgsText("");
      setSvcCwd("");
      setSvcPort("");
      setSvcNotes("");
      await loadAll();
      onNotify("已保存托管本地服务配置");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateManagedFromSoftware = (item: SoftwareCatalogItem) => {
    setSvcName(item.name);
    setSvcCategory(item.category);
    setSvcCommand(item.executablePath || item.id);
    setSvcArgsText("");
    setSvcPort(item.defaultPort ? String(item.defaultPort) : "");
    setSvcNotes(item.description);
    setDrawerItem(null);
    setManagedDrawerOpen(true);
    setFormOpen(true);
  };

  const drawerManagedSvc = drawerItem?.managedServiceId
    ? services.find((s) => s.config.id === drawerItem.managedServiceId) ?? null
    : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 第 1 层工具栏：三段状态胶囊 + 搜索 / 安装目录 / 刷新 / 托管进程 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 px-4 pt-3 pb-2">
        <div className="inline-flex items-center gap-0.5 rounded-xl border border-slate-800 bg-elevated/50 p-1 text-xs">
          <button
            type="button"
            onClick={() => setStatusFilter("all")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              statusFilter === "all"
                ? "bg-panel font-semibold text-slate-100 shadow-xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            <Boxes className="h-3.5 w-3.5" />
            <span>全部</span>
            <span className="font-mono text-[11px] text-slate-500">{catalog.length}</span>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter("installed")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              statusFilter === "installed"
                ? "bg-panel font-semibold text-slate-100 shadow-xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>已安装</span>
            <span className="font-mono text-[11px] text-slate-500">{installedCount}</span>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter("running")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              statusFilter === "running"
                ? "bg-panel font-semibold text-slate-100 shadow-xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${runningCount > 0 ? "bg-accent" : "bg-slate-400"}`}
            />
            <span>运行中</span>
            <span className="font-mono text-[11px] text-slate-500">{runningCount}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索软件名称或描述"
              className="w-56 rounded-lg border border-slate-800 bg-elevated/40 py-1.5 pl-8 pr-2.5 text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
            />
          </div>

          <div className="group relative">
            <button
              type="button"
              onClick={() => {
                setDirInput(installDirInfo?.installDir ?? "");
                setDirModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-elevated"
            >
              <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
              <span>安装目录</span>
            </button>
            {installDirInfo && (
              <div className="pointer-events-none absolute right-0 top-full z-30 mt-2 hidden w-max max-w-xl whitespace-nowrap rounded-lg border border-white/10 bg-[#18181B] px-3 py-2 text-xs text-[#FAFAFA] shadow-xl group-hover:block">
                <span
                  aria-hidden="true"
                  className="absolute -top-1.5 right-6 h-2.5 w-2.5 rotate-45 border-l border-t border-white/10 bg-[#18181B]"
                />
                默认安装目录：{installDirInfo.installDir}（点击修改）
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={loadingCatalog}
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>

          <button
            type="button"
            onClick={() => setManagedDrawerOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-elevated/40 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-elevated"
          >
            <Server className="h-3.5 w-3.5 text-accent" />
            <span>托管进程</span>
            <span className="rounded bg-panel px-1.5 font-mono text-[10px] text-slate-400">
              {services.length}
            </span>
          </button>
        </div>
      </div>

      {/* 第 2 层：7 大分类横向切换下划线标签栏 */}
      <div className="flex shrink-0 items-center gap-5 overflow-x-auto border-b border-slate-800 px-4 text-xs">
        {CATEGORIES.map((cat) => {
          const active = categoryFilter === cat;
          return (
            <button
              key={cat}
              type="button"
              onClick={() => setCategoryFilter(cat)}
              className={`shrink-0 border-b-2 py-2.5 font-medium transition ${
                active
                  ? "border-slate-100 font-bold text-slate-100"
                  : "border-transparent text-slate-400 hover:text-slate-100"
              }`}
            >
              {cat}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* 4 列响应式软件卡片网格 */}
      <div className="flex-1 overflow-y-auto bg-canvas/45 p-4">
        {loadingCatalog && catalog.length === 0 ? (
          <div className="flex h-64 items-center justify-center gap-2 text-xs text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-accent" />
            <span>正在并发探测本机 39 款软件与服务...</span>
          </div>
        ) : filteredCatalog.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-800 bg-surface text-xs text-slate-500">
            <Boxes className="h-8 w-8 text-slate-400" />
            <span>当前筛选条件下暂无匹配的软件条目</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {filteredCatalog.map((item) => (
              <div
                key={item.id}
                className={`flex flex-col justify-between rounded-2xl border bg-surface p-4 transition ${
                  item.running
                    ? "border-accent/70 ring-1 ring-accent/20"
                    : "border-slate-800 hover:border-slate-600"
                }`}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <BrandIcon item={item} />
                      <div className="min-w-0 leading-tight">
                        <div className="truncate text-sm font-bold text-slate-100">{item.name}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                          {item.installed ? (
                            <>
                              <span
                                className={`inline-flex items-center gap-1 font-medium ${
                                  item.running ? "text-accent" : "text-slate-400"
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    item.running ? "bg-accent" : "bg-slate-400"
                                  }`}
                                />
                                {item.running ? "运行中" : "已安装"}
                              </span>
                              <span className="text-slate-700">|</span>
                              <span className="truncate font-mono text-slate-500">
                                {item.installedVersion || item.latestVersion}
                              </span>
                            </>
                          ) : (
                            <span className="font-mono text-slate-500">{item.latestVersion}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      aria-label={`访问 ${item.name} 官网`}
                      title={item.homepage}
                      onClick={() => void handleOpenHomepage(item)}
                      className="shrink-0 rounded-md p-1 text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                    >
                      <Globe className="h-4 w-4" />
                    </button>
                  </div>

                  <p className="mt-3 line-clamp-2 min-h-[2.4rem] text-xs leading-relaxed text-slate-400">
                    {item.description}
                  </p>
                </div>

                {/* 底部操作条（未安装 / 已安装双态） */}
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-800/70 pt-3">
                  {item.installed ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openDrawer(item, "overview")}
                        className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-semibold text-slate-100 transition hover:bg-elevated"
                      >
                        管理
                      </button>
                      <button
                        type="button"
                        onClick={() => openVersionModal(item)}
                        className="rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                      >
                        版本
                      </button>
                      {item.hasConfig && (
                        <button
                          type="button"
                          onClick={() => openDrawer(item, "config")}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                        >
                          <Settings className="h-3.5 w-3.5" />
                          <span>配置</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setVersionItem(item);
                          setSelectedVersion(
                            item.availableVersions[0]?.version ?? item.latestVersion,
                          );
                          setInstallResult(null);
                          void handleRequestInstall(
                            item,
                            item.availableVersions[0]?.version ?? item.latestVersion,
                          );
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-elevated/60 px-3 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated hover:text-slate-100"
                      >
                        <CloudDownload className="h-3.5 w-3.5" />
                        <span>一键安装</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openVersionModal(item)}
                        className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                      >
                        <span>选择版本</span>
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 安装目录设置弹窗 */}
      {dirModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={() => setDirModalOpen(false)}
        >
          <div
            role="dialog"
            aria-label="安装目录设置"
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">本地软件安装目录</h3>
              <button
                type="button"
                aria-label="关闭安装目录弹窗"
                onClick={() => setDirModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-1.5 text-xs">
              <label className="block font-medium text-slate-300">目录路径</label>
              <input
                type="text"
                value={dirInput}
                onChange={(e) => setDirInput(e.target.value)}
                placeholder="例如 C:\OxiHelm\apps"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
              {installDirInfo && (
                <p className="text-[11px] text-slate-500">
                  内置默认：{installDirInfo.defaultInstallDir}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    installDirInfo && setDirInput(installDirInfo.defaultInstallDir)
                  }
                  className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
                >
                  恢复默认
                </button>
                <button
                  type="button"
                  onClick={() => void handleOpenInstallDirInOs()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>打开目录</span>
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDirModalOpen(false)}
                  className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-elevated"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={savingDir}
                  onClick={() => void handleSaveInstallDir()}
                  className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                >
                  {savingDir ? "保存中..." : "保存"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 版本选择与安装弹窗 */}
      {versionItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={() => !installing && setVersionItem(null)}
        >
          <div
            role="dialog"
            aria-label={`选择 ${versionItem.name} 版本`}
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <BrandIcon item={versionItem} />
                <div>
                  <h3 className="text-sm font-bold text-slate-100">
                    {versionItem.name} · 版本选择与安装
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-400">{versionItem.description}</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭版本弹窗"
                onClick={() => setVersionItem(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-300">可选版本</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {versionItem.availableVersions.map((ver) => {
                  const active = selectedVersion === ver.version;
                  return (
                    <button
                      key={ver.version}
                      type="button"
                      onClick={() => setSelectedVersion(ver.version)}
                      className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition ${
                        active
                          ? "border-accent bg-accent-soft font-semibold text-accent"
                          : "border-slate-800 bg-panel text-slate-200 hover:bg-elevated"
                      }`}
                    >
                      <span>{ver.label}</span>
                      <span className="font-mono text-[11px] opacity-80">{ver.version}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>包管理器命令预览</span>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard?.writeText(versionItem.installCommandPreview);
                    onNotify("已复制安装命令");
                  }}
                  className="inline-flex items-center gap-1 text-[11px] hover:text-slate-100"
                >
                  <ClipboardCopy className="h-3 w-3" />
                  <span>复制</span>
                </button>
              </div>
              <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-code p-2.5 font-mono text-[11px] text-slate-200">
                {versionItem.installCommandPreview}
              </pre>
            </div>

            {versionItem.dockerCommand && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Docker 快捷部署（可选）</span>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard?.writeText(versionItem.dockerCommand || "");
                      onNotify("已复制 Docker 命令");
                    }}
                    className="inline-flex items-center gap-1 text-[11px] hover:text-slate-100"
                  >
                    <ClipboardCopy className="h-3 w-3" />
                    <span>复制</span>
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-code p-2.5 font-mono text-[11px] text-slate-300">
                  {versionItem.dockerCommand}
                </pre>
              </div>
            )}

            {installing && (
              <div className="flex items-center gap-2 rounded-lg border border-accent-border bg-accent-soft px-3 py-2 text-xs text-accent">
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                <span>正在静默执行安装，请稍候...</span>
              </div>
            )}

            {installResult && (
              <div
                className={`space-y-1.5 rounded-lg border p-3 text-xs ${
                  installResult.ok
                    ? "border-accent-border bg-accent-soft/60 text-accent"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-400"
                }`}
              >
                <div className="font-semibold">{installResult.message}</div>
                {installResult.output && (
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded bg-panel/80 p-2 font-mono text-[10px] text-slate-200">
                    {installResult.output}
                  </pre>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setVersionItem(null)}
                className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-elevated"
              >
                关闭
              </button>
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleRequestInstall(versionItem, selectedVersion)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                <CloudDownload className="h-3.5 w-3.5" />
                <span>{installing ? "安装中..." : "一键安装所选版本"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 软件管理与在线配置文件抽屉 */}
      {drawerItem && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-[1px]"
          onClick={() => setDrawerItem(null)}
        >
          <div
            role="dialog"
            aria-label={`${drawerItem.name} 管理抽屉`}
            className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div className="flex items-center gap-3">
                <BrandIcon item={drawerItem} />
                <div>
                  <h3 className="text-sm font-bold text-slate-100">{drawerItem.name}</h3>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {drawerItem.category} · {drawerItem.installedVersion || drawerItem.latestVersion}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭管理抽屉"
                onClick={() => setDrawerItem(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-4 border-b border-slate-800 px-5 text-xs">
              <button
                type="button"
                onClick={() => setDrawerTab("overview")}
                className={`border-b-2 py-2.5 font-medium ${
                  drawerTab === "overview"
                    ? "border-accent font-semibold text-accent"
                    : "border-transparent text-slate-400 hover:text-slate-100"
                }`}
              >
                概览与控制
              </button>
              {drawerItem.hasConfig && (
                <button
                  type="button"
                  onClick={() => {
                    setDrawerTab("config");
                    void loadConfigFor(drawerItem);
                  }}
                  className={`border-b-2 py-2.5 font-medium ${
                    drawerTab === "config"
                      ? "border-accent font-semibold text-accent"
                      : "border-transparent text-slate-400 hover:text-slate-100"
                  }`}
                >
                  配置文件
                </button>
              )}
              <button
                type="button"
                onClick={() => setDrawerTab("versions")}
                className={`border-b-2 py-2.5 font-medium ${
                  drawerTab === "versions"
                    ? "border-accent font-semibold text-accent"
                    : "border-transparent text-slate-400 hover:text-slate-100"
                }`}
              >
                版本
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              {drawerTab === "overview" && (
                <>
                  <div className="space-y-2.5 rounded-xl border border-slate-800 bg-surface p-4">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">当前状态</span>
                      <span
                        className={`rounded-full px-2 py-0.5 font-semibold ${
                          drawerItem.running
                            ? "bg-accent-soft text-accent"
                            : drawerItem.installed
                              ? "bg-elevated text-slate-200"
                              : "bg-elevated text-slate-500"
                        }`}
                      >
                        {drawerItem.running
                          ? "运行中"
                          : drawerItem.installed
                            ? "已安装"
                            : "未安装"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">检测版本</span>
                      <span className="font-mono text-slate-100">
                        {drawerItem.installedVersion || "-"}
                      </span>
                    </div>
                    {drawerItem.defaultPort && (
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">默认端口</span>
                        <span className="font-mono text-slate-100">:{drawerItem.defaultPort}</span>
                      </div>
                    )}
                    {drawerItem.executablePath && (
                      <div className="space-y-1 pt-1">
                        <div className="flex items-center justify-between text-slate-400">
                          <span>可执行文件路径</span>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard?.writeText(drawerItem.executablePath || "");
                              onNotify("已复制路径");
                            }}
                            className="inline-flex items-center gap-1 hover:text-slate-100"
                          >
                            <Copy className="h-3 w-3" />
                            复制
                          </button>
                        </div>
                        <div className="break-all rounded-lg border border-slate-800 bg-panel p-2 font-mono text-[11px] text-slate-200">
                          {drawerItem.executablePath}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {drawerItem.connectKind && (
                      <button
                        type="button"
                        onClick={() => handleOpenRegisterModal(drawerItem)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                      >
                        <Database className="h-3.5 w-3.5" />
                        <span>一键注册到开发工作台</span>
                      </button>
                    )}
                    {drawerItem.kind === "server" && !drawerManagedSvc && (
                      <button
                        type="button"
                        onClick={() => handleCreateManagedFromSoftware(drawerItem)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加为托管服务</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleOpenInstallDirInOs()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>打开安装目录</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenHomepage(drawerItem)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                    >
                      <Globe className="h-3.5 w-3.5" />
                      <span>访问官网</span>
                    </button>
                  </div>

                  {drawerManagedSvc && (
                    <div className="space-y-3 rounded-xl border border-slate-800 bg-surface p-4">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-100">
                          已关联托管进程：{drawerManagedSvc.config.name}
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">
                          {drawerManagedSvc.running ? `PID ${drawerManagedSvc.pid}` : "已停止"}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {drawerManagedSvc.running ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleServiceAction(drawerManagedSvc, "restart")}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated"
                            >
                              <RotateCw className="h-3.5 w-3.5" />
                              重启
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleServiceAction(drawerManagedSvc, "stop")}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-400"
                            >
                              <Square className="h-3.5 w-3.5 fill-current" />
                              停止
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleServiceAction(drawerManagedSvc, "start")}
                            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg"
                          >
                            <Play className="h-3.5 w-3.5 fill-current" />
                            启动
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}

              {drawerTab === "config" && (
                <div className="flex h-full flex-col gap-3">
                  {loadingConfig ? (
                    <div className="flex items-center gap-2 text-slate-500">
                      <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                      <span>读取配置文件中...</span>
                    </div>
                  ) : (
                    <>
                      <div className="rounded-lg border border-slate-800 bg-elevated/40 px-3 py-2 font-mono text-[11px] text-slate-400">
                        {configFile?.filePath || drawerItem.configPathHint}
                        {configFile && !configFile.exists && (
                          <span className="ml-2 text-amber-400">（尚未创建，保存后自动写入）</span>
                        )}
                      </div>
                      <textarea
                        value={configContent}
                        onChange={(e) => setConfigContent(e.target.value)}
                        rows={16}
                        className="flex-1 rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-accent"
                      />
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => void loadConfigFor(drawerItem)}
                          className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated"
                        >
                          重新加载
                        </button>
                        <button
                          type="button"
                          disabled={savingConfig}
                          onClick={() => void handleSaveConfig()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                        >
                          <Save className="h-3.5 w-3.5" />
                          <span>{savingConfig ? "保存中..." : "保存配置"}</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {drawerTab === "versions" && (
                <div className="space-y-3">
                  <div className="space-y-2">
                    {drawerItem.availableVersions.map((ver) => (
                      <div
                        key={ver.version}
                        className="flex items-center justify-between rounded-xl border border-slate-800 bg-surface px-4 py-3"
                      >
                        <div>
                          <div className="font-semibold text-slate-100">{ver.label}</div>
                          <div className="font-mono text-[11px] text-slate-500">{ver.version}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setVersionItem(drawerItem);
                            setSelectedVersion(ver.version);
                            setInstallResult(null);
                            void handleRequestInstall(drawerItem, ver.version);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated"
                        >
                          <CloudDownload className="h-3.5 w-3.5" />
                          安装
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 自定义托管进程管理抽屉（完整保留原有启停/日志/L2 删除能力） */}
      {managedDrawerOpen && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-[1px]"
          onClick={() => setManagedDrawerOpen(false)}
        >
          <div
            role="dialog"
            aria-label="托管本地进程管理"
            className="flex h-full w-full max-w-2xl flex-col border-l border-slate-800 bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-bold text-slate-100">托管本地进程</h3>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  静默守护自定义本地服务并采集实时日志（Windows 全程无闪窗）
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setFormOpen(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>新增托管服务</span>
                </button>
                <button
                  type="button"
                  aria-label="关闭托管进程抽屉"
                  onClick={() => setManagedDrawerOpen(false)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-5 text-xs">
              {services.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 bg-surface p-8 text-center text-slate-500">
                  暂未添加自定义托管服务，点击右上角「新增托管服务」创建
                </div>
              ) : (
                services.map((svc) => (
                  <div
                    key={svc.config.id}
                    className={`space-y-3 rounded-xl border bg-surface p-4 ${
                      svc.running ? "border-accent/60" : "border-slate-800"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-bold text-slate-100">{svc.config.name}</div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                          {svc.config.command} {svc.config.args.join(" ")}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          svc.running
                            ? "bg-accent-soft text-accent"
                            : "bg-elevated text-slate-500"
                        }`}
                      >
                        {svc.running ? `运行中 PID ${svc.pid}` : "已停止"}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {svc.running ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleServiceAction(svc, "restart")}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-elevated"
                          >
                            <RotateCw className="h-3 w-3" />
                            重启
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleServiceAction(svc, "stop")}
                            className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-400"
                          >
                            <Square className="h-3 w-3 fill-current" />
                            停止
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleServiceAction(svc, "start")}
                          className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[11px] font-semibold text-accent-fg"
                        >
                          <Play className="h-3 w-3 fill-current" />
                          启动
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void fetchServiceLogs(svc.config.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-elevated"
                      >
                        <FileText className="h-3 w-3" />
                        <span>日志 ({svc.logLinesCount})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteService(svc)}
                        className="ml-auto inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2.5 py-1 text-[11px] text-red-400 hover:bg-red-500/10"
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </button>
                    </div>

                    {activeLogSvcId === svc.config.id && selectedSvcLogs && (
                      <pre className="max-h-48 overflow-auto rounded-lg border border-slate-800 bg-code p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                        {selectedSvcLogs.lines.length > 0
                          ? selectedSvcLogs.lines.join("\n")
                          : "暂无日志输出"}
                      </pre>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 新增托管服务弹窗 */}
      {formOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={() => setFormOpen(false)}
        >
          <div
            role="dialog"
            aria-label="新增托管服务"
            className="w-full max-w-lg space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">新增托管本地服务</h3>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
              <input
                type="text"
                placeholder="服务名称 *"
                value={svcName}
                onChange={(e) => setSvcName(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                placeholder="分类"
                value={svcCategory}
                onChange={(e) => setSvcCategory(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                placeholder="可执行命令（如 python / nginx） *"
                value={svcCommand}
                onChange={(e) => setSvcCommand(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent sm:col-span-2"
              />
              <textarea
                rows={3}
                placeholder="启动参数（每行一个）"
                value={svcArgsText}
                onChange={(e) => setSvcArgsText(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent sm:col-span-2"
              />
              <input
                type="text"
                placeholder="工作目录（可选）"
                value={svcCwd}
                onChange={(e) => setSvcCwd(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="number"
                placeholder="监听端口（可选）"
                value={svcPort}
                onChange={(e) => setSvcPort(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                placeholder="备注说明（可选）"
                value={svcNotes}
                onChange={(e) => setSvcNotes(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent sm:col-span-2"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveManagedService()}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                保存服务
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 一键注册到开发工作台弹窗 */}
      {regItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={() => setRegItem(null)}
        >
          <div
            role="dialog"
            aria-label="注册连接至开发工作台"
            className="w-full max-w-md space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">
                注册 {regItem.name} 到开发工作台
              </h3>
              <button
                type="button"
                onClick={() => setRegItem(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
              <input
                type="text"
                placeholder="连接名称"
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent sm:col-span-2"
              />
              <input
                type="text"
                placeholder="主机地址"
                value={regHost}
                onChange={(e) => setRegHost(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="number"
                placeholder="端口"
                value={regPort}
                onChange={(e) => setRegPort(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                placeholder="用户名（可选）"
                value={regUser}
                onChange={(e) => setRegUser(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                placeholder="默认库名"
                value={regDb}
                onChange={(e) => setRegDb(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="password"
                placeholder="密码（经 AES-256-GCM 加密存储）"
                value={regPassword}
                onChange={(e) => setRegPassword(e.target.value)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent sm:col-span-2"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setRegItem(null)}
                className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSubmitRegisterConnection()}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                加密注册并进入
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消操作");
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
