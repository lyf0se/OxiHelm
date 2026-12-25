import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CornerDownLeft,
  Lock,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Sun,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import { Badge, Kbd, cn } from "../components/ui";
import type { NavLayout, ThemeAppearanceMode } from "../lib/theme";
import type { ConnectionSummary, NavModuleId } from "../types/oxihelm";
import { CONNECTION_KIND_META, NAV_ITEMS } from "./navConfig";

interface PaletteActionItem {
  id: string;
  group: "modules" | "connections" | "actions";
  label: string;
  searchText: string;
  subtitle?: string;
  badge?: ReactNode;
  icon: ReactNode;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  unlocked: boolean;
  connections: ConnectionSummary[];
  appearanceMode: ThemeAppearanceMode;
  navLayout: NavLayout;
  onClose: () => void;
  onSelectNav: (id: NavModuleId) => void;
  onOpenConnection: (conn: ConnectionSummary) => void;
  onNewConnection: () => void;
  onToggleAppearance: () => void;
  onToggleNavLayout: () => void;
  onLockVault: () => void;
}

const GROUP_LABELS: Record<PaletteActionItem["group"], string> = {
  modules: "工作台模块",
  connections: "已加密连接",
  actions: "快捷操作",
};

/**
 * 键盘优先全局命令面板 (Ctrl+K)：分三组展示模块、连接与快捷动作，支持 ↑/↓ 选择与 Enter 执行。
 */
export function CommandPalette({
  open,
  unlocked,
  connections,
  appearanceMode,
  navLayout,
  onClose,
  onSelectNav,
  onOpenConnection,
  onNewConnection,
  onToggleAppearance,
  onToggleNavLayout,
  onLockVault,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const items = useMemo<PaletteActionItem[]>(() => {
    const q = query.trim().toLowerCase();
    const all: PaletteActionItem[] = [];

    for (const item of NAV_ITEMS) {
      const Icon = item.icon;
      all.push({
        id: `nav-${item.id}`,
        group: "modules",
        label: `切换到「${item.label}」模块`,
        searchText: `${item.label} ${item.id} ${item.shortDesc}`.toLowerCase(),
        subtitle: item.shortDesc,
        icon: <Icon className="h-4 w-4 text-accent" />,
        onSelect: () => {
          onSelectNav(item.id);
          onClose();
        },
      });
    }

    if (unlocked) {
      for (const conn of connections) {
        const meta = CONNECTION_KIND_META[conn.kind] ?? CONNECTION_KIND_META.mysql;
        all.push({
          id: `conn-${conn.id}`,
          group: "connections",
          label: `打开连接：${conn.name}`,
          searchText: `${conn.name} ${conn.host} ${conn.kind} ${meta.badge}`.toLowerCase(),
          subtitle: `${meta.badge} · ${conn.host}${conn.port > 0 ? `:${conn.port}` : ""}`,
          badge: conn.env === "prod" ? <Badge tone="danger">PROD</Badge> : undefined,
          icon: <ConnectionBrandIcon kind={conn.kind} size="sm" accentColor={conn.color} />,
          onSelect: () => {
            onOpenConnection(conn);
            onClose();
          },
        });
      }

      all.push(
        {
          id: "act-new-conn",
          group: "actions",
          label: "新建加密连接",
          searchText: "新建连接 添加数据库 ssh redis mysql postgres",
          subtitle: "打开连接向导（支持 URI 导入）",
          icon: <Plus className="h-4 w-4 text-accent" />,
          onSelect: () => {
            onClose();
            onNewConnection();
          },
        },
        {
          id: "act-toggle-theme",
          group: "actions",
          label: appearanceMode === "dark" ? "切换为亮色外观" : "切换为暗色外观",
          searchText: "切换 主题 暗色 亮色 深色 浅色 theme dark light",
          subtitle: "即时切换工作台明暗主题",
          icon:
            appearanceMode === "dark" ? (
              <Sun className="h-4 w-4 text-amber-400" />
            ) : (
              <Moon className="h-4 w-4 text-sky-400" />
            ),
          onSelect: () => {
            onToggleAppearance();
            onClose();
          },
        },
        {
          id: "act-toggle-layout",
          group: "actions",
          label: navLayout === "sidebar" ? "切换为顶部导航布局" : "切换为侧边导航布局",
          searchText: "导航 布局 侧边 顶部 layout sidebar top",
          subtitle: "调整主导航位置",
          icon: <PanelLeft className="h-4 w-4 text-slate-400" />,
          onSelect: () => {
            onToggleNavLayout();
            onClose();
          },
        },
        {
          id: "act-lock",
          group: "actions",
          label: "立即锁定保险库",
          searchText: "锁定 保险库 擦除密钥 lock vault",
          subtitle: "擦除内存会话密钥并返回门禁",
          icon: <Lock className="h-4 w-4 text-amber-400" />,
          onSelect: () => {
            onClose();
            onLockVault();
          },
        },
      );
    }

    if (!q) return all;
    return all.filter(
      (item) => item.label.toLowerCase().includes(q) || item.searchText.includes(q),
    );
  }, [
    query,
    unlocked,
    connections,
    appearanceMode,
    navLayout,
    onSelectNav,
    onOpenConnection,
    onNewConnection,
    onToggleAppearance,
    onToggleNavLayout,
    onLockVault,
    onClose,
  ]);

  useEffect(() => {
    setActiveIndex((idx) => (items.length === 0 ? 0 : Math.min(idx, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIndex}"]`);
    if (typeof activeEl?.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open]);

  if (!open) return null;

  // 按组顺序切片，保留全局索引以便键盘上下连续遍历
  const groups: Array<{ group: PaletteActionItem["group"]; entries: Array<{ item: PaletteActionItem; index: number }> }> = [];
  const groupOrder: PaletteActionItem["group"][] = ["modules", "connections", "actions"];
  for (const g of groupOrder) {
    const entries: Array<{ item: PaletteActionItem; index: number }> = [];
    items.forEach((item, index) => {
      if (item.group === g) entries.push({ item, index });
    });
    if (entries.length > 0) groups.push({ group: g, entries });
  }

  return (
    <ModalBackdrop
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-20 backdrop-blur-[2px]"
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-label="全局命令面板"
        className="oxi-shadow-popover w-full max-w-xl overflow-hidden rounded-2xl border border-slate-800 bg-surface"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (items.length > 0) setActiveIndex((i) => (i + 1) % items.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (items.length > 0) setActiveIndex((i) => (i - 1 + items.length) % items.length);
          } else if (e.key === "Enter") {
            const target = items[activeIndex];
            if (target) {
              e.preventDefault();
              target.onSelect();
            }
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      >
        {/* 顶部搜索栏 */}
        <div className="flex items-center gap-2.5 border-b border-slate-800 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-slate-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="输入模块名或连接名快速跳转..."
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 outline-none"
            autoFocus
          />
          <Kbd>Esc</Kbd>
        </div>

        {/* 分组结果列表 */}
        <div ref={listRef} className="max-h-80 overflow-y-auto p-2">
          {groups.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              未找到匹配的模块、连接或命令
            </div>
          ) : (
            <div className="space-y-2.5">
              {groups.map(({ group, entries }) => (
                <div key={group}>
                  <div className="px-2.5 pb-1 text-2xs font-medium text-slate-500">
                    {GROUP_LABELS[group]}
                  </div>
                  <div className="space-y-0.5">
                    {entries.map(({ item, index }) => {
                      const active = index === activeIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-palette-idx={index}
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={item.onSelect}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors duration-100",
                            active
                              ? "bg-accent-soft/80 text-slate-100"
                              : "text-slate-200 hover:bg-elevated/70",
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                              {item.icon}
                            </span>
                            <span className="truncate text-ui-sm font-medium">{item.label}</span>
                            {item.badge}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {item.subtitle && (
                              <span className="max-w-[200px] truncate font-mono text-2xs text-slate-500">
                                {item.subtitle}
                              </span>
                            )}
                            {active && <CornerDownLeft className="h-3.5 w-3.5 text-accent" />}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 底部快捷键说明 */}
        <div className="flex items-center justify-between border-t border-slate-800 bg-canvas/55 px-4 py-2 text-2xs text-slate-500">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              <span>选择</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Enter</Kbd>
              <span>执行</span>
            </span>
          </div>
          <span className="tabular-nums">{items.length} 项结果</span>
        </div>
      </div>
    </ModalBackdrop>
  );
}
