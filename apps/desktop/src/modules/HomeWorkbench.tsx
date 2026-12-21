import { useEffect, useMemo, useRef, useState } from "react";
import {
  Database,
  Globe,
  HardDrive,
  Layers,
  Lock,
  Pencil,
  Plus,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { AiCopilotDrawer } from "../components/AiCopilotDrawer";
import type { ConnectionKind, ConnectionSummary } from "../types/oxihelm";

interface HomeWorkbenchProps {
  connections: ConnectionSummary[];
  selectedConnId: string | null;
  aiConfigTick: number;
  onSelectConnection: (id: string) => void;
  onOpenConnection: (conn: ConnectionSummary) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  onOpenAiSettings: () => void;
  onNotify: (msg: string) => void;
}

const KIND_STYLE: Record<
  ConnectionKind,
  { badge: string; bg: string; icon: typeof Database }
> = {
  mysql: { badge: "MySQL", bg: "#16A34A", icon: Database },
  postgres: { badge: "PG", bg: "#2563EB", icon: Database },
  sqlite: { badge: "SQLite", bg: "#0891B2", icon: HardDrive },
  redis: { badge: "Redis", bg: "#E11D48", icon: Layers },
  ssh: { badge: "SSH", bg: "#7C3AED", icon: Terminal },
  http_env: { badge: "HTTP", bg: "#0284C7", icon: Globe },
};

/**
 * 首页工作台：左侧可拖拽调宽的统一连接池 + 右侧极简 AI 智能助手主画布。
 */
export function HomeWorkbench({
  connections,
  selectedConnId,
  aiConfigTick,
  onSelectConnection,
  onOpenConnection,
  onOpenNewConnection,
  onEditConnection,
  onDeleteConnection,
  onOpenAiSettings,
  onNotify,
}: HomeWorkbenchProps) {
  const [query, setQuery] = useState("");
  const [sidebarWidth, setSidebarWidth] = useState(292);
  const dragRef = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const next = Math.min(440, Math.max(220, dragRef.current.w + (e.clientX - dragRef.current.x)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      dragRef.current = null;
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return connections;
    return connections.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q),
    );
  }, [connections, query]);

  const activeConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? null,
    [connections, selectedConnId],
  );

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左栏：我的连接聚合池 */}
      <aside
        style={{ width: sidebarWidth }}
        className="flex shrink-0 flex-col bg-panel"
      >
        <div className="flex h-12 shrink-0 items-center justify-between px-4">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold text-slate-100">我的连接</h2>
            <span className="rounded-full bg-elevated px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-400">
              {connections.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenNewConnection()}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建</span>
          </button>
        </div>

        <div className="px-3 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索名称、地址或类型"
              className="w-full rounded-lg border border-slate-800 bg-elevated/60 py-1.5 pl-8 pr-2.5 text-xs text-slate-100 outline-none transition focus:border-accent focus:bg-panel"
            />
          </div>
        </div>

        <div className="flex items-center justify-between px-4 py-1 text-[11px] text-slate-500">
          <span>双击进入对应工作台</span>
          {connections.length > 0 && (
            <span className="font-mono">{filtered.length} 项</span>
          )}
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto px-2.5 py-1.5">
          {filtered.length === 0 ? (
            <div className="mt-8 rounded-xl border border-dashed border-slate-800 bg-elevated/25 px-4 py-6 text-center text-xs leading-relaxed text-slate-500">
              {connections.length === 0 ? (
                <>点击右上角「新建」添加数据库、服务器或接口环境</>
              ) : (
                "未找到匹配的连接"
              )}
            </div>
          ) : (
            filtered.map((conn) => {
              const active = conn.id === selectedConnId;
              const style = KIND_STYLE[conn.kind] ?? KIND_STYLE.mysql;
              const Icon = style.icon;
              return (
                <div
                  key={conn.id}
                  onClick={() => onSelectConnection(conn.id)}
                  onDoubleClick={() => onOpenConnection(conn)}
                  className={`group flex cursor-pointer items-center justify-between rounded-xl border px-2.5 py-2 transition ${
                    active
                      ? "border-accent-border bg-accent-soft"
                      : "border-transparent hover:bg-elevated/70"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white"
                      style={{ backgroundColor: style.bg }}
                    >
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1 leading-tight">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-slate-100">
                          {conn.name}
                        </span>
                        {conn.env === "prod" && (
                          <span className="shrink-0 rounded bg-red-500/15 px-1 py-0.5 text-[9px] font-bold text-red-400">
                            PROD
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                        {conn.host}
                        {conn.port > 0 ? `:${conn.port}` : ""}
                      </div>
                    </div>
                  </div>

                  <div className="ml-2 mr-0.5 flex shrink-0 items-center gap-1">
                    <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-500 group-hover:hidden">
                      {style.badge}
                    </span>
                    <div className="hidden items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditConnection(conn);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                        title="编辑连接"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteConnection(conn);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                        title="删除连接"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 极简底部加密状态注脚（释放连接列表纵向空间） */}
        <div className="flex shrink-0 items-center gap-1.5 border-t border-slate-800 px-4 py-2 text-[11px] text-slate-500">
          <Lock className="h-3 w-3 shrink-0" />
          <span className="truncate">本地 AES-256-GCM 加密存储</span>
        </div>
      </aside>

      {/* 可拖拽调整连接栏宽度的分割线 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整连接栏宽度"
        title="拖动调整宽度"
        onMouseDown={(e) => {
          dragRef.current = { x: e.clientX, w: sidebarWidth };
          document.body.style.cursor = "col-resize";
        }}
        className="w-px shrink-0 cursor-col-resize bg-slate-800 transition hover:w-1 hover:bg-accent/50"
      />

      {/* 右栏：AI 智能助手主画布 */}
      <AiCopilotDrawer
        variant="page"
        connections={connections}
        activeConnection={activeConnection}
        aiConfigTick={aiConfigTick}
        activeModuleLabel="首页"
        onOpenSettings={onOpenAiSettings}
        onNotify={onNotify}
      />
    </div>
  );
}
