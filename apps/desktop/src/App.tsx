import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Boxes,
  CheckCircle2,
  Database,
  FlaskConical,
  Home,
  Lock,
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
import { ModalBackdrop } from "./components/ModalBackdrop";
import { OnboardingTour, TOUR_STORAGE_KEY } from "./components/OnboardingTour";
import { OxiHelmLogo } from "./components/OxiHelmLogo";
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
  mariadb: "MariaDB",
  sqlite: "SQLite",
  redis: "Redis",
  postgres: "PG",
  mongodb: "MongoDB",
  sqlserver: "SQL Server",
  oracle: "Oracle",
  ssh: "SSH",
  ssh_tunnel: "SSH 隧道",
  rdp: "RDP",
  telnet: "Telnet",
  serial: "串口",
  http_env: "HTTP",
};

/**
 * OxiHelm 主工作台入口。
 * 默认采用柔和精工左侧导航坞 + 极简画布布局（无冗余顶栏/底栏状态条），可选居中悬浮药丸顶栏布局。
 */
export function App() {
  const [activeNav, setActiveNav] = useState<NavModuleId>("home");
  const [mountedNavs, setMountedNavs] = useState<Record<NavModuleId, boolean>>({
    home: true,
    dev: false,
    ops: false,
    test: false,
    services: false,
    toolbox: false,
    settings: false,
  });
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<{
    section: SettingsSection;
    tick: number;
  } | null>(null);
  const [devOpenRequest, setDevOpenRequest] = useState<{
    connId: string;
    tick: number;
  } | null>(null);
  const [opsOpenRequest, setOpsOpenRequest] = useState<{
    connId: string;
    tick: number;
  } | null>(null);
  const [overview, setOverview] = useState<AppOverview | null>(null);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDefaultKind, setModalDefaultKind] = useState<ConnectionKind>("mysql");
  const [editingConn, setEditingConn] = useState<ConnectionSummary | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [aiConfigTick, setAiConfigTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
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
  const windowShownRef = useRef(false);
  const themeSyncPromiseRef = useRef<Promise<void>>(Promise.resolve());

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
    const list = ov.vault.unlocked ? await oxiBridge.listConnections() : [];
    // 一次性原子提交概览与连接列表，避免启动或解锁瞬间出现两段式布局跳变
    setOverview(ov);
    setConnections(list);
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // 同步文档 CSS 主题变量、独立强调色与原生 Windows 标题栏深浅色
  useEffect(() => {
    const def = applyThemeToDocument(themeId, accentSpec);
    themeSyncPromiseRef.current = oxiBridge.setWindowTheme(def.mode).catch(() => {});
  }, [themeId, accentSpec]);

  // 等待原生窗口主题与字体就绪并完成双帧渲染后再显示主窗口，消除启动闪白与字体跳动
  useEffect(() => {
    if (!overview || windowShownRef.current) return;
    windowShownRef.current = true;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;

    const reveal = async () => {
      await themeSyncPromiseRef.current;
      if (document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise<void>((resolve) => window.setTimeout(resolve, 250)),
        ]);
      }
      if (cancelled) return;
      raf1 = window.requestAnimationFrame(() => {
        if (cancelled) return;
        raf2 = window.requestAnimationFrame(() => {
          if (cancelled) return;
          void oxiBridge.showAppWindow();
        });
      });
    };
    void reveal();

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [overview]);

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
    if (["ssh", "ssh_tunnel", "rdp", "telnet", "serial"].includes(conn.kind)) {
      setOpsOpenRequest({ connId: conn.id, tick: Date.now() });
      setActiveNav("ops");
    } else if (conn.kind === "http_env") {
      setActiveNav("test");
    } else {
      setDevOpenRequest({ connId: conn.id, tick: Date.now() });
      setActiveNav("dev");
    }
  }, []);

  const unlocked = Boolean(overview?.vault.unlocked);

  // 解锁状态下记录已访问模块以保持页面状态；锁定后立即重置并卸载所有敏感工作台
  useEffect(() => {
    if (!unlocked) {
      setMountedNavs({
        home: true,
        dev: false,
        ops: false,
        test: false,
        services: false,
        toolbox: false,
        settings: false,
      });
      return;
    }
    setMountedNavs((prev) => (prev[activeNav] ? prev : { ...prev, [activeNav]: true }));
  }, [activeNav, unlocked]);

  const isNavMounted = (id: NavModuleId) => activeNav === id || mountedNavs[id];
  const navPanelClass = (id: NavModuleId) =>
    activeNav === id ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden";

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
      <OxiHelmLogo className="h-8 w-8 shrink-0" />
      <span className="text-[15px] font-bold tracking-tight text-slate-100">OxiHelm</span>
    </button>
  );

  const renderTopUtilityButtons = () => (
    <div className="flex items-center gap-2">
      <button
        type="button"
        aria-label="快速跳转 Ctrl+K"
        title="快速跳转 (Ctrl+K)"
        onClick={() => {
          setPaletteOpen(true);
          setPaletteQuery("");
        }}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 text-xs leading-none text-slate-400 transition hover:border-slate-700 hover:text-slate-100"
      >
        <Search className="h-3.5 w-3.5 shrink-0" />
        <kbd className="inline-flex items-center font-sans text-xs font-medium leading-none text-slate-500">
          Ctrl+K
        </kbd>
      </button>

      {unlocked ? (
        <button
          type="button"
          onClick={handleLockVault}
          aria-label="已解锁 · 锁定"
          title="点击立即锁定保险库并擦除内存密钥"
          className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-[13px] font-medium text-slate-400 transition hover:border-amber-500/40 hover:text-amber-500"
        >
          <Unlock className="h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-nowrap">已解锁 · 锁定</span>
        </button>
      ) : (
        <span className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[13px] font-medium text-amber-500">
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
      {/* 可选顶部导航：居中悬浮药丸分段栏 */}
      {navLayout === "top" && (
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-800 bg-panel px-5">
          {brandLogo}

          <nav className="flex items-center gap-1 rounded-full border border-slate-800 bg-canvas/80 p-1">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeNav === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveNav(id)}
                  className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm transition ${
                    active
                      ? "bg-accent font-semibold text-accent-fg shadow-xs"
                      : "font-medium text-slate-400 hover:bg-panel hover:text-slate-100"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={active ? 2.2 : 1.75} />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>

          {renderTopUtilityButtons()}
        </header>
      )}

      {/* 浏览器纯预览模式提示条 */}
      {!isTauriRuntime() && (
        <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1 text-center text-[11px] text-amber-500">
          当前处于纯浏览器预览模式（内存模拟）；运行{" "}
          <code className="font-mono">pnpm tauri:dev</code> 可启用完整本地加密保险库。
        </div>
      )}

      {/* 主体区域（默认柔和精工左侧导航坞 + 全幅工作区） */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {navLayout === "sidebar" && (
          <header
            aria-label="侧边主导航"
            className="oxi-rail flex w-[82px] shrink-0 flex-col items-center justify-between py-3"
          >
            <div className="flex w-full flex-col items-center gap-4">
              <button
                type="button"
                aria-label="OxiHelm 首页"
                title="OxiHelm 首页"
                onClick={() => setActiveNav("home")}
                className="rounded-xl transition hover:scale-[1.03]"
              >
                <OxiHelmLogo className="h-9 w-9 shrink-0" />
              </button>

              <nav className="flex w-full flex-col items-center gap-1 px-2">
                {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
                  const active = activeNav === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setActiveNav(id)}
                      className={`flex w-full flex-col items-center justify-center gap-1 rounded-xl py-2 text-[11px] leading-none transition ${
                        active
                          ? "bg-accent-soft font-semibold text-accent shadow-2xs ring-1 ring-accent-border"
                          : "oxi-rail-btn font-medium"
                      }`}
                    >
                      <Icon className="h-[18px] w-[18px] shrink-0" strokeWidth={active ? 2.1 : 1.75} />
                      <span className="whitespace-nowrap">{label}</span>
                    </button>
                  );
                })}
              </nav>
            </div>

            {/* 底部快捷控制区（自适应柔和侧栏，亮暗双模式对比度清晰） */}
            <div className="flex w-full flex-col items-center gap-1.5 border-t border-slate-800/80 px-2 pt-3">
              <button
                type="button"
                aria-label="快速跳转 Ctrl+K"
                title="快速跳转 (Ctrl+K)"
                onClick={() => {
                  setPaletteOpen(true);
                  setPaletteQuery("");
                }}
                className="oxi-rail-btn flex w-full flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10px] transition"
              >
                <Search className="h-4 w-4" />
                <span className="font-mono">Ctrl+K</span>
              </button>

              {unlocked ? (
                <button
                  type="button"
                  onClick={handleLockVault}
                  aria-label="已解锁 · 锁定"
                  title="点击立即锁定保险库并擦除内存密钥"
                  className="oxi-rail-btn flex w-full flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10px] transition hover:text-amber-500"
                >
                  <Unlock className="h-4 w-4" />
                  <span>锁定</span>
                </button>
              ) : (
                <span className="flex w-full flex-col items-center gap-0.5 rounded-xl bg-amber-500/12 py-1.5 text-[10px] text-amber-500">
                  <Lock className="h-4 w-4" />
                  <span>已锁</span>
                </span>
              )}

              <button
                type="button"
                aria-label="AI 助手"
                title="AI 助手（根据当前页面自动切换上下文）"
                onClick={() => {
                  if (activeNav === "home") {
                    showToast("首页右侧已展开智能助手主画布");
                    return;
                  }
                  setAiDrawerOpen((v) => !v);
                }}
                className={`flex w-full flex-col items-center gap-0.5 rounded-xl py-2 text-[10px] font-semibold transition ${
                  activeNav !== "home" && aiDrawerOpen
                    ? "bg-accent text-accent-fg shadow-xs"
                    : "border border-slate-700/70 bg-panel text-slate-200 hover:border-accent-border hover:text-accent"
                }`}
              >
                <Sparkles className="h-4 w-4" />
                <span>AI 助手</span>
              </button>
            </div>
          </header>
        )}

        {/* 右侧主体容器 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
          {/* 生产环境全局红线保护条 */}
          {showProdBanner && selectedConn && (
            <div className="flex shrink-0 items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-500">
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
            <div className="flex min-h-0 flex-1 gap-2.5 overflow-hidden bg-canvas p-2.5">
              <main className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-800/90 bg-panel shadow-2xs">
              {isNavMounted("home") && (
                <div
                  data-nav-panel="home"
                  hidden={activeNav !== "home"}
                  className={navPanelClass("home")}
                >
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
                </div>
              )}

              {isNavMounted("dev") && (
                <div
                  data-nav-panel="dev"
                  hidden={activeNav !== "dev"}
                  className={navPanelClass("dev")}
                >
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
                </div>
              )}

              {isNavMounted("ops") && (
                <div
                  data-nav-panel="ops"
                  hidden={activeNav !== "ops"}
                  className={navPanelClass("ops")}
                >
                  <OpsWorkbench
                    isActive={activeNav === "ops"}
                    connections={connections}
                    selectedConnId={selectedConnId}
                    opsOpenRequest={opsOpenRequest}
                    onSelectConnection={setSelectedConnId}
                    onOpenNewConnection={handleOpenNewConnection}
                    onEditConnection={handleEditConnection}
                    onDeleteConnection={(conn) => void handleDeleteConnection(conn)}
                    onNotify={showToast}
                  />
                </div>
              )}

              {isNavMounted("test") && (
                <div
                  data-nav-panel="test"
                  hidden={activeNav !== "test"}
                  className={navPanelClass("test")}
                >
                  <TestWorkbench isActive={activeNav === "test"} onNotify={showToast} />
                </div>
              )}

              {isNavMounted("services") && (
                <div
                  data-nav-panel="services"
                  hidden={activeNav !== "services"}
                  className={navPanelClass("services")}
                >
                  <ServicesWorkbench
                    onNotify={showToast}
                    onConnectionRegistered={(conn) => {
                      void refreshState();
                      setSelectedConnId(conn.id);
                      setActiveNav("dev");
                    }}
                  />
                </div>
              )}

              {isNavMounted("toolbox") && (
                <div
                  data-nav-panel="toolbox"
                  hidden={activeNav !== "toolbox"}
                  className={navPanelClass("toolbox")}
                >
                  <ToolboxWorkbench isActive={activeNav === "toolbox"} onNotify={showToast} />
                </div>
              )}

              {isNavMounted("settings") && (
                <div
                  data-nav-panel="settings"
                  hidden={activeNav !== "settings"}
                  className={navPanelClass("settings")}
                >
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
                </div>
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
      </div>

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
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-24 backdrop-blur-[2px]"
          onClose={() => setPaletteOpen(false)}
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
        </ModalBackdrop>
      )}

      {/* 全局正上方居中悬浮 Toast（顶栏导航模式下移至导航栏下方以免遮挡按钮） */}
      {toast && (
        <div
          className={`pointer-events-none fixed left-1/2 ${
            navLayout === "top" ? "top-16" : "top-4"
          } z-[100] flex -translate-x-1/2 items-center gap-2 rounded-xl border border-slate-700/80 bg-surface px-4 py-2.5 text-xs font-medium text-slate-100 shadow-lg`}
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-accent" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

export default App;
