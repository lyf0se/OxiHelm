import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  CloudDownload,
  Copy,
  Database,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Globe,
  LayoutGrid,
  List,
  PackageX,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  Settings,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { SoftwareBrandIcon } from "../components/SoftwareBrandIcon";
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
  SoftwareInstallTaskState,
  SoftwareLogsResult,
} from "../types/oxihelm";

function isTaskActive(task?: SoftwareInstallTaskState): boolean {
  return Boolean(
    task &&
      (task.phase === "downloading" ||
        task.phase === "extracting" ||
        task.phase === "installing"),
  );
}

function formatBytesMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

function formatTaskSummary(task: SoftwareInstallTaskState): string {
  if (task.phase === "downloading") {
    const speedPart = task.speedBps > 0 ? ` · ${formatBytesMb(task.speedBps)} MB/s` : "";
    if (task.totalBytes > 0) {
      return `正在下载 ${formatBytesMb(task.downloadedBytes)} / ${formatBytesMb(task.totalBytes)} MB${speedPart}`;
    }
    if (task.downloadedBytes > 0) {
      return `正在下载 ${formatBytesMb(task.downloadedBytes)} MB${speedPart}`;
    }
    return task.message || "正在连接官方源...";
  }
  return task.message || "正在后台处理...";
}

function getInstallMode(item: SoftwareCatalogItem): "portable" | "package_manager" | "manual" {
  if (
    item.installMode === "package_manager" ||
    item.installMode === "manual" ||
    item.installMode === "portable"
  ) {
    return item.installMode;
  }
  return "portable";
}

function getTaskPercent(task: SoftwareInstallTaskState): number | null {
  if (task.totalBytes > 0) {
    return Math.min(100, Math.round((task.downloadedBytes / task.totalBytes) * 100));
  }
  return null;
}

function cleanVersionLabel(ver: string): string {
  return ver.trim().replace(/^[vV]/, "") || "latest";
}

function joinWinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("/") && !base.includes("\\") ? "/" : "\\";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  return [trimmedBase, ...parts].join(sep);
}

function getEnvValue(content: string, key: string): string {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m");
  const m = content.match(re);
  return m ? m[1].trim() : "";
}

function setEnvValue(content: string, key: string, value: string): string {
  const re = new RegExp(`^(\\s*${key}\\s*=).*$`, "m");
  if (re.test(content)) {
    return content.replace(re, `$1${value}`);
  }
  const sep = content.endsWith("\n") || !content ? "" : "\n";
  return `${content}${sep}${key}=${value}\n`;
}

interface ServicesWorkbenchProps {
  onNotify: (msg: string) => void;
  onConnectionRegistered: (conn: ConnectionSummary) => void;
}

/** 7 项纵向分类导航。 */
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

function BrandIcon({ item, size = "md" }: { item: SoftwareCatalogItem; size?: "sm" | "md" }) {
  return <SoftwareBrandIcon id={item.id} category={item.category} size={size} />;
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
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  // 安装目录弹窗
  const [dirModalOpen, setDirModalOpen] = useState(false);
  const [dirInput, setDirInput] = useState("");
  const [savingDir, setSavingDir] = useState(false);

  // 一键安装路径确认弹窗（提交后立即关闭，在后台非阻塞下载与安装）
  const [installModal, setInstallModal] = useState<{
    item: SoftwareCatalogItem;
    version: string;
    path: string;
    setParentAsDefault: boolean;
  } | null>(null);
  const [startingInstall, setStartingInstall] = useState(false);
  const [installTasks, setInstallTasks] = useState<Record<string, SoftwareInstallTaskState>>({});
  const [expandedTaskError, setExpandedTaskError] = useState<Record<string, boolean>>({});
  const prevActiveRef = useRef<Record<string, boolean>>({});
  const completedHandledRef = useRef<Set<string>>(new Set());

  // 统一 4 标签软件服务管理弹窗（服务 / 版本管理 / 配置文件 / 日志）
  const [drawerItem, setDrawerItem] = useState<SoftwareCatalogItem | null>(null);
  const [drawerTab, setDrawerTab] = useState<"service" | "versions" | "config" | "logs">("service");
  const [configFile, setConfigFile] = useState<SoftwareConfigFile | null>(null);
  const [configContent, setConfigContent] = useState("");
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [credUser, setCredUser] = useState("");
  const [credPass, setCredPass] = useState("");
  const [showCredPass, setShowCredPass] = useState(false);
  const [showCmdRef, setShowCmdRef] = useState(false);
  const [swLogs, setSwLogs] = useState<SoftwareLogsResult | null>(null);
  const [swLogTab, setSwLogTab] = useState<"stdout" | "stderr">("stdout");
  const [loadingSwLogs, setLoadingSwLogs] = useState(false);
  const [quickStartPort, setQuickStartPort] = useState("");
  const [quickStarting, setQuickStarting] = useState(false);
  const [activatingVer, setActivatingVer] = useState<string | null>(null);

  const PATH_ACTIVATABLE_IDS = new Set([
    "nodejs",
    "java",
    "go",
    "python",
    "php",
    "bun",
    "deno",
    "rust",
    "zig",
    "ruby",
    "perl",
    "gradle",
    "dotnet",
    "flutter",
  ]);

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

  const applyTaskUpdate = useCallback(
    (task: SoftwareInstallTaskState) => {
      const wasActive = Boolean(prevActiveRef.current[task.softwareId]);
      const nowActive = isTaskActive(task);

      if (task.phase === "completed") {
        const key = `${task.softwareId}:${task.updatedAtMs}`;
        if (!completedHandledRef.current.has(key)) {
          completedHandledRef.current.add(key);
          prevActiveRef.current[task.softwareId] = false;
          onNotify(task.message);
          void oxiBridge.runtimeDismissInstallTask(task.softwareId);
          setInstallTasks((prev) => {
            const next = { ...prev };
            delete next[task.softwareId];
            return next;
          });
          void loadAll();
        }
        return;
      }

      prevActiveRef.current[task.softwareId] = nowActive;

      setInstallTasks((prev) => {
        const existing = prev[task.softwareId];
        // 单调合并：防止延迟返回的旧状态快照覆盖更新后的进度或终态
        if (
          existing &&
          isTaskActive(task) &&
          existing.updatedAtMs > task.updatedAtMs
        ) {
          return prev;
        }
        if (task.phase === "cancelled") {
          const next = { ...prev };
          delete next[task.softwareId];
          return next;
        }
        return { ...prev, [task.softwareId]: task };
      });

      if (wasActive && !nowActive) {
        if (task.phase === "cancelled" || task.phase === "failed") {
          onNotify(task.message);
        }
      }
    },
    [loadAll, onNotify],
  );

  // 初始化后台安装任务快照并订阅流式进度事件
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void oxiBridge
      .runtimeListInstallTasks()
      .then((list) => {
        if (disposed) return;
        const map: Record<string, SoftwareInstallTaskState> = {};
        for (const t of list) {
          if (t.phase !== "cancelled") {
            map[t.softwareId] = t;
            prevActiveRef.current[t.softwareId] = isTaskActive(t);
          }
        }
        setInstallTasks(map);
      })
      .catch(() => {});

    void oxiBridge
      .subscribeSoftwareInstallProgress((evt) => {
        if (!disposed) applyTaskUpdate(evt);
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyTaskUpdate]);

  // 存在活跃任务时启用 500ms 轻量轮询兜底，防止窗口失焦或事件丢失导致进度停滞
  const hasActiveInstallTask = useMemo(
    () => Object.values(installTasks).some((t) => isTaskActive(t)),
    [installTasks],
  );
  useEffect(() => {
    if (!hasActiveInstallTask) return;
    const timer = window.setInterval(() => {
      void oxiBridge
        .runtimeListInstallTasks()
        .then((list) => {
          for (const task of list) {
            applyTaskUpdate(task);
          }
        })
        .catch(() => {});
    }, 500);
    return () => window.clearInterval(timer);
  }, [hasActiveInstallTask, applyTaskUpdate]);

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

  const syncCredFromEnv = useCallback((id: string, raw: string) => {
    if (id === "rustfs") {
      setCredUser(getEnvValue(raw, "RUSTFS_ACCESS_KEY"));
      setCredPass(getEnvValue(raw, "RUSTFS_SECRET_KEY"));
    } else if (id === "minio") {
      setCredUser(getEnvValue(raw, "MINIO_ROOT_USER"));
      setCredPass(getEnvValue(raw, "MINIO_ROOT_PASSWORD"));
    }
  }, []);

  const loadConfigFor = useCallback(
    async (item: SoftwareCatalogItem) => {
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
        syncCredFromEnv(item.id, cfg.content);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingConfig(false);
      }
    },
    [syncCredFromEnv],
  );

  const loadSoftwareLogs = useCallback(async (softwareId: string) => {
    setLoadingSwLogs(true);
    try {
      const res = await oxiBridge.runtimeSoftwareLogs(softwareId);
      setSwLogs(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSwLogs(false);
    }
  }, []);

  const openDrawer = (
    item: SoftwareCatalogItem,
    tab: "service" | "versions" | "config" | "logs",
  ) => {
    setDrawerItem(item);
    setDrawerTab(tab);
    setShowCmdRef(false);
    if (tab === "config" || item.hasConfig) {
      void loadConfigFor(item);
    } else {
      setConfigFile(null);
      setConfigContent("");
    }
    if (tab === "logs") {
      void loadSoftwareLogs(item.id);
    } else {
      setSwLogs(null);
    }
  };

  const openInstallPathModal = (item: SoftwareCatalogItem, version?: string) => {
    const targetVer = version || item.availableVersions[0]?.version || item.latestVersion;
    const cleanVer = cleanVersionLabel(targetVer);
    const rootDir = installDirInfo?.installDir || "C:\\OxiHelm\\apps";
    setError(null);
    setInstallModal({
      item,
      version: targetVer,
      path: joinWinPath(rootDir, item.id, cleanVer),
      setParentAsDefault: false,
    });
  };

  const handleConfirmInstall = async () => {
    if (!installModal) return;
    setStartingInstall(true);
    setError(null);
    const target = installModal;
    const mode = getInstallMode(target.item);
    // 在发起 IPC 前先标记活跃态，避免超小文件在 Promise 返回前推送 completed 产生竞态
    prevActiveRef.current[target.item.id] = true;
    try {
      const task = await oxiBridge.runtimeStartSoftwareInstall({
        softwareId: target.item.id,
        version: target.version,
        installPath: mode === "portable" ? target.path.trim() || null : null,
        setParentAsDefault: mode === "portable" ? target.setParentAsDefault : false,
        confirmed: true,
        confirmPhrase: null,
      });
      setInstallModal(null);
      if (task.phase === "completed") {
        applyTaskUpdate(task);
      } else {
        setInstallTasks((prev) => {
          const existing = prev[task.softwareId];
          if (existing && existing.updatedAtMs > task.updatedAtMs) {
            return prev;
          }
          return { ...prev, [task.softwareId]: task };
        });
        prevActiveRef.current[task.softwareId] = isTaskActive(task);
        onNotify(`已开始后台安装 ${target.item.name} ${cleanVersionLabel(target.version)}`);
      }
    } catch (err) {
      prevActiveRef.current[target.item.id] = false;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingInstall(false);
    }
  };

  const handleCancelInstall = async (softwareId: string) => {
    try {
      const ok = await oxiBridge.runtimeCancelSoftwareInstall(softwareId);
      if (ok) {
        onNotify("正在取消下载/安装...");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDismissTask = (softwareId: string) => {
    void oxiBridge.runtimeDismissInstallTask(softwareId);
    setInstallTasks((prev) => {
      const next = { ...prev };
      delete next[softwareId];
      return next;
    });
    setExpandedTaskError((prev) => {
      const next = { ...prev };
      delete next[softwareId];
      return next;
    });
  };

  const handleSaveCreds = async () => {
    if (!drawerItem) return;
    let next = configContent;
    if (drawerItem.id === "rustfs") {
      next = setEnvValue(next, "RUSTFS_ACCESS_KEY", credUser.trim());
      next = setEnvValue(next, "RUSTFS_SECRET_KEY", credPass);
    } else if (drawerItem.id === "minio") {
      next = setEnvValue(next, "MINIO_ROOT_USER", credUser.trim());
      next = setEnvValue(next, "MINIO_ROOT_PASSWORD", credPass);
    }
    setConfigContent(next);
    setSavingConfig(true);
    try {
      const saved = await oxiBridge.runtimeWriteSoftwareConfig(drawerItem.id, next);
      setConfigFile(saved);
      onNotify("已保存登录账号与密码");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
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

  useEffect(() => {
    setQuickStartPort(drawerItem?.defaultPort ? String(drawerItem.defaultPort) : "");
  }, [drawerItem?.id, drawerItem?.defaultPort]);

  const handleQuickStartSoftware = async (item: SoftwareCatalogItem) => {
    setQuickStarting(true);
    setError(null);
    try {
      const parsedPort = Number(quickStartPort.trim());
      const portArg = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : null;
      const status = await oxiBridge.runtimeQuickStartSoftware(
        item.id,
        item.installedVersion ?? null,
        portArg,
      );
      onNotify(
        `${item.name} 已初始化并启动（PID ${status.pid ?? "-"}，端口 ${status.config.port ?? "-"}）`,
      );
      await loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify(msg);
    } finally {
      setQuickStarting(false);
    }
  };

  const handleActivateVersion = async (item: SoftwareCatalogItem, version: string) => {
    const key = `${item.id}:${version}`;
    setActivatingVer(key);
    setError(null);
    try {
      const msg = await oxiBridge.runtimeActivateSoftwareVersion(item.id, version);
      onNotify(msg);
      await loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify(msg);
    } finally {
      setActivatingVer(null);
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左侧 216px 纵向分类侧轨（数量角标 + 底部固定安装目录与托管进程入口） */}
      <aside className="flex w-[216px] shrink-0 flex-col justify-between border-r border-slate-800 bg-canvas/55 p-3">
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          <div className="rounded-xl border border-slate-800/80 bg-panel px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-100">
              <Boxes className="h-4 w-4 text-accent" />
              <span>软件服务</span>
            </div>
            <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
              <span>
                已装 <strong className="tabular-nums text-slate-200">{installedCount}</strong> / {catalog.length}
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${runningCount > 0 ? "bg-emerald-500" : "bg-slate-400"}`}
                />
                运行 <strong className="tabular-nums text-slate-200">{runningCount}</strong>
              </span>
            </div>
          </div>

          <nav aria-label="软件服务分类" className="space-y-0.5">
            {CATEGORIES.map((cat) => {
              const active = categoryFilter === cat;
              const count =
                cat === "全部分类"
                  ? catalog.length
                  : catalog.filter((c) => c.category === cat).length;
              return (
                <button
                  key={cat}
                  type="button"
                  aria-label={cat}
                  onClick={() => setCategoryFilter(cat)}
                  className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm transition ${
                    active
                      ? "bg-accent-soft font-semibold text-accent"
                      : "font-medium text-slate-400 hover:bg-panel/70 hover:text-slate-100"
                  }`}
                >
                  <span className="truncate">{cat}</span>
                  <span
                    aria-hidden="true"
                    className={`ml-2 shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                      active ? "bg-panel/80 text-accent" : "bg-elevated/80 text-slate-500"
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* 底部固定操作入口 */}
        <div className="mt-3 space-y-1.5 border-t border-slate-800/80 pt-3">
          <div className="group relative">
            <button
              type="button"
              onClick={() => {
                setDirInput(installDirInfo?.installDir ?? "");
                setDirModalOpen(true);
              }}
              className="flex w-full items-center gap-2 rounded-xl border border-slate-800 bg-panel px-3 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <span>安装目录</span>
            </button>
            {installDirInfo && (
              <div className="pointer-events-none absolute bottom-full left-0 z-30 mb-2 hidden w-max max-w-xl whitespace-nowrap rounded-lg border border-white/10 bg-[#18181B] px-3 py-2 text-xs text-[#FAFAFA] shadow-xl group-hover:block">
                默认安装目录：{installDirInfo.installDir}（点击修改）
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setManagedDrawerOpen(true)}
            className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-panel px-3 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <Server className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span>托管进程</span>
            </span>
            <span className="rounded bg-elevated px-1.5 font-mono text-[10px] tabular-nums text-slate-500">
              {services.length}
            </span>
          </button>
        </div>
      </aside>

      {/* 右侧主目录区 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-panel">
        {/* 顶栏：搜索 + 状态分段切换 + 网格/列表切换 + 刷新 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-slate-800 bg-panel px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索软件名称或描述"
                className="w-60 rounded-lg border border-slate-800 bg-canvas/60 py-1.5 pl-8 pr-2.5 text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
              />
            </div>

            <div className="inline-flex items-center gap-0.5 rounded-lg border border-slate-800 bg-elevated/60 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusFilter === "all"
                    ? "bg-panel font-semibold text-accent shadow-2xs"
                    : "text-slate-500 hover:text-slate-100"
                }`}
              >
                <span>全部</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter("installed")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusFilter === "installed"
                    ? "bg-panel font-semibold text-accent shadow-2xs"
                    : "text-slate-500 hover:text-slate-100"
                }`}
              >
                <span>已安装</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter("running")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusFilter === "running"
                    ? "bg-panel font-semibold text-accent shadow-2xs"
                    : "text-slate-500 hover:text-slate-100"
                }`}
              >
                <span>运行中</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-slate-800 bg-elevated/60 p-0.5">
              <button
                type="button"
                aria-label="网格视图"
                title="网格视图"
                onClick={() => setViewMode("grid")}
                className={`rounded-md p-1.5 transition ${
                  viewMode === "grid"
                    ? "bg-panel text-accent shadow-2xs"
                    : "text-slate-500 hover:text-slate-100"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="列表视图"
                title="列表视图"
                onClick={() => setViewMode("list")}
                className={`rounded-md p-1.5 transition ${
                  viewMode === "list"
                    ? "bg-panel text-accent shadow-2xs"
                    : "text-slate-500 hover:text-slate-100"
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              disabled={loadingCatalog}
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? "animate-spin" : ""}`} />
              <span>刷新</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-500">
            {error}
          </div>
        )}

        {/* 目录内容：网格 / 紧凑列表双视图 */}
        <div className="flex-1 overflow-y-auto bg-canvas/45 p-4">
          {loadingCatalog && catalog.length === 0 ? (
            <div className="flex h-64 items-center justify-center gap-2 text-xs text-slate-500">
              <RefreshCw className="h-4 w-4 animate-spin text-accent" />
              <span>正在并发探测本机 39 款软件与服务...</span>
            </div>
          ) : filteredCatalog.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface text-xs text-slate-500">
              <Boxes className="h-8 w-8 text-slate-400" />
              <span>当前筛选条件下暂无匹配的软件条目</span>
            </div>
          ) : viewMode === "grid" ? (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {filteredCatalog.map((item) => {
                const task = installTasks[item.id];
                const taskActive = isTaskActive(task);
                const taskPct = task ? getTaskPercent(task) : null;
                const showErrDetail = Boolean(expandedTaskError[item.id]);
                return (
                <div
                  key={item.id}
                  className={`flex flex-col justify-between rounded-2xl border bg-surface p-4 transition-all duration-150 hover:-translate-y-0.5 hover:shadow-md ${
                    item.running
                      ? "border-accent/55 ring-1 ring-accent/20"
                      : "border-slate-800/90 hover:border-slate-700"
                  }`}
                >
                  <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-3">
                          <BrandIcon item={item} />
                          <div className="min-w-0 leading-tight">
                            <div className="truncate text-sm font-bold text-slate-100">
                              {item.name}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                              {item.installed ? (
                                <>
                                  <span
                                    className={`inline-flex items-center gap-1 font-medium ${
                                      item.running ? "text-emerald-600 dark:text-emerald-400" : "text-slate-400"
                                    }`}
                                  >
                                    <span
                                      className={`h-1.5 w-1.5 rounded-full ${
                                        item.running ? "bg-emerald-500" : "bg-slate-400"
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

                      {task && taskActive && (
                        <div className="mt-2.5 space-y-1.5">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                              <div
                                className={`h-full rounded-full transition-all duration-150 ${
                                  taskPct === null
                                    ? "w-2/5 animate-pulse bg-sky-500/80"
                                    : "bg-sky-500"
                                }`}
                                style={taskPct !== null ? { width: `${Math.max(taskPct, 2)}%` } : undefined}
                              />
                            </div>
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="min-w-0 truncate tabular-nums text-slate-400">
                              {formatTaskSummary(task)}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCancelInstall(item.id)}
                              className="shrink-0 font-medium text-red-500 hover:underline"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      )}

                      {task && !taskActive && task.phase === "failed" && (
                        <div className="mt-2.5 space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-500">
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate font-medium">{task.message}</span>
                            <div className="flex shrink-0 items-center gap-2">
                              {task.output && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedTaskError((prev) => ({
                                      ...prev,
                                      [item.id]: !prev[item.id],
                                    }))
                                  }
                                  className="underline-offset-2 hover:underline"
                                >
                                  {showErrDetail ? "收起" : "详情"}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleDismissTask(item.id)}
                                className="text-slate-400 hover:text-slate-100"
                              >
                                关闭
                              </button>
                            </div>
                          </div>
                          {showErrDetail && task.output && (
                            <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded-lg bg-panel/85 p-2 font-mono text-[10px] text-slate-200">
                              {task.output}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>

                    {/* 底部操作条（未安装 / 已安装双态） */}
                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-800/70 pt-3">
                      {item.installed ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openDrawer(item, "service")}
                            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-semibold text-slate-100 transition hover:bg-elevated"
                          >
                            管理
                          </button>
                          <button
                            type="button"
                            onClick={() => openDrawer(item, "versions")}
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
                      ) : getInstallMode(item) === "manual" ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              openDrawer(item, "versions");
                              setShowCmdRef(true);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-elevated/60 px-3 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated hover:text-slate-100"
                          >
                            <Globe className="h-3.5 w-3.5" />
                            <span>部署指引</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openDrawer(item, "versions")}
                            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                          >
                            <span>选择版本</span>
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={taskActive}
                            onClick={() => openInstallPathModal(item)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-elevated/60 px-3 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {taskActive ? (
                              <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
                            ) : (
                              <CloudDownload className="h-3.5 w-3.5" />
                            )}
                            <span>一键安装</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openDrawer(item, "versions")}
                            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                          >
                            <span>选择版本</span>
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-slate-800 bg-surface">
              <table className="w-full min-w-[680px] text-left text-sm">
                <thead className="border-b border-slate-800 bg-elevated/60 text-xs text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">软件名称</th>
                    <th className="px-4 py-2.5 font-medium">分类</th>
                    <th className="px-4 py-2.5 font-medium">状态</th>
                    <th className="px-4 py-2.5 font-medium">版本</th>
                    <th className="px-4 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredCatalog.map((item) => {
                    const task = installTasks[item.id];
                    const taskActive = isTaskActive(task);
                    return (
                    <tr key={item.id} className="hover:bg-accent-soft/20">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2.5">
                          <BrandIcon item={item} size="sm" />
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-100">{item.name}</div>
                            <div className="max-w-[260px] truncate text-xs text-slate-500">
                              {item.description}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-400">
                        {item.category}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5">
                        {task && taskActive ? (
                          <div className="flex items-center gap-2 text-[11px]">
                            <span className="max-w-[200px] truncate text-accent">
                              {formatTaskSummary(task)}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCancelInstall(item.id)}
                              className="font-medium text-red-500 hover:underline"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
                              item.running
                                ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                                : item.installed
                                  ? "bg-elevated text-slate-300"
                                  : "text-slate-500"
                            }`}
                          >
                            {item.running ? "运行中" : item.installed ? "已安装" : "未安装"}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs text-slate-400">
                        {item.installed ? item.installedVersion || item.latestVersion : item.latestVersion}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        {item.installed ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openDrawer(item, "service")}
                              className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-elevated"
                            >
                              管理
                            </button>
                            {item.hasConfig && (
                              <button
                                type="button"
                                onClick={() => openDrawer(item, "config")}
                                className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:bg-elevated"
                              >
                                配置
                              </button>
                            )}
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              openDrawer(item, "versions");
                              if (getInstallMode(item) === "manual") setShowCmdRef(true);
                            }}
                            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
                          >
                            {getInstallMode(item) === "manual" ? "部署指引" : "选择版本"}
                          </button>
                        )}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* 安装目录设置弹窗 */}
      {dirModalOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClose={() => setDirModalOpen(false)}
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
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={dirInput}
                  onChange={(e) => setDirInput(e.target.value)}
                  placeholder="例如 C:\OxiHelm\apps"
                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const picked = await oxiBridge.runtimePickDirectory(dirInput);
                      if (picked) setDirInput(picked);
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : String(err));
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                  <span>选择目录</span>
                </button>
              </div>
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
        </ModalBackdrop>
      )}

      {/* 统一 4 标签软件服务管理弹窗（服务 / 版本管理 / 配置文件 / 日志） */}
      {drawerItem && (
        <ModalBackdrop
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]"
          onClose={() => setDrawerItem(null)}
        >
          <div
            role="dialog"
            aria-label={`${drawerItem.name} 管理抽屉`}
            className="flex h-[min(640px,88vh)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-panel shadow-2xl"
          >
            {/* 顶栏：图标 + 名称 + 状态/端口胶囊 + 描述 + 关闭 */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
              <div className="flex min-w-0 items-center gap-3">
                <BrandIcon item={drawerItem} />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-bold text-slate-100">{drawerItem.name}</h3>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                        drawerItem.running
                          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : drawerItem.installed
                            ? "bg-elevated text-slate-300"
                            : "bg-elevated text-slate-500"
                      }`}
                    >
                      {drawerItem.running
                        ? "运行中"
                        : drawerItem.installed
                          ? "已停止"
                          : "未安装"}
                    </span>
                    {drawerItem.defaultPort && (
                      <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                        端口 {drawerItem.defaultPort}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-xs text-slate-500">{drawerItem.description}</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭管理抽屉"
                onClick={() => setDrawerItem(null)}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-elevated text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* 4 分段胶囊标签栏 + 右侧官网入口 */}
            <div className="flex shrink-0 items-center justify-between gap-3 px-5 py-3">
              <div className="inline-flex items-center gap-1 rounded-xl border border-slate-800 bg-elevated/55 p-1 text-xs">
                {(
                  [
                    ["service", "服务"],
                    ["versions", "版本管理"],
                    ["config", "配置文件"],
                    ["logs", "日志"],
                  ] as const
                ).map(([tabId, label]) => {
                  const active = drawerTab === tabId;
                  return (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => {
                        setDrawerTab(tabId);
                        if (tabId === "config" && drawerItem.hasConfig) {
                          void loadConfigFor(drawerItem);
                        } else if (tabId === "logs") {
                          void loadSoftwareLogs(drawerItem.id);
                        }
                      }}
                      className={`rounded-lg px-3.5 py-1.5 font-medium transition ${
                        active
                          ? "bg-accent font-semibold text-accent-fg shadow-2xs"
                          : "text-slate-400 hover:bg-panel/70 hover:text-slate-100"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => void handleOpenHomepage(drawerItem)}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-400 transition hover:bg-elevated hover:text-slate-100"
              >
                <Globe className="h-3.5 w-3.5" />
                <span>官网</span>
              </button>
            </div>

            {/* 主体内容区 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 text-xs">
              {drawerTab === "service" && (
                !drawerItem.installed ? (
                  <div className="flex h-full min-h-[280px] flex-col items-center justify-center gap-3 text-center">
                    <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-elevated text-slate-400">
                      <PackageX className="h-6 w-6" />
                    </span>
                    <div className="text-sm text-slate-400">
                      尚未安装任何 {drawerItem.name} 版本
                    </div>
                    <button
                      type="button"
                      onClick={() => setDrawerTab("versions")}
                      className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
                    >
                      前往版本管理安装
                    </button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="space-y-2.5 rounded-xl border border-slate-800 bg-surface p-4">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">当前状态</span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            drawerItem.running
                              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                              : "bg-elevated text-slate-200"
                          }`}
                        >
                          {drawerItem.running ? "运行中" : "已安装"}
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
                          <span className="font-mono text-slate-100">
                            :{drawerItem.defaultPort}
                          </span>
                        </div>
                      )}
                      {drawerItem.executablePath && (
                        <div className="space-y-1 pt-1">
                          <div className="flex items-center justify-between text-slate-400">
                            <span>可执行文件路径</span>
                            <button
                              type="button"
                              onClick={async () => {
                                await navigator.clipboard?.writeText(
                                  drawerItem.executablePath || "",
                                );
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

                    {drawerItem.quickServiceSupported && (!drawerManagedSvc || !drawerManagedSvc.running) && (
                      <div className="space-y-2.5 rounded-xl border border-accent-border/60 bg-accent-soft/25 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-semibold text-slate-100">
                              一键自动初始化并启动 {drawerItem.name}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              自动创建版本隔离数据目录、冷初始化配置并检测端口冲突，退出 OxiHelm 时自动清理进程树。
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="inline-flex items-center gap-1.5 text-xs text-slate-400">
                            <span>监听端口</span>
                            <input
                              type="number"
                              min={1}
                              max={65535}
                              value={quickStartPort}
                              onChange={(e) => setQuickStartPort(e.target.value)}
                              placeholder={String(drawerItem.defaultPort ?? 8080)}
                              className="w-24 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                            />
                          </label>
                          <button
                            type="button"
                            disabled={quickStarting}
                            onClick={() => void handleQuickStartSoftware(drawerItem)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
                          >
                            {quickStarting ? (
                              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Play className="h-3.5 w-3.5 fill-current" />
                            )}
                            <span>{quickStarting ? "初始化并启动中..." : "一键初始化并启动"}</span>
                          </button>
                        </div>
                      </div>
                    )}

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
                        onClick={() =>
                          void oxiBridge
                            .runtimeOpenSoftwareDir(drawerItem.id, "install")
                            .catch((e) => onNotify(String(e)))
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>打开安装目录</span>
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
                                onClick={() =>
                                  void handleServiceAction(drawerManagedSvc, "restart")
                                }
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
                  </div>
                )
              )}

              {drawerTab === "versions" && (
                <div className="space-y-4">
                  {drawerItem.installed &&
                    drawerItem.executablePath &&
                    !drawerItem.availableVersions.some((v) => v.installed) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3.5 py-2.5 text-xs">
                        <div className="min-w-0 flex-1">
                          <span className="font-medium text-emerald-600 dark:text-emerald-400">
                            检测到本机已安装：
                          </span>
                          <span className="break-all font-mono text-[11px] text-slate-300">
                            {drawerItem.executablePath}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void oxiBridge.runtimeOpenSoftwareDir(drawerItem.id, "install")
                          }
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          <span>目录</span>
                        </button>
                      </div>
                    )}
                  <div className="overflow-hidden rounded-xl border border-slate-800 bg-surface">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-800 bg-elevated/45 text-slate-400">
                        <tr>
                          <th className="px-4 py-2.5 font-semibold">库</th>
                          <th className="px-4 py-2.5 font-semibold">版本</th>
                          <th className="px-4 py-2.5 font-semibold">是否安装</th>
                          <th className="px-4 py-2.5 text-right font-semibold">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {drawerItem.availableVersions.map((ver) => {
                          const cleanVer = cleanVersionLabel(ver.version);
                          const isVerInstalled = Boolean(ver.installed);
                          const drawerTask = installTasks[drawerItem.id];
                          const rowInstalling =
                            isTaskActive(drawerTask) &&
                            drawerTask &&
                            cleanVersionLabel(drawerTask.version) === cleanVer;
                          return (
                            <tr key={ver.version} className="hover:bg-elevated/35">
                              <td className="px-4 py-3 font-medium text-slate-100">
                                <span className="inline-flex items-center gap-2">
                                  <CloudDownload className="h-3.5 w-3.5 text-slate-400" />
                                  <span>
                                    {drawerItem.name}-{cleanVer}
                                  </span>
                                </span>
                              </td>
                              <td className="px-4 py-3 font-mono text-slate-300">{cleanVer}</td>
                              <td className="px-4 py-3">
                                {isVerInstalled ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-600 dark:text-emerald-400">
                                    已安装
                                  </span>
                                ) : (
                                  <span className="text-slate-500">—</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 text-right">
                                {rowInstalling && drawerTask ? (
                                  <div className="inline-flex flex-col items-end gap-1 text-[11px]">
                                    <div className="h-1.5 w-32 overflow-hidden rounded-full bg-elevated">
                                      <div
                                        className={`h-full rounded-full transition-all duration-150 ${
                                          getTaskPercent(drawerTask) === null
                                            ? "w-2/5 animate-pulse bg-sky-500/80"
                                            : "bg-sky-500"
                                        }`}
                                        style={
                                          getTaskPercent(drawerTask) !== null
                                            ? { width: `${Math.max(getTaskPercent(drawerTask)!, 2)}%` }
                                            : undefined
                                        }
                                      />
                                    </div>
                                    <div className="inline-flex items-center gap-2">
                                      <span className="max-w-[180px] truncate tabular-nums text-slate-400">
                                        {formatTaskSummary(drawerTask)}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => void handleCancelInstall(drawerItem.id)}
                                        className="font-medium text-red-500 hover:underline"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  </div>
                                ) : isVerInstalled ? (
                                  <div className="inline-flex items-center gap-2">
                                    {PATH_ACTIVATABLE_IDS.has(drawerItem.id) &&
                                      (drawerItem.activeVersion === cleanVer ? (
                                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                          默认 PATH
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={activatingVer === `${drawerItem.id}:${ver.version}`}
                                          onClick={() =>
                                            void handleActivateVersion(drawerItem, ver.version)
                                          }
                                          className="font-semibold text-accent hover:underline disabled:opacity-50"
                                        >
                                          {activatingVer === `${drawerItem.id}:${ver.version}`
                                            ? "切换中..."
                                            : "设为默认"}
                                        </button>
                                      ))}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void oxiBridge.runtimeOpenSoftwareDir(
                                          drawerItem.id,
                                          "install",
                                        )
                                      }
                                      className="font-medium text-slate-300 hover:text-accent"
                                    >
                                      目录
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        openInstallPathModal(drawerItem, ver.version)
                                      }
                                      className="font-medium text-slate-300 hover:text-accent"
                                    >
                                      重装
                                    </button>
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        try {
                                          await oxiBridge.runtimeUninstallSoftwareVersion(
                                            drawerItem.id,
                                            ver.version,
                                          );
                                          onNotify(`已卸载 ${drawerItem.name} ${cleanVer}`);
                                          await loadAll();
                                        } catch (err) {
                                          onNotify(String(err));
                                        }
                                      }}
                                      className="font-medium text-red-500 hover:underline"
                                    >
                                      卸载
                                    </button>
                                  </div>
                                ) : getInstallMode(drawerItem) === "manual" ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleOpenHomepage(drawerItem)}
                                    className="font-semibold text-accent hover:underline"
                                  >
                                    打开官网
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => openInstallPathModal(drawerItem, ver.version)}
                                    className="font-semibold text-accent hover:underline"
                                  >
                                    安装
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* 可折叠命令行 / Docker 部署参考 */}
                  <div className="rounded-xl border border-slate-800/80 bg-surface">
                    <button
                      type="button"
                      onClick={() => setShowCmdRef((v) => !v)}
                      className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-slate-400 hover:text-slate-100"
                    >
                      <span>命令行 / Docker 部署参考</span>
                      {showCmdRef ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>
                    {showCmdRef && (
                      <div className="space-y-3 border-t border-slate-800/70 p-4">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[11px] text-slate-400">
                            <span>包管理器命令</span>
                            <button
                              type="button"
                              onClick={async () => {
                                await navigator.clipboard?.writeText(
                                  drawerItem.installCommandPreview,
                                );
                                onNotify("已复制安装命令");
                              }}
                              className="inline-flex items-center gap-1 hover:text-slate-100"
                            >
                              <ClipboardCopy className="h-3 w-3" />
                              复制
                            </button>
                          </div>
                          <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-code p-2.5 font-mono text-[11px] text-slate-200">
                            {drawerItem.installCommandPreview}
                          </pre>
                        </div>
                        {drawerItem.dockerCommand && (
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] text-slate-400">
                              <span>Docker 快捷部署</span>
                              <button
                                type="button"
                                onClick={async () => {
                                  await navigator.clipboard?.writeText(
                                    drawerItem.dockerCommand || "",
                                  );
                                  onNotify("已复制 Docker 命令");
                                }}
                                className="inline-flex items-center gap-1 hover:text-slate-100"
                              >
                                <ClipboardCopy className="h-3 w-3" />
                                复制
                              </button>
                            </div>
                            <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-code p-2.5 font-mono text-[11px] text-slate-300">
                              {drawerItem.dockerCommand}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {drawerTab === "config" && (
                !drawerItem.hasConfig ? (
                  <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 text-center text-slate-500">
                    <Settings className="h-7 w-7 text-slate-400" />
                    <span>{drawerItem.name} 暂无内置配置文件模板</span>
                  </div>
                ) : loadingConfig ? (
                  <div className="flex items-center gap-2 py-8 text-slate-500">
                    <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                    <span>读取配置文件中...</span>
                  </div>
                ) : (
                  <div className="flex h-full flex-col gap-3">
                    {/* RustFS / MinIO 登录账号与密码快捷配置卡 */}
                    {(drawerItem.id === "rustfs" || drawerItem.id === "minio") && (
                      <div className="space-y-3 rounded-xl border border-slate-800 bg-surface p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-bold text-slate-100">登录账号与密码</span>
                          <span className="font-mono text-[11px] text-slate-500">
                            控制台：http://127.0.0.1:{drawerItem.defaultPort || 9000}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label className="mb-1 block text-[11px] text-slate-400">账号</label>
                            <input
                              type="text"
                              value={credUser}
                              onChange={(e) => setCredUser(e.target.value)}
                              className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[11px] text-slate-400">密码</label>
                            <div className="relative">
                              <input
                                type={showCredPass ? "text" : "password"}
                                value={credPass}
                                onChange={(e) => setCredPass(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pl-3 pr-8 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                              />
                              <button
                                type="button"
                                aria-label={showCredPass ? "隐藏密码" : "显示密码"}
                                onClick={() => setShowCredPass((v) => !v)}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-100"
                              >
                                {showCredPass ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={savingConfig}
                            onClick={() => void handleSaveCreds()}
                            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                          >
                            保存账号密码
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard?.writeText(credUser);
                              onNotify("已复制账号");
                            }}
                            className="rounded-lg px-2.5 py-1.5 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                          >
                            复制账号
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard?.writeText(credPass);
                              onNotify("已复制密码");
                            }}
                            className="rounded-lg px-2.5 py-1.5 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                          >
                            复制密码
                          </button>
                        </div>
                      </div>
                    )}

                    {/* 配置文件路径工具栏 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        title={configFile?.filePath || drawerItem.configPathHint || ""}
                        className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-500"
                      >
                        {configFile?.filePath || drawerItem.configPathHint}
                        {configFile && !configFile.exists && (
                          <span className="ml-2 text-amber-500">（保存后自动写入）</span>
                        )}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void oxiBridge
                              .runtimeOpenSoftwareDir(drawerItem.id, "config")
                              .catch((e) => onNotify(String(e)))
                          }
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          <span>目录</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (configFile?.defaultContent) {
                              setConfigContent(configFile.defaultContent);
                              syncCredFromEnv(drawerItem.id, configFile.defaultContent);
                              onNotify("已恢复默认模板（点击保存后生效）");
                            }
                          }}
                          className="rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                        >
                          恢复默认
                        </button>
                        <button
                          type="button"
                          disabled={savingConfig}
                          onClick={() => void handleSaveConfig()}
                          className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                        >
                          <Save className="h-3.5 w-3.5" />
                          <span>{savingConfig ? "保存中..." : "保存配置"}</span>
                        </button>
                      </div>
                    </div>

                    <textarea
                      value={configContent}
                      onChange={(e) => {
                        setConfigContent(e.target.value);
                        syncCredFromEnv(drawerItem.id, e.target.value);
                      }}
                      rows={12}
                      className="min-h-[220px] flex-1 rounded-xl border border-slate-700 bg-code p-3.5 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                )
              )}

              {drawerTab === "logs" && (
                <div className="flex h-full flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-elevated/55 p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => setSwLogTab("stdout")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                          swLogTab === "stdout"
                            ? "bg-panel text-slate-100 shadow-2xs"
                            : "text-slate-500 hover:text-slate-200"
                        }`}
                      >
                        <FileText className="h-3.5 w-3.5" />
                        <span>运行日志</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSwLogTab("stderr")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                          swLogTab === "stderr"
                            ? "bg-panel text-slate-100 shadow-2xs"
                            : "text-slate-500 hover:text-slate-200"
                        }`}
                      >
                        <FileText className="h-3.5 w-3.5" />
                        <span>错误日志</span>
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={loadingSwLogs}
                        onClick={() => void loadSoftwareLogs(drawerItem.id)}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${loadingSwLogs ? "animate-spin" : ""}`}
                        />
                        <span>刷新</span>
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await oxiBridge.runtimeClearSoftwareLogs(drawerItem.id);
                          setSwLogs((prev) =>
                            prev ? { ...prev, stdoutLines: [], stderrLines: [] } : null,
                          );
                          onNotify("已清空日志");
                        }}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>清空</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void oxiBridge
                            .runtimeOpenSoftwareDir(drawerItem.id, "logs")
                            .catch((e) => onNotify(String(e)))
                        }
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>目录</span>
                      </button>
                    </div>
                  </div>

                  <div className="min-h-[260px] flex-1 overflow-auto rounded-xl border border-slate-800 bg-code p-4 font-mono text-xs leading-relaxed text-slate-200">
                    {(() => {
                      const lines =
                        swLogTab === "stdout"
                          ? swLogs?.stdoutLines ?? []
                          : swLogs?.stderrLines ?? [];
                      if (lines.length === 0) {
                        return <span className="text-slate-500">暂无日志输出</span>;
                      }
                      return <pre className="whitespace-pre-wrap">{lines.join("\n")}</pre>;
                    })()}
                  </div>
                </div>
              )}
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* 一键安装路径确认弹窗（提交后立即关闭，后台非阻塞流式下载与安装） */}
      {installModal && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClose={() => {
            if (!startingInstall) setInstallModal(null);
          }}
        >
          <div
            role="dialog"
            aria-label={`安装 ${installModal.item.name} ${cleanVersionLabel(installModal.version)}`}
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-slate-100">
                安装 {installModal.item.name} {cleanVersionLabel(installModal.version)}
              </h3>
              <button
                type="button"
                aria-label="关闭安装弹窗"
                disabled={startingInstall}
                onClick={() => setInstallModal(null)}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {getInstallMode(installModal.item) === "package_manager" ? (
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-200">将执行的全局安装命令</label>
                <div className="rounded-xl border border-slate-700 bg-code px-3 py-2.5 font-mono text-xs text-slate-100">
                  {installModal.item.installCommandPreview}
                </div>
                <p className="text-[11px] leading-relaxed text-slate-500">
                  该工具将由本机包管理器（npm / uv）全局安装，无需指定解压目录；安装完成后会自动识别并刷新状态。
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-200">安装路径</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={installModal.path}
                    onChange={(e) =>
                      setInstallModal({ ...installModal, path: e.target.value })
                    }
                    className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={startingInstall}
                    onClick={async () => {
                      try {
                        const picked = await oxiBridge.runtimePickDirectory(installModal.path);
                        if (picked) {
                          setInstallModal((prev) => (prev ? { ...prev, path: picked } : null));
                        }
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : String(err));
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-700 bg-panel px-3 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated disabled:opacity-50"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                    <span>选择目录</span>
                  </button>
                </div>
                <p className="text-[11px] leading-relaxed text-slate-500">
                  点击开始后将在后台流式下载并解压至此目录，可在卡片上实时查看速度与随时取消。
                </p>
                <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={installModal.setParentAsDefault}
                    onChange={(e) =>
                      setInstallModal({
                        ...installModal,
                        setParentAsDefault: e.target.checked,
                      })
                    }
                    className="h-4 w-4 rounded border-slate-600 accent-accent"
                  />
                  <span>同时将该目录的上级目录设为所有软件的默认安装根目录</span>
                </label>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={startingInstall}
                onClick={() => setInstallModal(null)}
                className="rounded-xl border border-slate-700 bg-panel px-4 py-1.5 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={
                  startingInstall ||
                  (getInstallMode(installModal.item) === "portable" && !installModal.path.trim())
                }
                onClick={() => void handleConfirmInstall()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
              >
                <CloudDownload className="h-3.5 w-3.5" />
                <span>{startingInstall ? "启动中..." : "开始安装"}</span>
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* 自定义托管进程管理抽屉（完整保留原有启停/日志/L2 删除能力） */}
      {managedDrawerOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-[1px]"
          onClose={() => setManagedDrawerOpen(false)}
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
        </ModalBackdrop>
      )}

      {/* 新增托管服务弹窗 */}
      {formOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClose={() => setFormOpen(false)}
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
        </ModalBackdrop>
      )}

      {/* 一键注册到开发工作台弹窗 */}
      {regItem && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClose={() => setRegItem(null)}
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
        </ModalBackdrop>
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
