import { useState } from "react";
import {
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  ShieldCheck,
  Sparkles,
  Unlock,
} from "lucide-react";
import { OxiHelmLogo } from "../components/OxiHelmLogo";
import { Kbd, cn } from "../components/ui";
import type { NavModuleId } from "../types/oxihelm";
import { NAV_GROUP_LABELS, NAV_ITEMS, type NavGroupId } from "./navConfig";

const RAIL_COLLAPSED_KEY = "oxihelm.railCollapsed";

export interface NavRailProps {
  activeNav: NavModuleId;
  unlocked: boolean;
  aiDrawerOpen: boolean;
  appVersion?: string;
  dbCount?: number;
  serverCount?: number;
  onSelectNav: (id: NavModuleId) => void;
  onOpenPalette: () => void;
  onLockVault: () => void;
  onToggleAiDrawer: () => void;
}

const GROUP_ORDER: NavGroupId[] = ["workspace", "ecosystem", "system"];

/**
 * 现代展开式工作空间侧边栏（默认 220px，支持一键折叠为 66px 精简栏）：
 * - 顶部品牌铭牌与折叠按钮；
 * - 内置完整命令面板搜索框 (Ctrl+K)；
 * - 按工作空间/生态/系统分组的横向图标+标题导航，含左侧 3px 信号光柱与连接计数；
 * - 底部零知识保险库状态卡与 AI 助手入口。
 */
export function NavRail({
  activeNav,
  unlocked,
  aiDrawerOpen,
  appVersion = __APP_VERSION__,
  dbCount = 0,
  serverCount = 0,
  onSelectNav,
  onOpenPalette,
  onLockVault,
  onToggleAiDrawer,
}: NavRailProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(RAIL_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(RAIL_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // 忽略受限存储环境
      }
      return next;
    });
  };

  const countForNav = (id: NavModuleId): number | undefined => {
    if (!unlocked) return undefined;
    if (id === "dev" && dbCount > 0) return dbCount;
    if (id === "ops" && serverCount > 0) return serverCount;
    return undefined;
  };

  const cleanVer = appVersion.replace(/^v/i, "");

  return (
    <header
      aria-label="侧边主导航"
      className={cn(
        "oxi-rail flex shrink-0 flex-col justify-between transition-[width] duration-200 select-none",
        collapsed ? "w-[66px] px-2 py-3" : "w-[220px] px-3 py-3",
      )}
    >
      {/* 顶部品牌与内嵌搜索框 */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <div
          className={cn(
            "flex items-center",
            collapsed ? "flex-col gap-2" : "justify-between px-1",
          )}
        >
          <button
            type="button"
            aria-label="OxiHelm 首页"
            title="OxiHelm 首页"
            disabled={!unlocked}
            onClick={() => onSelectNav("home")}
            className="flex min-w-0 cursor-pointer items-center gap-2.5 text-left disabled:cursor-default"
          >
            <OxiHelmLogo className="h-8 w-8 shrink-0" />
            {!collapsed && (
              <div className="min-w-0 leading-tight">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-ui-base font-bold tracking-tight text-slate-100">
                    OxiHelm
                  </span>
                  <span className="rounded bg-panel/80 px-1 py-0.5 font-mono text-[10px] font-medium text-slate-500 ring-1 ring-slate-800/70">
                    v{cleanVer}
                  </span>
                </div>
                <div className="truncate text-2xs text-slate-500">Local Dev Studio</div>
              </div>
            )}
          </button>

          <button
            type="button"
            aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
            title={collapsed ? "展开侧边栏" : "收起侧边栏"}
            onClick={toggleCollapsed}
            className="oxi-rail-btn flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg"
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        {/* 快捷搜索触发条 */}
        {collapsed ? (
          <button
            type="button"
            aria-label="快速跳转 Ctrl+K"
            title="命令面板 (Ctrl+K)"
            disabled={!unlocked}
            onClick={onOpenPalette}
            className="oxi-rail-btn flex h-9 w-full cursor-pointer items-center justify-center rounded-xl border border-slate-800/80 bg-panel/75 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Search className="h-4 w-4" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="快速跳转 Ctrl+K"
            title="打开全局命令面板 (Ctrl+K)"
            disabled={!unlocked}
            onClick={onOpenPalette}
            className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-slate-800/85 bg-panel/85 px-2.5 text-xs text-slate-400 shadow-2xs transition-colors duration-150 hover:border-slate-700 hover:bg-panel hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">快速搜索...</span>
            </span>
            <Kbd>Ctrl K</Kbd>
          </button>
        )}

        {/* 分组工作空间主导航 */}
        <nav className="flex-1 space-y-3.5 overflow-y-auto pr-0.5">
          {GROUP_ORDER.map((groupId) => {
            const groupItems = NAV_ITEMS.filter((it) => it.group === groupId);
            return (
              <div key={groupId} className="space-y-0.5">
                {!collapsed && (
                  <div className="px-2 pb-1 text-2xs font-semibold tracking-wide text-slate-500">
                    {NAV_GROUP_LABELS[groupId]}
                  </div>
                )}
                {groupItems.map(({ id, label, shortDesc, icon: Icon }) => {
                  const active = unlocked && activeNav === id;
                  const count = countForNav(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-label={label}
                      disabled={!unlocked}
                      title={`${label} · ${shortDesc}`}
                      onClick={() => onSelectNav(id)}
                      className={cn(
                        "group relative flex w-full cursor-pointer items-center rounded-xl transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
                        collapsed
                          ? "h-10 justify-center px-0"
                          : "justify-between gap-2 px-2.5 py-2 text-left",
                        active
                          ? "bg-panel font-semibold text-slate-100 shadow-xs ring-1 ring-slate-800/90"
                          : "oxi-rail-btn font-medium",
                      )}
                    >
                      {active && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-accent"
                        />
                      )}

                      <span
                        className={cn(
                          "flex min-w-0 items-center",
                          collapsed ? "justify-center" : "gap-2.5",
                        )}
                      >
                        <span
                          className={cn(
                            "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition-colors",
                            active
                              ? "bg-accent-soft text-accent"
                              : "text-slate-500 group-hover:text-slate-200",
                          )}
                        >
                          <Icon className="h-[15px] w-[15px]" strokeWidth={active ? 2.2 : 1.8} />
                        </span>
                        {!collapsed && (
                          <span className="truncate text-ui-sm">{label}</span>
                        )}
                      </span>

                      {!collapsed && count !== undefined && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "rounded-md px-1.5 py-0.5 font-mono text-2xs font-semibold tabular-nums",
                            active
                              ? "bg-accent-soft text-accent"
                              : "bg-elevated/90 text-slate-500",
                          )}
                        >
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      </div>

      {/* 底部：零知识保险库状态卡 + AI 助手触发栏 */}
      <div className="mt-3 space-y-2 border-t border-slate-800/75 pt-3">
        {collapsed ? (
          <>
            {unlocked ? (
              <button
                type="button"
                onClick={onLockVault}
                aria-label="已解锁 · 锁定"
                title="点击立即锁定保险库并擦除内存密钥"
                className="oxi-rail-btn flex h-9 w-full cursor-pointer items-center justify-center rounded-xl hover:text-amber-500"
              >
                <Unlock className="h-4 w-4" />
              </button>
            ) : (
              <div
                title="保险库已锁定"
                className="flex h-9 w-full items-center justify-center rounded-xl bg-amber-500/12 text-amber-500"
              >
                <Lock className="h-4 w-4" />
              </div>
            )}

            <button
              type="button"
              aria-label="AI 助手"
              title="AI 助手（根据当前页面自动切换上下文）"
              disabled={!unlocked}
              onClick={onToggleAiDrawer}
              className={cn(
                "flex h-9 w-full cursor-pointer items-center justify-center rounded-xl transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                unlocked && activeNav !== "home" && aiDrawerOpen
                  ? "oxi-btn-signal bg-accent text-accent-fg"
                  : "border border-slate-800 bg-panel text-accent hover:border-accent-border",
              )}
            >
              <Sparkles className="h-4 w-4" />
            </button>
          </>
        ) : (
          <>
            {/* 保险库实时加密状态卡 */}
            <div className="rounded-xl border border-slate-800/80 bg-panel/80 p-2.5 shadow-2xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
                      unlocked
                        ? "bg-emerald-500/12 text-emerald-400"
                        : "bg-amber-500/15 text-amber-400",
                    )}
                  >
                    {unlocked ? (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    ) : (
                      <Lock className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <div className="min-w-0 leading-tight">
                    <div className="truncate text-xs font-semibold text-slate-100">
                      {unlocked ? "保险库已解锁" : "保险库已锁定"}
                    </div>
                    <div className="truncate font-mono text-2xs text-slate-500">
                      AES-256-GCM
                    </div>
                  </div>
                </div>

                {unlocked && (
                  <button
                    type="button"
                    onClick={onLockVault}
                    aria-label="已解锁 · 锁定"
                    title="立即锁定保险库并擦除内存密钥"
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-slate-800 bg-canvas/70 px-2 text-2xs font-medium text-slate-400 transition-colors hover:border-amber-500/45 hover:bg-amber-500/10 hover:text-amber-400"
                  >
                    <Unlock className="h-3 w-3" />
                    <span>锁定</span>
                  </button>
                )}
              </div>
            </div>

            {/* AI 助手主按钮 */}
            <button
              type="button"
              aria-label="AI 助手"
              title="AI 助手（根据当前页面自动切换上下文）"
              disabled={!unlocked}
              onClick={onToggleAiDrawer}
              className={cn(
                "flex h-9 w-full cursor-pointer items-center justify-between rounded-xl px-3 text-xs font-semibold transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
                unlocked && activeNav !== "home" && aiDrawerOpen
                  ? "oxi-btn-signal bg-accent text-accent-fg"
                  : "border border-accent-border/70 bg-accent-soft/75 text-accent hover:bg-accent-soft",
              )}
            >
              <span className="inline-flex items-center gap-2">
                <Sparkles className="h-4 w-4" />
                <span>AI 助手</span>
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  "rounded-md px-1.5 py-0.5 text-2xs font-medium",
                  unlocked && activeNav !== "home" && aiDrawerOpen
                    ? "bg-white/15 text-white"
                    : "bg-panel/80 text-accent",
                )}
              >
                Copilot
              </span>
            </button>
          </>
        )}
      </div>
    </header>
  );
}
