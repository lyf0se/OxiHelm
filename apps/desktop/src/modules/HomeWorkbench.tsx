import { useEffect, useMemo, useRef, useState } from "react";
import {
  Database,
  Lock,
  Pencil,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { AiCopilotDrawer } from "../components/AiCopilotDrawer";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import { startPanelResizeDrag } from "../lib/resizeDrag";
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

type KindFilter = "all" | "db" | "ssh" | "http";

const SERVER_KINDS: ConnectionKind[] = ["ssh", "ssh_tunnel", "rdp", "telnet", "serial"];

const KIND_STYLE: Record<
  ConnectionKind,
  { badge: string; bar: string; text: string }
> = {
  mysql: { badge: "MySQL", bar: "#00618A", text: "#00618A" },
  mariadb: { badge: "MariaDB", bar: "#003545", text: "#003545" },
  postgres: { badge: "PG", bar: "#336791", text: "#336791" },
  sqlite: { badge: "SQLite", bar: "#0284C7", text: "#0284C7" },
  redis: { badge: "Redis", bar: "#DC382D", text: "#DC382D" },
  mongodb: { badge: "MongoDB", bar: "#13AA52", text: "#13AA52" },
  sqlserver: { badge: "SQL Server", bar: "#CC2927", text: "#CC2927" },
  oracle: { badge: "Oracle", bar: "#F80000", text: "#F80000" },
  ssh: { badge: "SSH", bar: "#7C3AED", text: "#7C3AED" },
  ssh_tunnel: { badge: "SSH 隧道", bar: "#0D9488", text: "#0D9488" },
  rdp: { badge: "RDP", bar: "#2563EB", text: "#2563EB" },
  telnet: { badge: "Telnet", bar: "#D97706", text: "#D97706" },
  serial: { badge: "串口", bar: "#6366F1", text: "#6366F1" },
  http_env: { badge: "HTTP", bar: "#0284C7", text: "#0284C7" },
};

/**
 * 首页工作台：顶部 Bento 精工概览条 + 下方非对称双栏（可调宽连接指挥池 + AI 助手画布）。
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
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [sidebarWidth, setSidebarWidth] = useState(340);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const dbCount = useMemo(
    () => connections.filter((c) => !SERVER_KINDS.includes(c.kind) && c.kind !== "http_env").length,
    [connections],
  );
  const sshCount = useMemo(
    () => connections.filter((c) => SERVER_KINDS.includes(c.kind)).length,
    [connections],
  );
  const prodCount = useMemo(() => connections.filter((c) => c.env === "prod").length, [connections]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return connections.filter((c) => {
      if (kindFilter === "db" && (SERVER_KINDS.includes(c.kind) || c.kind === "http_env")) {
        return false;
      }
      if (kindFilter === "ssh" && !SERVER_KINDS.includes(c.kind)) return false;
      if (kindFilter === "http" && c.kind !== "http_env") return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q)
      );
    });
  }, [connections, kindFilter, query]);

  const activeConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? null,
    [connections, selectedConnId],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部 Bento 指挥概览条（左侧细色条层级，告别多余框套框） */}
      <div className="grid shrink-0 grid-cols-2 gap-3 border-b border-slate-800 bg-canvas/55 px-4 py-3 lg:grid-cols-4">
        <div className="flex items-center gap-3 rounded-xl bg-panel px-3.5 py-2.5 shadow-2xs ring-1 ring-slate-800/80">
          <span className="h-7 w-[3px] shrink-0 rounded-full bg-accent" />
          <div className="min-w-0">
            <div className="text-[11px] text-slate-500">已加密连接</div>
            <div className="text-lg font-bold leading-tight tabular-nums text-slate-100">
              {connections.length}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 rounded-xl bg-panel px-3.5 py-2.5 shadow-2xs ring-1 ring-slate-800/80">
          <span className="h-7 w-[3px] shrink-0 rounded-full bg-sky-500" />
          <div className="min-w-0">
            <div className="text-[11px] text-slate-500">数据节点 / 主机</div>
            <div className="flex items-center gap-2 text-sm font-semibold tabular-nums text-slate-100">
              <span className="inline-flex items-center gap-1">
                <Database className="h-3.5 w-3.5 text-sky-500" />
                {dbCount}
              </span>
              <span className="text-slate-600">/</span>
              <span className="inline-flex items-center gap-1">
                <Server className="h-3.5 w-3.5 text-violet-500" />
                {sshCount}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 rounded-xl bg-panel px-3.5 py-2.5 shadow-2xs ring-1 ring-slate-800/80">
          <span className="h-7 w-[3px] shrink-0 rounded-full bg-emerald-500" />
          <div className="min-w-0">
            <div className="text-[11px] text-slate-500">本地保险库</div>
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate font-mono">
                AES-256-GCM{prodCount > 0 ? ` · ${prodCount} 生产` : ""}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-xl bg-panel px-3.5 py-2.5 shadow-2xs ring-1 ring-slate-800/80">
          <div className="min-w-0">
            <div className="text-[11px] text-slate-500">快捷入口</div>
            <div className="truncate text-xs font-medium text-slate-300">添加数据库或 SSH 主机</div>
          </div>
          <button
            type="button"
            onClick={() => onOpenNewConnection()}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建</span>
          </button>
        </div>
      </div>

      {/* 下方非对称双栏：连接指挥池 + AI 智能助手主画布 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          ref={sidebarAsideRef}
          style={{ width: sidebarWidth }}
          className="flex shrink-0 flex-col bg-canvas/45"
        >
          <div className="flex shrink-0 items-center justify-between px-4 pt-3 pb-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-slate-100">我的连接</h2>
              <span className="rounded-md bg-panel px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-slate-500 ring-1 ring-slate-800/80">
                {filtered.length}
              </span>
            </div>
            <span className="text-[11px] text-slate-500">双击进入工作台</span>
          </div>

          <div className="space-y-2 px-3 pb-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索名称、地址或类型"
                className="w-full rounded-lg border border-slate-800 bg-panel py-1.5 pl-8 pr-2.5 text-xs text-slate-100 outline-none transition focus:border-accent"
              />
            </div>

            <div className="flex items-center gap-1 rounded-lg bg-elevated/80 p-0.5 text-[11px]">
              {(
                [
                  ["all", "全部"],
                  ["db", "数据库"],
                  ["ssh", "SSH"],
                  ["http", "HTTP"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setKindFilter(id)}
                  className={`flex-1 rounded-md py-1 font-medium transition ${
                    kindFilter === id
                      ? "bg-panel font-semibold text-accent shadow-2xs"
                      : "text-slate-500 hover:text-slate-100"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 space-y-1.5 overflow-y-auto px-3 pb-3">
            {filtered.length === 0 ? (
              <div className="mt-6 rounded-xl border border-dashed border-slate-700/80 bg-panel/70 px-4 py-8 text-center text-xs leading-relaxed text-slate-500">
                {connections.length === 0
                  ? "点击上方「新建」添加数据库、服务器或接口环境"
                  : "当前筛选条件下未找到匹配连接"}
              </div>
            ) : (
              filtered.map((conn) => {
                const active = conn.id === selectedConnId;
                const style = KIND_STYLE[conn.kind] ?? KIND_STYLE.mysql;
                return (
                  <div
                    key={conn.id}
                    onClick={() => onSelectConnection(conn.id)}
                    onDoubleClick={() => onOpenConnection(conn)}
                    className={`group relative flex cursor-pointer items-center justify-between overflow-hidden rounded-xl border bg-panel py-2.5 pl-3.5 pr-2.5 transition ${
                      active
                        ? "border-accent-border bg-accent-soft/45 shadow-2xs"
                        : "border-slate-800/80 hover:border-slate-700"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full"
                      style={{ backgroundColor: conn.color || style.bar }}
                    />
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <ConnectionBrandIcon kind={conn.kind} size="sm" accentColor={conn.color} />
                      <div className="min-w-0 flex-1 leading-tight">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-slate-100">
                            {conn.name}
                          </span>
                          {conn.env === "prod" && (
                            <span className="shrink-0 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-bold text-red-500">
                              PROD
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center gap-2 truncate font-mono text-xs text-slate-500">
                          <span className="font-semibold" style={{ color: style.text }}>
                            {style.badge}
                          </span>
                          <span className="truncate">
                            {conn.host}
                            {conn.port > 0 ? `:${conn.port}` : ""}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="ml-2 hidden shrink-0 items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditConnection(conn);
                        }}
                        className="rounded-md p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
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
                        className="rounded-md p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-500"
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

          <div className="flex shrink-0 items-center gap-1.5 border-t border-slate-800/80 px-4 py-2 text-[11px] text-slate-500">
            <Lock className="h-3 w-3 shrink-0" />
            <span className="truncate">凭证经 Argon2id + AES-256-GCM 离线加密</span>
          </div>
        </aside>

        {/* 可拖拽调整连接栏宽度的分割线 */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整连接栏宽度"
          title="拖动调整宽度"
          onMouseDown={(e) => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = startPanelResizeDrag({
              event: e,
              axis: "x",
              startSize: sidebarWidth,
              min: 250,
              max: 480,
              targetEl: sidebarAsideRef.current,
              onCommit: setSidebarWidth,
            });
          }}
          className="relative w-px shrink-0 cursor-col-resize bg-slate-800 before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-y-0 after:-left-px after:z-10 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
        />

        {/* 右栏：AI 智能助手主画布 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-panel">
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
      </div>
    </div>
  );
}
