import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "./app/AppShell";
import { CommandPalette } from "./app/CommandPalette";
import { NAV_ITEMS, SERVER_CONNECTION_KINDS } from "./app/navConfig";
import { AiCopilotDrawer } from "./components/AiCopilotDrawer";
import { ConnectionModal } from "./components/ConnectionModal";
import { OnboardingTour, TOUR_STORAGE_KEY } from "./components/OnboardingTour";
import { VaultGate } from "./components/VaultGate";
import { useAutoLock } from "./hooks/useAutoLock";
import { useThemePrefs } from "./hooks/useThemePrefs";
import { useToast } from "./hooks/useToast";
import { oxiBridge } from "./lib/bridge";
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

const INITIAL_MOUNTED_NAVS: Record<NavModuleId, boolean> = {
  home: true,
  dev: false,
  ops: false,
  test: false,
  services: false,
  toolbox: false,
  settings: false,
};

/**
 * OxiHelm 主工作台入口：负责状态编排、工作台懒挂载保活与浮层调度，外壳与主题逻辑已拆分至 app/ 与 hooks/。
 */
export function App() {
  const [activeNav, setActiveNav] = useState<NavModuleId>("home");
  const [mountedNavs, setMountedNavs] = useState<Record<NavModuleId, boolean>>(INITIAL_MOUNTED_NAVS);
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<{
    section: SettingsSection;
    tick: number;
  } | null>(null);
  const [devOpenRequest, setDevOpenRequest] = useState<{ connId: string; tick: number } | null>(null);
  const [opsOpenRequest, setOpsOpenRequest] = useState<{ connId: string; tick: number } | null>(null);
  const [overview, setOverview] = useState<AppOverview | null>(null);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDefaultKind, setModalDefaultKind] = useState<ConnectionKind>("mysql");
  const [editingConn, setEditingConn] = useState<ConnectionSummary | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [aiConfigTick, setAiConfigTick] = useState(0);
  const [tourOpen, setTourOpen] = useState<boolean>(() => {
    const mode = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE;
    if (mode === "test") return false;
    try {
      return window.localStorage.getItem(TOUR_STORAGE_KEY) !== "1";
    } catch {
      return false;
    }
  });

  const windowShownRef = useRef(false);
  const { toasts, showToast, dismissToast } = useToast();
  const {
    themeId,
    appearanceMode,
    accentSpec,
    navLayout,
    themeSyncPromiseRef,
    handleChangeAppearanceMode,
    handleChangeTheme,
    handleChangeAccent,
    handleChangeNavLayout,
  } = useThemePrefs(showToast);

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

  // 订阅后台定时备份调度错误并显式 toast 提示（Tauri ticker 不再静默吞掉异常）
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const fn = await oxiBridge.subscribeBackupSchedulerErrors((message) => {
          showToast(`定时备份调度失败：${message}`, "warning");
        });
        if (cancelled) fn();
        else unlisten = fn;
      } catch {
        // 浏览器预览或事件桥不可用时忽略订阅失败
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [showToast]);

  // 启动时静默检查更新（24 小时节流；仅当用户在设置中开启后才联网，遵循零遥测原则）
  useEffect(() => {
    if (!overview?.vault.unlocked) return;
    const mode = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE;
    if (mode === "test") return;
    let cancelled = false;
    const LAST_CHECK_KEY = "oxihelm.lastAutoUpdateCheckAt";
    const DAY_MS = 24 * 60 * 60 * 1000;
    void (async () => {
      try {
        const settings = await oxiBridge.getDesktopSettings();
        if (!settings.autoCheckUpdate) return;
        const last = Number(window.localStorage.getItem(LAST_CHECK_KEY) ?? "0");
        if (Number.isFinite(last) && Date.now() - last < DAY_MS) return;
        window.localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
        const res = await oxiBridge.checkAppUpdate();
        if (!cancelled && res.hasUpdate) {
          showToast(`发现新版本 v${res.latestVersion}，可在「设置 → 更新管理」中升级`);
        }
      } catch {
        // 静默检查失败不打扰用户
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [overview?.vault.unlocked, showToast]);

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
  }, [overview, themeSyncPromiseRef]);

  // 键盘优先：全局 Ctrl+K / Cmd+K 唤起统一命令面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const unlocked = Boolean(overview?.vault.unlocked);

  const handleAutoLocked = useCallback(async () => {
    setSelectedConnId(null);
    await refreshState();
  }, [refreshState]);

  const { autoLockMinutes, handleChangeAutoLockMinutes } = useAutoLock({
    unlocked,
    onAutoLocked: handleAutoLocked,
    onNotify: showToast,
  });

  // 解锁状态下记录已访问模块以保持页面状态；锁定后立即重置并卸载所有敏感工作台
  useEffect(() => {
    if (!unlocked) {
      setMountedNavs(INITIAL_MOUNTED_NAVS);
      return;
    }
    setMountedNavs((prev) => (prev[activeNav] ? prev : { ...prev, [activeNav]: true }));
  }, [activeNav, unlocked]);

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

  const handleLockVault = useCallback(async () => {
    await oxiBridge.vaultLock();
    setSelectedConnId(null);
    await refreshState();
    showToast("保险库已锁定，内存主密钥已自动擦除", "warning");
  }, [refreshState, showToast]);

  const handleCloseTour = useCallback(() => {
    setTourOpen(false);
    try {
      window.localStorage.setItem(TOUR_STORAGE_KEY, "1");
    } catch {
      // 忽略受限存储环境
    }
    showToast("已关闭新手引导，后续可随时在「设置 → 常规与托盘 → 新手引导」中重新打开", "info");
  }, [showToast]);

  const handleOpenSettingsSection = useCallback((section: SettingsSection) => {
    setActiveNav("settings");
    setSettingsSectionRequest((prev) => ({ section, tick: (prev?.tick ?? 0) + 1 }));
  }, []);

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
      showToast(`已删除连接「${conn.name}」`, "info");
    },
    [selectedConnId, refreshState, showToast],
  );

  const handleOpenConnection = useCallback((conn: ConnectionSummary) => {
    setSelectedConnId(conn.id);
    if (SERVER_CONNECTION_KINDS.includes(conn.kind)) {
      setOpsOpenRequest({ connId: conn.id, tick: Date.now() });
      setActiveNav("ops");
    } else if (conn.kind === "http_env") {
      setActiveNav("test");
    } else {
      setDevOpenRequest({ connId: conn.id, tick: Date.now() });
      setActiveNav("dev");
    }
  }, []);

  const handleToggleAiDrawer = useCallback(() => {
    if (activeNav === "home") {
      showToast("首页右侧已展开智能助手主画布", "info");
      return;
    }
    setAiDrawerOpen((v) => !v);
  }, [activeNav, showToast]);

  const isNavMounted = (id: NavModuleId) => activeNav === id || mountedNavs[id];
  const navPanelClass = (id: NavModuleId) =>
    activeNav === id ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden";

  const connCounts = useMemo(() => {
    let db = 0;
    let server = 0;
    for (const c of connections) {
      if (SERVER_CONNECTION_KINDS.includes(c.kind)) server++;
      else if (c.kind !== "http_env") db++;
    }
    return { db, server };
  }, [connections]);

  const showProdBanner =
    unlocked &&
    selectedConn?.env === "prod" &&
    (activeNav === "home" || activeNav === "dev" || activeNav === "ops");

  return (
    <AppShell
      navLayout={navLayout}
      activeNav={activeNav}
      unlocked={unlocked}
      aiDrawerOpen={aiDrawerOpen}
      appVersion={overview?.version}
      dbCount={connCounts.db}
      serverCount={connCounts.server}
      showProdBanner={showProdBanner}
      selectedConn={selectedConn}
      toasts={toasts}
      onDismissToast={dismissToast}
      onSelectNav={setActiveNav}
      onOpenPalette={() => setPaletteOpen(true)}
      onLockVault={() => void handleLockVault()}
      onToggleAiDrawer={handleToggleAiDrawer}
      overlays={
        <>
          {unlocked && <OnboardingTour open={tourOpen} onClose={handleCloseTour} />}

          {modalOpen && (
            <ConnectionModal
              initial={editingConn}
              defaultKind={modalDefaultKind}
              existingConnections={connections}
              onClose={() => setModalOpen(false)}
              onSave={handleSaveConnection}
            />
          )}

          <CommandPalette
            open={paletteOpen}
            unlocked={unlocked}
            connections={connections}
            appearanceMode={appearanceMode}
            navLayout={navLayout}
            onClose={() => setPaletteOpen(false)}
            onSelectNav={setActiveNav}
            onOpenConnection={handleOpenConnection}
            onNewConnection={() => handleOpenNewConnection()}
            onToggleAppearance={() =>
              handleChangeAppearanceMode(appearanceMode === "dark" ? "light" : "dark")
            }
            onToggleNavLayout={() =>
              handleChangeNavLayout(navLayout === "sidebar" ? "top" : "sidebar")
            }
            onLockVault={() => void handleLockVault()}
          />
        </>
      }
    >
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
        <div className="flex min-h-0 flex-1 overflow-hidden bg-panel">
          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-panel">
            {isNavMounted("home") && (
              <div data-nav-panel="home" hidden={activeNav !== "home"} className={navPanelClass("home")}>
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
              <div data-nav-panel="dev" hidden={activeNav !== "dev"} className={navPanelClass("dev")}>
                <DevWorkbench
                  connections={connections}
                  selectedConnId={selectedConnId}
                  openRequest={devOpenRequest}
                  onSelectConnection={setSelectedConnId}
                  onOpenNewConnection={handleOpenNewConnection}
                  onEditConnection={handleEditConnection}
                  onDeleteConnection={(conn) => void handleDeleteConnection(conn)}
                  onNotify={showToast}
                  onRefreshConnections={refreshState}
                />
              </div>
            )}

            {isNavMounted("ops") && (
              <div data-nav-panel="ops" hidden={activeNav !== "ops"} className={navPanelClass("ops")}>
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
              <div data-nav-panel="test" hidden={activeNav !== "test"} className={navPanelClass("test")}>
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
              onSelectConnection={setSelectedConnId}
              onOpenNewConnection={() => handleOpenNewConnection()}
              aiConfigTick={aiConfigTick}
              activeModuleLabel={activeModuleLabel}
              onOpenSettings={() => handleOpenSettingsSection("ai")}
              onNotify={showToast}
              onClose={() => setAiDrawerOpen(false)}
            />
          )}
        </div>
      )}
    </AppShell>
  );
}

export default App;
