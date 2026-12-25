import { Lock, Search, Sparkles, Unlock } from "lucide-react";
import { OxiHelmLogo } from "../components/OxiHelmLogo";
import { Kbd, cn } from "../components/ui";
import type { NavModuleId } from "../types/oxihelm";
import { NAV_ITEMS } from "./navConfig";

export interface TopNavProps {
  activeNav: NavModuleId;
  unlocked: boolean;
  aiDrawerOpen: boolean;
  onSelectNav: (id: NavModuleId) => void;
  onOpenPalette: () => void;
  onLockVault: () => void;
  onToggleAiDrawer: () => void;
}

/**
 * 极简精工顶部导航栏（48px）：去灰盒嵌套，采用利落底部 2px 信号激活线，呈现原生桌面应用质感。
 */
export function TopNav({
  activeNav,
  unlocked,
  aiDrawerOpen,
  onSelectNav,
  onOpenPalette,
  onLockVault,
  onToggleAiDrawer,
}: TopNavProps) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-slate-800 bg-panel px-4 select-none">
      <div className="flex h-full items-center gap-6">
        <button
          type="button"
          disabled={!unlocked}
          onClick={() => onSelectNav("home")}
          className="flex cursor-pointer items-center gap-2 text-left disabled:cursor-default"
        >
          <OxiHelmLogo className="h-6.5 w-6.5 shrink-0" />
          <span className="text-ui-base font-bold tracking-tight text-slate-100">OxiHelm</span>
        </button>

        <nav className="flex h-full items-center gap-0.5">
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = unlocked && activeNav === id;
            return (
              <button
                key={id}
                type="button"
                aria-label={label}
                disabled={!unlocked}
                onClick={() => onSelectNav(id)}
                className={cn(
                  "relative flex h-full cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 text-ui-sm transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
                  active
                    ? "font-semibold text-slate-100"
                    : "font-medium text-slate-500 hover:text-slate-100",
                )}
              >
                <Icon
                  className={cn("h-3.5 w-3.5", active ? "text-accent" : "text-slate-500")}
                  strokeWidth={active ? 2.15 : 1.75}
                />
                <span>{label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-2.5 bottom-0 h-[2px] rounded-t-full bg-accent"
                  />
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label="快速跳转 Ctrl+K"
          title="命令面板 (Ctrl+K)"
          disabled={!unlocked}
          onClick={onOpenPalette}
          className="inline-flex h-7.5 cursor-pointer items-center gap-2 rounded-lg border border-slate-800/90 bg-canvas/60 px-2.5 text-xs text-slate-500 transition-colors hover:border-slate-700 hover:bg-panel hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Search className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden sm:inline">搜索</span>
          <Kbd>Ctrl+K</Kbd>
        </button>

        {unlocked ? (
          <button
            type="button"
            onClick={onLockVault}
            aria-label="已解锁 · 锁定"
            title="点击立即锁定保险库并擦除内存密钥"
            className="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-slate-500 transition-colors hover:bg-elevated/80 hover:text-amber-500"
          >
            <Unlock className="h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">锁定</span>
          </button>
        ) : (
          <span className="inline-flex h-7.5 items-center gap-1.5 rounded-lg bg-amber-500/10 px-2.5 text-xs font-medium text-amber-500">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>已锁定</span>
          </span>
        )}

        <button
          type="button"
          aria-label="AI 助手"
          title="AI 助手（根据当前页面自动切换上下文）"
          disabled={!unlocked}
          onClick={onToggleAiDrawer}
          className={cn(
            "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
            unlocked && activeNav !== "home" && aiDrawerOpen
              ? "bg-accent-soft font-semibold text-accent"
              : "text-slate-300 hover:bg-elevated/80 hover:text-slate-100",
          )}
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span>AI 助手</span>
        </button>
      </div>
    </header>
  );
}
