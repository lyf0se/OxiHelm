import { useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Database,
  Globe,
  Lock,
  Pencil,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import { CONNECTION_KIND_META, SERVER_CONNECTION_KINDS } from "../app/navConfig";
import { AiCopilotDrawer } from "../components/AiCopilotDrawer";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  ResizeHandle,
  SearchInput,
  SegmentedControl,
  cn,
} from "../components/ui";
import type { ConnectionKind, ConnectionSummary } from "../types/oxihelm";

interface HomeWorkbenchProps {
  connections: ConnectionSummary[];
  selectedConnId: string | null;
  aiConfigTick: number;
  onSelectConnection: (id: string | null) => void;
  onOpenConnection: (conn: ConnectionSummary) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  onOpenAiSettings: () => void;
  onNotify: (msg: string) => void;
}

type KindFilter = "all" | "db" | "ssh" | "http";
type ConnectionGroupKey = "db" | "server" | "http";

const FILTER_OPTIONS: ReadonlyArray<{ value: KindFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "db", label: "数据库" },
  { value: "ssh", label: "SSH" },
  { value: "http", label: "HTTP" },
];

const GROUP_META: Record<ConnectionGroupKey, { label: string; icon: typeof Database }> = {
  db: { label: "数据库", icon: Database },
  server: { label: "服务器", icon: Server },
  http: { label: "HTTP 环境", icon: Globe },
};

const QUICK_START_KINDS: Array<{ kind: ConnectionKind; label: string; desc: string }> = [
  { kind: "mysql", label: "新建 MySQL", desc: "关系型数据库" },
  { kind: "postgres", label: "新建 PostgreSQL", desc: "多库 Schema 管理" },
  { kind: "redis", label: "新建 Redis", desc: "键值缓存树浏览" },
  { kind: "ssh", label: "新建 SSH 主机", desc: "终端与 SFTP 运维" },
];

/**
 * 首页工作台：左侧极简无框连接池 + 右侧浑然一体的沉浸式 AI 智能助手主画布（单一视觉焦点，彻底去除上下切割与卡片堆砌）。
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
  const [sidebarWidth, setSidebarWidth] = useState(284);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return connections.filter((c) => {
      if (kindFilter === "db" && (SERVER_CONNECTION_KINDS.includes(c.kind) || c.kind === "http_env")) {
        return false;
      }
      if (kindFilter === "ssh" && !SERVER_CONNECTION_KINDS.includes(c.kind)) return false;
      if (kindFilter === "http" && c.kind !== "http_env") return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q)
      );
    });
  }, [connections, kindFilter, query]);

  const grouped = useMemo(() => {
    const buckets: Record<ConnectionGroupKey, ConnectionSummary[]> = {
      db: [],
      server: [],
      http: [],
    };
    for (const conn of filtered) {
      const group = CONNECTION_KIND_META[conn.kind]?.group ?? "db";
      buckets[group].push(conn);
    }
    const order: ConnectionGroupKey[] = ["db", "server", "http"];
    return order
      .map((key) => ({ key, items: buckets[key] }))
      .filter((entry) => entry.items.length > 0);
  }, [filtered]);

  const activeConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? null,
    [connections, selectedConnId],
  );

  const showGroupHeaders = kindFilter === "all" && grouped.length > 1;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-panel">
      {/* 左侧轻盈连接池（丝绸浅灰 / 深石墨双色调对比，零多余边框嵌套） */}
      <aside
        ref={sidebarAsideRef}
        style={{ width: sidebarWidth }}
        className="flex shrink-0 flex-col bg-canvas/75"
      >
        <div className="flex shrink-0 items-center justify-between px-3.5 pt-3.5 pb-2.5">
          <div className="flex items-center gap-2">
            <h2 className="text-ui-sm font-semibold tracking-tight text-slate-100">我的连接</h2>
            <span className="font-mono text-2xs tabular-nums text-slate-500">
              {filtered.length}
            </span>
          </div>
          <Button
            variant="primary"
            size="xs"
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => onOpenNewConnection()}
          >
            新建
          </Button>
        </div>

        <div className="space-y-2 px-3 pb-3">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索名称、地址或类型"
          />
          <SegmentedControl
            options={FILTER_OPTIONS}
            value={kindFilter}
            onChange={setKindFilter}
            size="xs"
            fullWidth
            ariaLabel="按类型筛选连接"
          />
        </div>

        <div className="flex-1 overflow-y-auto px-2 pb-3">
          {connections.length === 0 ? (
            <div className="pt-2">
              <div className="px-2 pb-1.5 text-2xs font-medium text-slate-500">
                快速新建连接
              </div>
              <div className="space-y-0.5">
                {QUICK_START_KINDS.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    onClick={() => onOpenNewConnection(item.kind)}
                    className="group flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors duration-150 hover:bg-panel/90"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ConnectionBrandIcon kind={item.kind} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-200 group-hover:text-slate-100">
                          {item.label}
                        </div>
                        <div className="truncate text-2xs text-slate-500">{item.desc}</div>
                      </div>
                    </div>
                    <Plus className="h-3.5 w-3.5 shrink-0 text-slate-500 opacity-60 transition-opacity group-hover:text-accent group-hover:opacity-100" />
                  </button>
                ))}
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <EmptyState
              compact
              title="未找到匹配连接"
              description="尝试清空搜索词或切换类型。"
              action={
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setQuery("");
                    setKindFilter("all");
                  }}
                >
                  重置筛选
                </Button>
              }
              className="mt-4"
            />
          ) : (
            <div className="space-y-3 pt-1">
              {grouped.map(({ key, items }) => {
                const GroupIcon = GROUP_META[key].icon;
                return (
                  <section key={key} className="space-y-0.5">
                    {showGroupHeaders && (
                      <div className="flex items-center justify-between px-2 pb-1 text-2xs font-medium text-slate-500">
                        <span className="inline-flex items-center gap-1.5">
                          <GroupIcon className="h-3 w-3" />
                          <span>{GROUP_META[key].label}</span>
                        </span>
                        <span className="font-mono tabular-nums">{items.length}</span>
                      </div>
                    )}

                    {items.map((conn) => {
                      const active = conn.id === selectedConnId;
                      const style =
                        CONNECTION_KIND_META[conn.kind] ?? CONNECTION_KIND_META.mysql;
                      return (
                        <div
                          key={conn.id}
                          onClick={() => onSelectConnection(conn.id)}
                          onDoubleClick={() => onOpenConnection(conn)}
                          className={cn(
                            "group relative flex cursor-pointer items-center justify-between overflow-hidden rounded-xl py-2 pl-3 pr-2 transition-colors duration-150",
                            active
                              ? "bg-panel shadow-2xs ring-1 ring-accent-border/80"
                              : "hover:bg-panel/75",
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full"
                            style={{ backgroundColor: conn.color || style.bar }}
                          />
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <ConnectionBrandIcon
                              kind={conn.kind}
                              size="sm"
                              accentColor={conn.color}
                            />
                            <div className="min-w-0 flex-1 leading-tight">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-ui-sm font-medium text-slate-100">
                                  {conn.name}
                                </span>
                                {conn.env === "prod" && <Badge tone="danger">PROD</Badge>}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-2xs text-slate-500">
                                <span
                                  className="shrink-0 font-semibold"
                                  style={{ color: style.text }}
                                >
                                  {style.badge}
                                </span>
                                <span className="truncate">
                                  {conn.host}
                                  {conn.port > 0 ? `:${conn.port}` : ""}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover:flex">
                            <IconButton
                              size="xs"
                              aria-label={`编辑连接 ${conn.name}`}
                              title="编辑连接"
                              onClick={(e) => {
                                e.stopPropagation();
                                onEditConnection(conn);
                              }}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </IconButton>
                            <IconButton
                              size="xs"
                              variant="danger"
                              aria-label={`删除连接 ${conn.name}`}
                              title="删除连接"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteConnection(conn);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </IconButton>
                          </div>
                        </div>
                      );
                    })}
                  </section>
                );
              })}
            </div>
          )}
        </div>

        {/* 选中连接紧凑快捷条 */}
        {activeConnection && (
          <div className="shrink-0 border-t border-slate-800/80 bg-panel/85 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-slate-100">
                    {activeConnection.name}
                  </span>
                  {activeConnection.env === "prod" && <Badge tone="danger">PROD</Badge>}
                </div>
                <div className="mt-0.5 truncate font-mono text-2xs text-slate-500">
                  {(CONNECTION_KIND_META[activeConnection.kind] ?? CONNECTION_KIND_META.mysql).badge}{" "}
                  · {activeConnection.host}
                  {activeConnection.port > 0 ? `:${activeConnection.port}` : ""}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="soft"
                  size="xs"
                  icon={<ArrowUpRight className="h-3 w-3" />}
                  onClick={() => onOpenConnection(activeConnection)}
                >
                  打开
                </Button>
                <IconButton
                  size="xs"
                  variant="subtle"
                  aria-label="编辑当前选中连接"
                  title="编辑连接"
                  onClick={() => onEditConnection(activeConnection)}
                >
                  <Pencil className="h-3 w-3" />
                </IconButton>
              </div>
            </div>
          </div>
        )}

        <div className="flex shrink-0 items-center justify-between border-t border-slate-800/70 px-3.5 py-2 text-2xs text-slate-500">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <Lock className="h-3 w-3 shrink-0" />
            <span className="truncate">Argon2id + AES-256-GCM</span>
          </span>
          <span className="shrink-0">双击打开</span>
        </div>
      </aside>

      <ResizeHandle
        axis="x"
        size={sidebarWidth}
        min={248}
        max={420}
        targetRef={sidebarAsideRef}
        onCommit={setSidebarWidth}
        ariaLabel="调整连接栏宽度"
      />

      {/* 右栏：单一主角——浑然一体的沉浸式 AI 智能助手主画布 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-panel">
        <AiCopilotDrawer
          variant="page"
          connections={connections}
          activeConnection={activeConnection}
          onSelectConnection={onSelectConnection}
          onOpenNewConnection={() => onOpenNewConnection()}
          aiConfigTick={aiConfigTick}
          activeModuleLabel="首页"
          onOpenSettings={onOpenAiSettings}
          onNotify={onNotify}
        />
      </div>
    </div>
  );
}
