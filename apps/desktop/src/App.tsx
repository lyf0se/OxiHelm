import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Boxes,
  CheckCircle2,
  Database,
  FlaskConical,
  Home,
  Lock,
  Maximize2,
  Minimize2,
  Search,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  Unlock,
  Wrench,
} from "lucide-react";
import { AiCopilotDrawer } from "./components/AiCopilotDrawer";
import { ConnectionModal } from "./components/ConnectionModal";
import { OnboardingTour, TOUR_STORAGE_KEY } from "./components/OnboardingTour";
import { VaultGate } from "./components/VaultGate";
import { isTauriRuntime, oxiBridge } from "./lib/bridge";
import {
  APPEARANCE_STORAGE_KEY,
  LAYOUT_STORAGE_KEY,
  applyThemeToDocument,
  getThemeDefinition,
  loadSavedAccent,
  loadSavedAppearanceMode,
  loadSavedNavLayout,
  loadSavedTheme,
  resolveEffectiveTheme,
  type AccentSpec,
  type NavLayout,
  type ThemeAppearanceMode,
  type ThemeId,
} from "./lib/theme";
import { DevWorkbench } from "./modules/DevWorkbench";
import { HomeWorkbench } from "./modules/HomeWorkbench";
import { OpsWorkbench } from "./modules/OpsWorkbench";
import { ServicesWorkbench } from "./modules/ServicesWorkbench";
import { SettingsWorkbench, type SettingsSection } from "./modules/SettingsWorkbench";
import { TestWorkbench } from "./modules/TestWorkbench";
import { ToolboxWorkbench } from "./modules/ToolboxWorkbench";
import type {
  AppOverview,
  ConnectionKind,
  ConnectionSummary,
  NavModuleId,
  SaveConnectionInput,
} from "./types/oxihelm";

const NAV_ITEMS: { id: NavModuleId; label: string; icon: typeof Home }[] = [
  { id: "home", label: "首页", icon: Home },
  { id: "dev", label: "开发", icon: Database },
  { id: "ops", label: "运维", icon: Terminal },
  { id: "test", label: "测试", icon: FlaskConical },
  { id: "services", label: "软件服务", icon: Boxes },
  { id: "toolbox", label: "工具箱", icon: Wrench },
  { id: "settings", label: "设置", icon: Settings },
];

const KIND_BADGE: Record<ConnectionKind, string> = {
  mysql: "MySQL",
  sqlite: "SQLite",
  redis: "Redis",
  postgres: "PG",
  ssh: "SSH",
  http_env: "HTTP",
};

const MODULE_TIPS: Record<NavModuleId, string[]> = {
  home: [
    "双击左侧任意连接可直接进入对应开发或运维工作台",
    "选中连接后再向右侧助手提问，回答将自动贴合当前环境",
    "按 Ctrl+K 快速跳转至任意模块或加密连接",
  ],
  dev: [
    "Ctrl+Enter 执行 SQL，选中片段时仅执行选中内容",
    "输入中文需求后点击「AI 生成 SQL」即可转为标准查询",
    "所有写操作与生产变更均会弹出二次确认保护框",
    "查询结果支持一键导出 CSV 与 JSON 格式",
  ],
  ops: [
    "支持多标签远程终端、SFTP 文件浏览与并排分屏协同操作",
    "切换至「Docker 本地引擎」可零配置管理容器、镜像与日志",
    "SFTP 文件保存与删除均经过本地安全确认",
  ],
  test: [
    "抓包代理仅监听 127.0.0.1，不会自动改动系统全局代理",
    "抓包详情可一键「回放到 API」或「加入压测」",
    "在 URL 输入框直接粘贴 cURL 命令可自动解析填充",
  ],
  services: [
    "点击「安装目录」查看或修改本地软件默认安装目录",
    "已安装的 Git 与 AI 编码工具支持在线编辑真实配置文件",
    "点击「托管进程」可管理自定义守护服务并查看实时日志",
  ],
  toolbox: [
    "全部运算在本机离线完成，2FA 密钥经 AES-256-GCM 加密",
    "左侧工具目录可随时折叠，释放更大操作画布",
    "强杀端口进程 (-9) 须手动输入 PID 口令解锁",
  ],
  settings: [
    "可切换亮色 / 暗色 / 跟随系统，并独立定制 11 种强调色",
    "支持顶部导航与侧边导航双布局自由切换",
    "导出 .oxhvault 备份使用独立口令端到端加密",
  ],
};

/**
 * OxiHelm 主工作台入口。
 * 支持顶部导航与侧边导航双布局，外灰内白圆角卡片框体，集成克制顶栏与分步新手引导。
 */
export function App() {
  const [activeNav, setActiveNav] = useState<NavModuleId>("home");
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<{
    section: SettingsSection;
    tick: number;
  } | null>(null);
  const [devOpenRequest, setDevOpenRequest] = useState<{
    connId: string;
    tick: number;
  } | null>(null);
  const [overview, setOverview] = useState<AppOverview | null>(null);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDefaultKind, setModalDefaultKind] = useState<ConnectionKind>("mysql");
  const [editingConn, setEditingConn] = useState<ConnectionSummary | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [aiConfigTick, setAiConfigTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [tipIndex, setTipIndex] = useState(0);
  const [themeId, setThemeId] = useState<ThemeId>(() => loadSavedTheme());
  const [appearanceMode, setAppearanceMode] = useState<ThemeAppearanceMode>(() =>
    loadSavedAppearanceMode(),
  );
  const [accentSpec, setAccentSpec] = useState<AccentSpec>(() => loadSavedAccent());
  const [navLayout, setNavLayout] = useState<NavLayout>(() => loadSavedNavLayout());
  const [tourOpen, setTourOpen] = useState<boolean>(() => {
    const mode = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE;
    if (mode === "test") return false;
    try {
      return window.localStorage.getItem(TOUR_STORAGE_KEY) !== "1";
    } catch {
      return false;
    }
  });
  const [autoLockMinutes, setAutoLockMinutes] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("oxihelm.autoLockMinutes");
      const n = raw === null ? 15 : Number(raw);
      return [0, 5, 15, 30].includes(n) ? n : 15;
    } catch {
      return 15;
    }
  });

  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2800);
  }, []);

  const refreshState = useCallback(async () => {
    const ov = await oxiBridge.getOverview();
    setOverview(ov);
    if (ov.vault.unlocked) {
      const list = await oxiBridge.listConnections();
      setConnections(list);
    } else {
      setConnections([]);
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // 同步文档 CSS 主题变量、独立强调色与原生 Windows 标题栏深浅色
  useEffect(() => {
    const def = applyThemeToDocument(themeId, accentSpec);
    void oxiBridge.setWindowTheme(def.mode);
  }, [themeId, accentSpec]);

  // 跟随系统明暗变化
  useEffect(() => {
    if (appearanceMode !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      setThemeId(resolveEffectiveTheme("system", themeId));
    };
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, [appearanceMode, themeId]);

  const handleChangeAppearanceMode = useCallback(
    (mode: ThemeAppearanceMode) => {
      setAppearanceMode(mode);
      try {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, mode);
      } catch {
        // 忽略受限存储环境
      }
      const nextTheme = resolveEffectiveTheme(mode, themeId);
      setThemeId(nextTheme);
      showToast(
        mode === "system"
          ? "已切换为跟随系统外观"
          : `已切换为${mode === "dark" ? "暗色" : "亮色"}模式`,
      );
    },
    [themeId, showToast],
  );

  const handleChangeTheme = useCallback(
    (id: ThemeId) => {
      setThemeId(id);
      const nextMode = getThemeDefinition(id).mode;
      setAppearanceMode(nextMode);
      try {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, nextMode);
      } catch {
        // 忽略受限存储环境
      }
      showToast(`已切换主题：${getThemeDefinition(id).name}`);
    },
    [showToast],
  );

  const handleChangeAccent = useCallback(
    (spec: AccentSpec) => {
      setAccentSpec(spec);
      showToast("已更新强调色");
    },
    [showToast],
  );

  const handleChangeNavLayout = useCallback(
    (layout: NavLayout) => {
      setNavLayout(layout);
      try {
        window.localStorage.setItem(LAYOUT_STORAGE_KEY, layout);
      } catch {
        // 忽略受限存储环境
      }
      showToast(layout === "sidebar" ? "已切换为侧边导航布局" : "已切换为顶部导航布局");
    },
    [showToast],
  );

  const handleCloseTour = useCallback(() => {
    setTourOpen(false);
    try {
      window.localStorage.setItem(TOUR_STORAGE_KEY, "1");
    } catch {
      // 忽略受限存储环境
    }
    showToast("已关闭新手引导，后续可随时在「设置 → 常规与托盘 → 新手引导」中重新打开");
  }, [showToast]);

  const handleOpenSettingsSection = useCallback((section: SettingsSection) => {
    setActiveNav("settings");
    setSettingsSectionRequest((prev) => ({ section, tick: (prev?.tick ?? 0) + 1 }));
  }, []);

  // 底部情境提示每 6 秒轮播
  useEffect(() => {
    setTipIndex(0);
    const tips = MODULE_TIPS[activeNav];
    if (tips.length <= 1) return;
    const timer = window.setInterval(() => {
      setTipIndex((i) => (i + 1) % tips.length);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [activeNav]);

  // 键盘优先：全局 Ctrl+K / Cmd+K 唤起统一命令面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        setPaletteQuery("");
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const selectedConn = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? null,
    [connections, selectedConnId],
  );

  const activeModuleLabel =
    NAV_ITEMS.find((item) => item.id === activeNav)?.label ?? "首页";

  const handleInitVault = async (password: string) => {
    await oxiBridge.vaultInitialize(password);
    await refreshState();
    showToast("零知识加密保险库已创建并解锁");
  };

  const handleUnlockVault = async (password: string) => {
    await oxiBridge.vaultUnlock(password);
    await refreshState();
    showToast("安全保险库已解锁");
  };

  const handleLockVault = async () => {
    await oxiBridge.vaultLock();
    setSelectedConnId(null);
    await refreshState();
    showToast("保险库已锁定，内存主密钥已自动擦除");
  };

  const handleChangeAutoLockMinutes = useCallback(
    (mins: number) => {
      setAutoLockMinutes(mins);
      try {
        window.localStorage.setItem("oxihelm.autoLockMinutes", String(mins));
      } catch {
        // 忽略受限存储环境
      }
      showToast(mins === 0 ? "已关闭闲置自动锁定" : `已设置为闲置 ${mins} 分钟自动锁定`);
    },
    [showToast],
  );

  // 闲置自动锁定：解锁状态下监听键鼠活动并节流重置倒计时
  const isVaultUnlocked = Boolean(overview?.vault.unlocked);
  useEffect(() => {
    if (!isVaultUnlocked || autoLockMinutes <= 0) return;
    let timerId: number | undefined;
    let lastReset = Date.now();
    const timeoutMs = autoLockMinutes * 60 * 1000;

    const triggerLock = () => {
      void (async () => {
        await oxiBridge.vaultLock();
        setSelectedConnId(null);
        await refreshState();
        showToast("长时间无操作，已自动锁定保险库并擦除内存密钥");
      })();
    };

    const schedule = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReset < 1000) return;
      lastReset = now;
      if (timerId !== undefined) window.clearTimeout(timerId);
      timerId = window.setTimeout(triggerLock, timeoutMs);
    };

    const onActivity = () => schedule(false);
    schedule(true);
    window.addEventListener("mousemove", onActivity);
    window.addEventListener("keydown", onActivity);
    window.addEventListener("mousedown", onActivity);
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      window.removeEventListener("mousemove", onActivity);
      window.removeEventListener("keydown", onActivity);
      window.removeEventListener("mousedown", onActivity);
    };
  }, [isVaultUnlocked, autoLockMinutes, refreshState, showToast]);

  const handleOpenNewConnection = useCallback((defaultKind: ConnectionKind = "mysql") => {
    setEditingConn(null);
    setModalDefaultKind(defaultKind);
    setModalOpen(true);
  }, []);

  const handleEditConnection = useCallback((conn: ConnectionSummary) => {
    setEditingConn(conn);
    setModalDefaultKind(conn.kind);
    setModalOpen(true);
  }, []);

  const handleSaveConnection = async (input: SaveConnectionInput) => {
    const saved = await oxiBridge.saveConnection(input);
    await refreshState();
    setSelectedConnId(saved.id);
    showToast(`已加密保存连接「${saved.name}」`);
  };

  const handleDeleteConnection = useCallback(
    async (conn: ConnectionSummary) => {
      await oxiBridge.deleteConnection(conn.id);
      if (selectedConnId === conn.id) setSelectedConnId(null);
      await refreshState();
      showToast(`已删除连接「${conn.name}」`);
    },
    [selectedConnId, refreshState, showToast],
  );

  const handleOpenConnection = useCallback((conn: ConnectionSummary) => {
    setSelectedConnId(conn.id);
    if (conn.kind === "ssh") {
      setActiveNav("ops");
    } else if (conn.kind === "http_env") {
      setActiveNav("test");
    } else {
      setDevOpenRequest({ connId: conn.id, tick: Date.now() });
      setActiveNav("dev");
    }
  }, []);

  const unlocked = Boolean(overview?.vault.unlocked);
  const currentTip = MODULE_TIPS[activeNav][tipIndex % MODULE_TIPS[activeNav].length];
  const showProdBanner =
    unlocked &&
    selectedConn?.env === "prod" &&
    (activeNav === "home" || activeNav === "dev" || activeNav === "ops");

  const brandLogo = (
    <button
      type="button"
      onClick={() => setActiveNav("home")}
      className="flex items-center gap-2.5 text-left"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-fg shadow-xs">
        <svg viewBox="0 0 128 128" aria-hidden="true" className="h-5 w-5">
          <g stroke="currentColor" strokeWidth="10" strokeLinecap="round">
            <line x1="64" y1="18" x2="64" y2="110" />
            <line x1="24" y1="41" x2="104" y2="87" />
            <line x1="104" y1="41" x2="24" y2="87" />
          </g>
          <circle cx="64" cy="64" r="31" fill="none" stroke="currentColor" strokeWidth="10" />
          <circle cx="64" cy="64" r="11" className="fill-accent stroke-current" strokeWidth="7" />
        </svg>
      </span>
      <span className="text-[15px] font-bold tracking-tight text-slate-100">OxiHelm</span>
    </button>
  );

  const renderUtilityButtons = (vertical = false) => (
    <div className={vertical ? "flex flex-col gap-1.5" : "flex items-center gap-2"}>
      <button
        type="button"
        aria-label="快速跳转 Ctrl+K"
        title="快速跳转 (Ctrl+K)"
        onClick={() => {
          setPaletteOpen(true);
          setPaletteQuery("");
        }}
        className={`flex items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-[13px] text-slate-400 transition hover:border-slate-700 hover:text-slate-100 ${
          vertical ? "w-full justify-between" : ""
        }`}
      >
        <Search className="h-3.5 w-3.5 shrink-0" />
        <kbd className="font-mono text-[11px] text-slate-500">Ctrl+K</kbd>
      </button>

      {unlocked ? (
        <button
          type="button"
          onClick={handleLockVault}
          aria-label="已解锁 · 锁定"
          title="点击立即锁定保险库并擦除内存密钥"
          className={`flex items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-[13px] font-medium text-slate-400 transition hover:border-amber-500/40 hover:text-amber-400 ${
            vertical ? "w-full" : ""
          }`}
        >
          <Unlock className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{vertical ? "锁定保险库" : "已解锁 · 锁定"}</span>
        </button>
      ) : (
        <span
          className={`flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[13px] font-medium text-amber-400 ${
            vertical ? "w-full" : ""
          }`}
        >
          <Lock className="h-3.5 w-3.5 shrink-0" />
          <span>已锁定</span>
        </span>
      )}

      <button
        type="button"
        title="AI 助手（根据当前页面自动切换上下文）"
        onClick={() => {
          if (activeNav === "home") {
            showToast("首页右侧已展开智能助手主画布");
            return;
          }
          setAiDrawerOpen((v) => !v);
        }}
        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[13px] font-medium transition ${
          vertical ? "w-full" : ""
        } ${
          activeNav !== "home" && aiDrawerOpen
            ? "border-accent-border bg-accent-soft text-accent"
            : "border-slate-800 bg-panel text-slate-200 hover:border-slate-700 hover:bg-elevated/60"
        }`}
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0" />
        <span>AI 助手</span>
      </button>
    </div>
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-canvas text-slate-100">
      {/* 顶部一级主导航栏（顶部布局模式下展示，克制留白） */}
      {!focusMode && navLayout === "top" && (
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-800 bg-panel px-5">
          <div className="flex items-center gap-8">
            {brandLogo}

            <nav className="flex items-center gap-6">
              {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
                const active = activeNav === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveNav(id)}
                    className={`flex items-center gap-1.5 text-sm transition ${
                      active
                        ? "font-semibold text-accent"
                        : "font-medium text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    <Icon className="h-4 w-4" strokeWidth={active ? 2 : 1.75} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          {renderUtilityButtons(false)}
        </header>
      )}

      {/* 浏览器纯预览模式提示条 */}
      {!isTauriRuntime() && (
        <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1 text-center text-[11px] text-amber-400">
          当前处于纯浏览器预览模式（内存模拟）；运行{" "}
          <code className="font-mono">pnpm tauri:dev</code> 可启用完整本地加密保险库。
        </div>
      )}

      {/* 生产环境全局红线保护条 */}
      {showProdBanner && selectedConn && (
        <div className="flex shrink-0 items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
          <div className="flex items-center gap-2 font-medium">
            <Shield className="h-3.5 w-3.5 shrink-0" />
            <span>
              生产环境红线保护已激活：当前选中「{selectedConn.name}」，所有写操作将强制升级为
              L2 高危二次口令确认。
            </span>
          </div>
          <span className="shrink-0 font-mono text-[11px] font-bold">PROD GUARD ON</span>
        </div>
      )}

      {/* 主体区域（支持顶部导航 / 侧边导航双模式） */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!focusMode && navLayout === "sidebar" && (
          <header
            aria-label="侧边主导航"
            className="flex w-47 shrink-0 flex-col justify-between border-r border-slate-800 bg-panel p-3"
          >
            <div className="space-y-5">
              <div className="px-1.5 pt-1">{brandLogo}</div>
              <nav className="space-y-1">
                {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
                  const active = activeNav === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setActiveNav(id)}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm transition ${
                        active
                          ? "bg-accent-soft font-semibold text-accent"
                          : "font-medium text-slate-400 hover:bg-elevated hover:text-slate-100"
                      }`}
                    >
                      <Icon className="h-4 w-4 shrink-0" strokeWidth={active ? 2 : 1.75} />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </nav>
            </div>
            <div className="border-t border-slate-800 pt-3">{renderUtilityButtons(true)}</div>
          </header>
        )}

        {/* 主工作区 */}
        {!overview ? (
          <div className="flex flex-1 items-center justify-center bg-canvas text-sm text-slate-400">
            正在加载 OxiHelm...
          </div>
        ) : !unlocked ? (
          <VaultGate
            vault={overview.vault}
            onInitialize={handleInitVault}
            onUnlock={handleUnlockVault}
          />
        ) : (
          <div className="flex min-h-0 flex-1 gap-3 overflow-hidden bg-canvas p-3">
            <main className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-panel">
              {activeNav === "home" && (
                <HomeWorkbench
                  connections={connections}
                  selectedConnId={selectedConnId}
                  aiConfigTick={aiConfigTick}
                  onSelectConnection={setSelectedConnId}
                  onOpenConnection={handleOpenConnection}
                  onOpenNewConnection={handleOpenNewConnection}
                  onEditConnection={handleEditConnection}
                  onDeleteConnection={(conn) => void handleDeleteConnection(conn)}
                  onOpenAiSettings={() => handleOpenSettingsSection("ai")}
                  onNotify={showToast}
                />
              )}

              {activeNav === "dev" && (
                <DevWorkbench
                  connections={connections}
                  selectedConnId={selectedConnId}
                  openRequest={devOpenRequest}
                  onSelectConnection={setSelectedConnId}
                  onOpenNewConnection={handleOpenNewConnection}
                  onEditConnection={handleEditConnection}
                  onDeleteConnection={(conn) => void handleDeleteConnection(conn)}
                  onNotify={showToast}
                />
              )}

              {activeNav === "ops" && (
                <OpsWorkbench
                  connections={connections}
                  selectedConnId={selectedConnId}
                  onSelectConnection={setSelectedConnId}
                  onOpenNewConnection={handleOpenNewConnection}
                  onEditConnection={handleEditConnection}
                  onDeleteConnection={(conn) => void handleDeleteConnection(conn)}
                  onNotify={showToast}
                />
              )}

              {activeNav === "test" && <TestWorkbench onNotify={showToast} />}

              {activeNav === "services" && (
                <ServicesWorkbench
                  onNotify={showToast}
                  onConnectionRegistered={(conn) => {
                    void refreshState();
                    setSelectedConnId(conn.id);
                    setActiveNav("dev");
                  }}
                />
              )}

              {activeNav === "toolbox" && <ToolboxWorkbench onNotify={showToast} />}

              {activeNav === "settings" && (
                <SettingsWorkbench
                  vault={overview.vault}
                  appVersion={overview.version}
                  onNotify={showToast}
                  onAiConfigUpdated={() => setAiConfigTick((n) => n + 1)}
                  onVaultRestored={() => void refreshState()}
                  autoLockMinutes={autoLockMinutes}
                  onChangeAutoLockMinutes={handleChangeAutoLockMinutes}
                  themeId={themeId}
                  onChangeTheme={handleChangeTheme}
                  appearanceMode={appearanceMode}
                  onChangeAppearanceMode={handleChangeAppearanceMode}
                  accentSpec={accentSpec}
                  onChangeAccent={handleChangeAccent}
                  navLayout={navLayout}
                  onChangeNavLayout={handleChangeNavLayout}
                  onRestartTour={() => setTourOpen(true)}
                  sectionRequest={settingsSectionRequest}
                />
              )}
            </main>

            {activeNav !== "home" && aiDrawerOpen && (
              <AiCopilotDrawer
                variant="drawer"
                connections={connections}
                activeConnection={selectedConn}
                aiConfigTick={aiConfigTick}
                activeModuleLabel={activeModuleLabel}
                onOpenSettings={() => handleOpenSettingsSection("ai")}
                onNotify={showToast}
                onClose={() => setAiDrawerOpen(false)}
              />
            )}
          </div>
        )}
      </div>

      {/* 底部极简情境状态栏 */}
      <footer className="flex h-6.5 shrink-0 items-center justify-between border-t border-slate-800/70 bg-canvas px-3 text-[11px] text-slate-500">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            title={focusMode ? "退出专注模式" : "切换专注模式"}
            onClick={() => setFocusMode((v) => !v)}
            className="rounded p-0.5 text-slate-500 hover:bg-elevated hover:text-slate-200"
          >
            {focusMode ? (
              <Minimize2 className="h-3 w-3" />
            ) : (
              <Maximize2 className="h-3 w-3" />
            )}
          </button>
          <span>本地加密 · {overview?.vault.connectionCount ?? 0}</span>
        </div>
        <div className="truncate pl-4 text-right text-slate-500">{currentTip}</div>
      </footer>

      {/* 新手引导非阻塞悬浮卡片 */}
      {unlocked && <OnboardingTour open={tourOpen} onClose={handleCloseTour} />}

      {/* 新建/编辑连接两步向导弹窗 */}
      {modalOpen && (
        <ConnectionModal
          initial={editingConn}
          defaultKind={modalDefaultKind}
          onClose={() => setModalOpen(false)}
          onSave={handleSaveConnection}
        />
      )}

      {/* 全局 Ctrl+K 命令面板 */}
      {paletteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-24 backdrop-blur-[2px]"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
              <Search className="h-4 w-4 text-slate-400" />
              <input
                type="text"
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="输入模块名或连接名快速跳转..."
                className="flex-1 bg-transparent text-sm text-slate-100 outline-none"
                autoFocus
              />
            </div>
            <div className="max-h-72 overflow-y-auto p-2">
              {NAV_ITEMS.filter((item) =>
                item.label.includes(paletteQuery.trim()),
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setActiveNav(id);
                    setPaletteOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-slate-200 hover:bg-elevated"
                >
                  <Icon className="h-4 w-4 text-accent" />
                  <span>切换到「{label}」模块</span>
                </button>
              ))}
              {unlocked &&
                connections
                  .filter((c) =>
                    c.name.toLowerCase().includes(paletteQuery.trim().toLowerCase()),
                  )
                  .map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        handleOpenConnection(c);
                        setPaletteOpen(false);
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <span>打开连接：{c.name}</span>
                      <span className="font-mono text-[10px] text-slate-400">
                        {KIND_BADGE[c.kind]} · {c.host}
                      </span>
                    </button>
                  ))}
            </div>
          </div>
        </div>
      )}

      {/* 全局顶部居中悬浮 Toast */}
      {toast && (
        <div className="fixed left-1/2 top-3 z-50 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-slate-800 bg-surface px-4 py-2 text-xs font-medium text-slate-100 shadow-lg">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-accent" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

export default App;
