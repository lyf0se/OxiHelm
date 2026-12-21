import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Boxes,
  Check,
  Command,
  Database,
  FlaskConical,
  Home,
  Lock,
  Palette,
  Pencil,
  Plus,
  Search,
  Settings,
  Shield,
  Terminal,
  Trash2,
  Unlock,
  Wrench,
} from "lucide-react";
import { AiCopilotDrawer } from "./components/AiCopilotDrawer";
import { ConnectionModal } from "./components/ConnectionModal";
import { VaultGate } from "./components/VaultGate";
import { isTauriRuntime, oxiBridge } from "./lib/bridge";
import {
  APP_THEMES,
  applyThemeToDocument,
  getThemeDefinition,
  loadSavedTheme,
  type ThemeId,
} from "./lib/theme";
import { DevWorkbench } from "./modules/DevWorkbench";
import { OpsWorkbench } from "./modules/OpsWorkbench";
import { ServicesWorkbench } from "./modules/ServicesWorkbench";
import { SettingsWorkbench } from "./modules/SettingsWorkbench";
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
  { id: "services", label: "服务", icon: Boxes },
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

/**
 * OxiHelm（锈舵）主工作台入口。
 */
export function App() {
  const [activeNav, setActiveNav] = useState<NavModuleId>("home");
  const [overview, setOverview] = useState<AppOverview | null>(null);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [aiDrawerOpen, setAiDrawerOpen] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<ConnectionSummary | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [aiConfigTick, setAiConfigTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [themeId, setThemeId] = useState<ThemeId>(() => loadSavedTheme());
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const [autoLockMinutes, setAutoLockMinutes] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("oxihelm.autoLockMinutes");
      const n = raw === null ? 15 : Number(raw);
      return [0, 5, 15, 30].includes(n) ? n : 15;
    } catch {
      return 15;
    }
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2800);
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

  // 同步文档 CSS 主题变量与原生 Windows 标题栏深浅色
  useEffect(() => {
    const def = applyThemeToDocument(themeId);
    void oxiBridge.setWindowTheme(def.mode);
  }, [themeId]);

  // 点击外部或按 Escape 关闭顶栏主题切换菜单
  useEffect(() => {
    if (!themeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [themeMenuOpen]);

  // 键盘优先：全局 Ctrl+K / Cmd+K 唤起统一命令面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        setPaletteQuery("");
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
        setThemeMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const filteredConnections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return connections.filter((c) => {
      if (activeNav === "dev" && !["mysql", "sqlite", "redis", "postgres"].includes(c.kind)) {
        return false;
      }
      if (activeNav === "ops" && c.kind !== "ssh") {
        return false;
      }
      if (activeNav === "test" && c.kind !== "http_env") {
        return false;
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q)
      );
    });
  }, [connections, searchQuery, activeNav]);

  const selectedConn = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? null,
    [connections, selectedConnId],
  );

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

  const handleSaveConnection = async (input: SaveConnectionInput) => {
    const saved = await oxiBridge.saveConnection(input);
    await refreshState();
    setSelectedConnId(saved.id);
    showToast(`已加密保存连接「${saved.name}」`);
  };

  const handleDeleteConnection = async (conn: ConnectionSummary) => {
    await oxiBridge.deleteConnection(conn.id);
    if (selectedConnId === conn.id) setSelectedConnId(null);
    await refreshState();
    showToast(`已删除连接「${conn.name}」`);
  };

  const unlocked = Boolean(overview?.vault.unlocked);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-canvas text-slate-100">
      {/* 顶部主导航栏 */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-800 bg-panel px-4">
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-2.5">
            {/* 随当前主题主色联动的清晰矢量船舵徽标 */}
            <svg
              viewBox="0 0 128 128"
              aria-hidden="true"
              className="h-7 w-7 shrink-0 text-accent"
            >
              <rect
                x="8"
                y="8"
                width="112"
                height="112"
                rx="28"
                className="fill-accent/10 stroke-accent"
                strokeWidth="7"
              />
              <g stroke="currentColor" strokeWidth="8" strokeLinecap="round">
                <line x1="64" y1="22" x2="64" y2="106" />
                <line x1="28" y1="43" x2="100" y2="85" />
                <line x1="100" y1="43" x2="28" y2="85" />
              </g>
              <circle cx="64" cy="64" r="30" fill="none" stroke="currentColor" strokeWidth="8" />
              <circle cx="64" cy="64" r="15" className="fill-panel stroke-accent" strokeWidth="5" />
            </svg>
            <div className="leading-none">
              <span className="text-sm font-bold tracking-wide text-slate-100">OxiHelm</span>
              <span className="ml-1.5 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                锈舵
              </span>
            </div>
          </div>

          <nav className="flex items-center gap-1">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeNav === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveNav(id)}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? "bg-accent/15 text-accent"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-100"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          {/* 顶栏一键主题切换菜单 */}
          <div className="relative" ref={themeMenuRef}>
            <button
              type="button"
              aria-label="切换界面主题"
              onClick={() => setThemeMenuOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-canvas px-2.5 py-1 text-xs text-slate-300 hover:border-slate-600 hover:text-slate-100"
            >
              <Palette className="h-3.5 w-3.5 text-accent" />
              <span>{getThemeDefinition(themeId).shortName}</span>
            </button>
            {themeMenuOpen && (
              <div className="absolute right-0 top-9 z-40 w-56 rounded-xl border border-slate-700 bg-surface p-1.5 shadow-xl">
                {APP_THEMES.map((t) => {
                  const selected = t.id === themeId;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setThemeId(t.id);
                        setThemeMenuOpen(false);
                        showToast(`已切换主题：${t.name}`);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        selected
                          ? "bg-accent/15 font-medium text-accent"
                          : "text-slate-200 hover:bg-elevated"
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex items-center -space-x-1">
                          {t.previewColors.map((hex, i) => (
                            <span
                              key={i}
                              className="h-3.5 w-3.5 rounded-full border border-slate-500/40"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                        <span>{t.name}</span>
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 text-accent" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setPaletteOpen(true);
              setPaletteQuery("");
            }}
            className="flex items-center gap-2 rounded-lg border border-slate-700/80 bg-canvas px-2.5 py-1 text-xs text-slate-400 hover:border-slate-600 hover:text-slate-200"
          >
            <Command className="h-3.5 w-3.5" />
            <span>快速跳转</span>
            <kbd className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[10px] text-slate-400">
              Ctrl+K
            </kbd>
          </button>

          {unlocked ? (
            <button
              type="button"
              onClick={handleLockVault}
              title="点击立即锁定保险库并擦除内存密钥"
              className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
            >
              <Unlock className="h-3.5 w-3.5" />
              <span>已解锁 · 锁定</span>
            </button>
          ) : (
            <span className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300">
              <Lock className="h-3.5 w-3.5" />
              <span>保险库已锁定</span>
            </span>
          )}

          <button
            type="button"
            onClick={() => setAiDrawerOpen((v) => !v)}
            className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              aiDrawerOpen
                ? "bg-accent text-white"
                : "border border-slate-700 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <Bot className="h-3.5 w-3.5" />
            <span>AI 助手</span>
          </button>
        </div>
      </header>

      {/* 浏览器纯预览模式提示条 */}
      {!isTauriRuntime() && (
        <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1 text-center text-[11px] text-amber-200">
          当前处于纯浏览器预览模式（内存模拟）；运行{" "}
          <code className="font-mono">pnpm tauri:dev</code> 可启用完整 Rust 原生 SQLite 加密保险库与
          AST 风控引擎。
        </div>
      )}

      {/* 主体三栏布局 */}
      <div className="flex min-h-0 flex-1">
        {!overview ? (
          <div className="flex flex-1 items-center justify-center text-sm text-slate-400">
            正在加载 OxiHelm Rust 内核...
          </div>
        ) : !unlocked ? (
          <VaultGate
            vault={overview.vault}
            onInitialize={handleInitVault}
            onUnlock={handleUnlockVault}
          />
        ) : (
          <>
            {/* 左侧统一连接管理栏（测试、工具箱与设置模块自动隐藏避免拥挤） */}
            {activeNav !== "test" && activeNav !== "toolbox" && activeNav !== "settings" && (
            <aside className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-panel">
              <div className="flex items-center gap-2 border-b border-slate-800 p-3">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索连接、主机或类型..."
                    className="w-full rounded-lg border border-slate-800 bg-canvas py-1.5 pl-8 pr-2.5 text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingConn(null);
                    setModalOpen(true);
                  }}
                  className="flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建
                </button>
              </div>

              <div className="flex items-center justify-between px-3 py-2 text-[11px] text-slate-500">
                <span>加密连接列表 · {filteredConnections.length}</span>
                <span>本地无限额度</span>
              </div>

              <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
                {filteredConnections.length === 0 ? (
                  <div className="mt-8 px-3 text-center text-xs leading-relaxed text-slate-500">
                    暂无匹配的本地连接，点击右上角「新建」添加 MySQL / SQLite / Redis / SSH / HTTP
                    环境。
                  </div>
                ) : (
                  filteredConnections.map((conn) => {
                    const active = conn.id === selectedConnId;
                    return (
                      <div
                        key={conn.id}
                        onClick={() => setSelectedConnId(conn.id)}
                        className={`group flex cursor-pointer items-center justify-between rounded-lg border px-2.5 py-2 transition ${
                          active
                            ? "border-accent/50 bg-accent/10"
                            : "border-transparent hover:bg-slate-800/60"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: conn.color || "#2563EB" }}
                            />
                            <span className="truncate text-xs font-medium text-slate-100">
                              {conn.name}
                            </span>
                            {conn.env === "prod" && (
                              <span className="rounded bg-red-500/20 px-1 py-0.5 text-[9px] font-bold text-red-400">
                                PROD
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-400">
                            <span className="rounded bg-slate-800 px-1.5 py-0.2 font-mono text-[10px]">
                              {KIND_BADGE[conn.kind]}
                            </span>
                            <span className="truncate font-mono">
                              {conn.host}
                              {conn.port > 0 ? `:${conn.port}` : ""}
                            </span>
                          </div>
                        </div>

                        <div className="ml-2 flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingConn(conn);
                              setModalOpen(true);
                            }}
                            className="rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
                            title="编辑连接"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteConnection(conn);
                            }}
                            className="rounded p-1 text-slate-400 hover:bg-red-500/20 hover:text-red-400"
                            title="删除连接"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
            )}

            {/* 中央主工作区 */}
            <main
              className={
                activeNav === "dev" ||
                activeNav === "ops" ||
                activeNav === "test" ||
                activeNav === "toolbox"
                  ? "flex min-w-0 flex-1 flex-col overflow-hidden"
                  : "flex min-w-0 flex-1 flex-col overflow-y-auto p-6"
              }
            >
              {activeNav !== "test" &&
                activeNav !== "toolbox" &&
                activeNav !== "settings" &&
                selectedConn?.env === "prod" && (
                <div
                  className={`flex shrink-0 items-center justify-between border border-red-500/40 bg-red-500/10 px-4 py-2 text-xs text-red-200 ${
                    activeNav === "dev" || activeNav === "ops" ? "border-x-0 border-t-0" : "mb-4 rounded-xl"
                  }`}
                >
                  <div className="flex items-center gap-2 font-medium">
                    <Shield className="h-4 w-4 text-red-400" />
                    生产环境红线保护已激活：当前选中「{selectedConn.name}」，所有写操作将强制升级为
                    L2 高危二次口令确认。
                  </div>
                  <span className="font-mono text-red-400">PROD GUARD ON</span>
                </div>
              )}

              {activeNav === "home" && (
                <div className="mx-auto w-full max-w-4xl space-y-6">
                  <div className="rounded-2xl border border-slate-800 bg-gradient-to-br from-surface to-surface p-6">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div>
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-[11px] font-medium text-accent">
                          Apache-2.0 完全开源 · 本地零遥测 · v{overview.version}
                        </span>
                        <h1 className="mt-3 text-2xl font-bold text-slate-100">
                          欢迎来到 OxiHelm（锈舵）工作台
                        </h1>
                        <p className="mt-1.5 text-sm text-slate-400">
                          一个 Rust 内核驱动的跨平台工作台——集成开发、运维、测试与 AI 安全护栏，无连接数限制、无需云端订阅。
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingConn(null);
                          setModalOpen(true);
                        }}
                        className="flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-xs font-semibold text-white hover:bg-accent-hover"
                      >
                        <Plus className="h-4 w-4" />
                        添加第一个加密连接
                      </button>
                    </div>
                  </div>

                  <div>
                    <h2 className="mb-3 text-sm font-semibold text-slate-200">
                      架构内核与分阶段能力看板
                    </h2>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {overview.modules.map((mod) => (
                        <div
                          key={mod.id}
                          className="rounded-xl border border-slate-800 bg-surface p-4"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-semibold text-slate-100">
                              {mod.name}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                mod.ready
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-slate-800 text-slate-400"
                              }`}
                            >
                              {mod.ready ? `${mod.phase} · 已就绪` : `${mod.phase} · 规划中`}
                            </span>
                          </div>
                          <p className="mt-2 text-xs leading-relaxed text-slate-400">
                            {mod.description}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {activeNav === "dev" && (
                <DevWorkbench connection={selectedConn} onNotify={showToast} />
              )}

              {activeNav === "ops" && (
                <OpsWorkbench connection={selectedConn} onNotify={showToast} />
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
                  onNotify={showToast}
                  onAiConfigUpdated={() => setAiConfigTick((n) => n + 1)}
                  onVaultRestored={() => void refreshState()}
                  autoLockMinutes={autoLockMinutes}
                  onChangeAutoLockMinutes={handleChangeAutoLockMinutes}
                  themeId={themeId}
                  onChangeTheme={(id) => {
                    setThemeId(id);
                    showToast(`已切换主题：${getThemeDefinition(id).name}`);
                  }}
                />
              )}
            </main>

            {/* 右侧可折叠 AI Copilot 抽屉 */}
            {aiDrawerOpen && (
              <AiCopilotDrawer
                connections={connections}
                activeConnection={selectedConn}
                aiConfigTick={aiConfigTick}
                onOpenSettings={() => setActiveNav("settings")}
                onNotify={showToast}
                onClose={() => setAiDrawerOpen(false)}
              />
            )}
          </>
        )}
      </div>

      {/* 底部全局状态栏 */}
      <footer className="flex h-7 shrink-0 items-center justify-between border-t border-slate-800 bg-panel px-4 text-[11px] text-slate-500">
        <div className="flex items-center gap-4">
          <span>内核：Rust Workspace ({overview?.version ?? "..."})</span>
          <span>已加密连接：{overview?.vault.connectionCount ?? 0}</span>
          <span>全链路 9/9 模块就绪：DB / SSH / Docker / 抓包 / 压测 / 用例 / 服务 / 工具箱 / oxh CLI / MCP / .oxhvault</span>
        </div>
        <div>Ctrl+K 快速跳转 · Apache-2.0 开源本地优先</div>
      </footer>

      {/* 新建/编辑连接弹窗 */}
      {modalOpen && (
        <ConnectionModal
          initial={editingConn}
          onClose={() => setModalOpen(false)}
          onSave={handleSaveConnection}
        />
      )}

      {/* 全局 Ctrl+K 命令面板 */}
      {paletteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-24 backdrop-blur-xs"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-700 bg-surface shadow-2xl"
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
                  className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-slate-200 hover:bg-slate-800"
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
                        setSelectedConnId(c.id);
                        setActiveNav(
                          c.kind === "ssh"
                            ? "ops"
                            : c.kind === "http_env"
                              ? "test"
                              : "dev",
                        );
                        setPaletteOpen(false);
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs text-slate-200 hover:bg-slate-800"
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

      {/* 轻提示 Toast */}
      {toast && (
        <div className="fixed bottom-10 right-5 z-50 rounded-xl border border-accent/40 bg-elevated px-4 py-2.5 text-xs font-medium text-slate-100 shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
export default App;
