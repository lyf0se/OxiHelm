import type { ReactNode } from "react";
import { Info, Shield } from "lucide-react";
import { ToastStack, type ToastItem } from "../components/ui";
import { isTauriRuntime } from "../lib/bridge";
import type { NavLayout } from "../lib/theme";
import type { ConnectionSummary, NavModuleId } from "../types/oxihelm";
import { NavRail } from "./NavRail";
import { TopNav } from "./TopNav";

export interface AppShellProps {
  navLayout: NavLayout;
  activeNav: NavModuleId;
  unlocked: boolean;
  aiDrawerOpen: boolean;
  appVersion?: string;
  dbCount?: number;
  serverCount?: number;
  showProdBanner: boolean;
  selectedConn: ConnectionSummary | null;
  toasts: ToastItem[];
  onDismissToast: (id: number) => void;
  onSelectNav: (id: NavModuleId) => void;
  onOpenPalette: () => void;
  onLockVault: () => void;
  onToggleAiDrawer: () => void;
  /** 主工作区内容（保险库门禁 / 加载态 / 各模块主容器 + AI 抽屉）。 */
  children: ReactNode;
  /** 顶层浮层（向导、新建连接弹窗、命令面板等）。 */
  overlays?: ReactNode;
}

/**
 * OxiHelm 桌面应用主外壳：220px 现代展开式工作空间侧边栏（或单行顶栏）+ 浮雕悬浮主视窗。
 */
export function AppShell({
  navLayout,
  activeNav,
  unlocked,
  aiDrawerOpen,
  appVersion,
  dbCount,
  serverCount,
  showProdBanner,
  selectedConn,
  toasts,
  onDismissToast,
  onSelectNav,
  onOpenPalette,
  onLockVault,
  onToggleAiDrawer,
  children,
  overlays,
}: AppShellProps) {
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-canvas text-slate-100">
      {navLayout === "top" && (
        <TopNav
          activeNav={activeNav}
          unlocked={unlocked}
          aiDrawerOpen={aiDrawerOpen}
          onSelectNav={onSelectNav}
          onOpenPalette={onOpenPalette}
          onLockVault={onLockVault}
          onToggleAiDrawer={onToggleAiDrawer}
        />
      )}

      {/* 纯浏览器预览模式极细静谧提示条 */}
      {!isTauriRuntime() && (
        <div className="flex h-6 shrink-0 items-center justify-center gap-1.5 border-b border-slate-800/70 bg-canvas/80 px-4 text-2xs text-slate-500">
          <Info className="h-3 w-3 shrink-0 text-slate-500" />
          <span>
            浏览器预览模式（内存模拟）· 运行{" "}
            <code className="font-mono text-slate-300">pnpm tauri:dev</code> 启用完整本地加密库
          </span>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {navLayout === "sidebar" && (
          <NavRail
            activeNav={activeNav}
            unlocked={unlocked}
            aiDrawerOpen={aiDrawerOpen}
            appVersion={appVersion}
            dbCount={dbCount}
            serverCount={serverCount}
            onSelectNav={onSelectNav}
            onOpenPalette={onOpenPalette}
            onLockVault={onLockVault}
            onToggleAiDrawer={onToggleAiDrawer}
          />
        )}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
          {/* 只读连接全局保护条：前端禁用写入口 + 服务端强制拦截 */}
          {selectedConn?.readOnly && (
            <div className="flex shrink-0 items-center justify-between border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-300">
              <div className="flex items-center gap-2 font-medium">
                <Shield className="h-3.5 w-3.5 shrink-0" />
                <span>
                  只读连接「{selectedConn.name}」已启用：表编辑、删行、Redis / Mongo 写入与
                  DDL 入口已在前端禁用，服务端仍会强制拦截全部写操作。
                </span>
              </div>
              <span className="shrink-0 font-mono text-2xs font-bold tracking-wide">
                READ ONLY
              </span>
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
              <span className="shrink-0 font-mono text-2xs font-bold tracking-wide">
                PROD GUARD ON
              </span>
            </div>
          )}

          {children}
        </div>
      </div>

      {overlays}

      <ToastStack
        items={toasts}
        offsetTopClass={navLayout === "top" ? "top-14" : "top-3.5"}
        onDismiss={onDismissToast}
      />
    </div>
  );
}
