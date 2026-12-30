import { useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Globe,
  History,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Play,
  Plus,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  buildRelevantSchemaPrompt,
  extractAtTableMentions,
  flattenSchemaTables,
} from "../lib/aiSchemaContext";
import { oxiBridge } from "../lib/bridge";
import { createImeGate } from "../lib/ime";
import { startPanelResizeDrag } from "../lib/resizeDrag";
import {
  DB_PREFS_CHANGE_EVENT,
  loadDbPreferences,
  type DbPreferences,
} from "../lib/theme";
import type {
  ActionDomain,
  AiChatMessage,
  AiConfigView,
  AiSuggestedAction,
  ConnectionSummary,
  DbSchemaTree,
  DbTableStructure,
  EnvironmentTag,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { RiskConfirmModal } from "./RiskConfirmModal";

interface AiCopilotDrawerProps {
  connections: ConnectionSummary[];
  activeConnection: ConnectionSummary | null;
  /** 在 AI 助手底部直接切换或取消绑定当前数据源。 */
  onSelectConnection?: (id: string | null) => void;
  /** 空连接池时支持直接唤起新建连接弹窗。 */
  onOpenNewConnection?: () => void;
  aiConfigTick?: number;
  /** 渲染形态：page 为首页右栏主画布，drawer 为右侧停靠可拖拽调宽抽屉。 */
  variant?: "drawer" | "page";
  /** 当前所在模块名称，用于在空态显示上下文域指示。 */
  activeModuleLabel?: string;
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
  onClose?: () => void;
}

interface ChatTurn extends AiChatMessage {
  id?: string;
  model?: string;
  elapsedMs?: number;
  reasoning?: string;
  streaming?: boolean;
  stopped?: boolean;
  actions?: AiSuggestedAction[];
}

interface SavedChatSession {
  id: string;
  title: string;
  updatedAt: number;
  turns: ChatTurn[];
}

const AI_SESSIONS_STORAGE_KEY = "oxihelm.aiSessions";

function loadSavedSessions(): SavedChatSession[] {
  try {
    const raw = window.localStorage.getItem(AI_SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedChatSession[];
    return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
  } catch {
    return [];
  }
}

function persistSessions(sessions: SavedChatSession[]): void {
  try {
    window.localStorage.setItem(AI_SESSIONS_STORAGE_KEY, JSON.stringify(sessions.slice(0, 20)));
  } catch {
    // 忽略受限存储环境
  }
}

const DEMO_SAMPLES: {
  label: string;
  domain: ActionDomain;
  env: EnvironmentTag;
  command: string;
}[] = [
  {
    label: "L0 只读 SQL",
    domain: "sql",
    env: "prod",
    command: "SELECT id, username, status FROM users WHERE username = 'mars' LIMIT 20;",
  },
  {
    label: "L1 开发库更新",
    domain: "sql",
    env: "dev",
    command: "UPDATE users SET status = 1 WHERE id = 10086;",
  },
  {
    label: "L2 无 WHERE 删表",
    domain: "sql",
    env: "dev",
    command: "DELETE FROM wallet_transaction;",
  },
  {
    label: "L2 生产库更新",
    domain: "sql",
    env: "prod",
    command: "UPDATE orders SET paid = 1 WHERE order_no = 'ORD-2026';",
  },
  {
    label: "L0 运维巡检",
    domain: "shell",
    env: "prod",
    command: "df -h && docker ps | head -n 20",
  },
  {
    label: "L2 高危删目录",
    domain: "shell",
    env: "dev",
    command: "rm -rf /var/log/nginx",
  },
];

const HERO_CARDS = [
  {
    title: "编写 SQL",
    desc: "把需求转成安全查询语句",
    prompt: "帮我写一条安全的 SQL 查询最近 20 条记录",
    icon: Code2,
    iconBg: "bg-accent-soft text-accent",
  },
  {
    title: "运维排错",
    desc: "解释命令参数并检查主机状态",
    prompt: "检查服务器磁盘、内存与运行中的服务",
    icon: Terminal,
    iconBg: "bg-purple-500/10 text-purple-400",
  },
  {
    title: "健康检查",
    desc: "排查报错原因与缓存健康状态",
    prompt: "找出 Redis 中常用的健康检查只读命令",
    icon: Activity,
    iconBg: "bg-amber-500/10 text-amber-400",
  },
];

function riskBadgeClass(level: RiskAssessment["level"]): string {
  if (level === "l2_destructive") return "bg-red-500/10 text-red-400 border-red-500/30";
  if (level === "l1_write_change") return "bg-amber-500/10 text-amber-400 border-amber-500/30";
  return "bg-accent-soft text-accent border-accent-border";
}

function getCompatibleConnections(
  domain: ActionDomain,
  connections: ConnectionSummary[],
): ConnectionSummary[] {
  if (domain === "sql") {
    return connections.filter(
      (c) =>
        c.kind === "mysql" ||
        c.kind === "mariadb" ||
        c.kind === "postgres" ||
        c.kind === "sqlite",
    );
  }
  if (domain === "redis") {
    return connections.filter((c) => c.kind === "redis");
  }
  if (domain === "shell") {
    return connections.filter((c) => c.kind === "ssh");
  }
  return [];
}

function domainDisplayName(domain: ActionDomain): string {
  if (domain === "sql") return "数据库";
  if (domain === "redis") return "Redis";
  if (domain === "shell") return "SSH 服务器";
  return "HTTP";
}

function connectionEnvLabel(env: EnvironmentTag): { text: string; cls: string } {
  if (env === "prod") return { text: "生产", cls: "bg-red-500/12 text-red-500 border-red-500/25" };
  if (env === "staging") {
    return { text: "预发", cls: "bg-amber-500/12 text-amber-500 border-amber-500/25" };
  }
  if (env === "test") {
    return { text: "测试", cls: "bg-sky-500/12 text-sky-500 border-sky-500/25" };
  }
  return { text: "开发", cls: "bg-elevated text-slate-400 border-slate-700/70" };
}

function renderConnectionKindIcon(kind: ConnectionSummary["kind"]) {
  if (
    kind === "ssh" ||
    kind === "ssh_tunnel" ||
    kind === "rdp" ||
    kind === "telnet" ||
    kind === "serial"
  ) {
    return <Server className="h-3.5 w-3.5 shrink-0" />;
  }
  if (kind === "http_env") {
    return <Globe className="h-3.5 w-3.5 shrink-0" />;
  }
  return <Database className="h-3.5 w-3.5 shrink-0" />;
}

interface ActionInlineResult {
  ok: boolean;
  targetName: string;
  output: string;
  elapsedMs?: number;
}

/**
 * AI 安全助手组件：同时支持首页全宽主画布（variant="page"）与右侧可拖拽调宽停靠抽屉（variant="drawer"）。
 * 内置 BYOK 真实对话闭环（所有建议操作强制经 Rust 三级风控确认）与离线风控演练台。
 */
export function AiCopilotDrawer({
  connections,
  activeConnection,
  onSelectConnection,
  onOpenNewConnection,
  aiConfigTick = 0,
  variant = "drawer",
  activeModuleLabel = "首页",
  onOpenSettings,
  onNotify,
  onClose,
}: AiCopilotDrawerProps) {
  const isPage = variant === "page";
  const [mode, setMode] = useState<"chat" | "sandbox">("chat");
  const [aiConfig, setAiConfig] = useState<AiConfigView | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [dbPrefs, setDbPrefs] = useState<DbPreferences>(() => loadDbPreferences());
  const imeGateRef = useRef(createImeGate(180));
  const [schemaTreeByConn, setSchemaTreeByConn] = useState<Record<string, DbSchemaTree>>({});
  const schemaStructCacheRef = useRef<Record<string, DbTableStructure>>({});

  // 数据源快速选择弹层状态（优先联动外部 onSelectConnection；未传回调时本地兜底）
  const [connPickerOpen, setConnPickerOpen] = useState(false);
  const [connPickerQuery, setConnPickerQuery] = useState("");
  const [localConnOverride, setLocalConnOverride] = useState<{
    active: boolean;
    id: string | null;
  }>({ active: false, id: null });
  const connPickerContainerRef = useRef<HTMLDivElement | null>(null);

  const effectiveConnection =
    onSelectConnection || !localConnOverride.active
      ? activeConnection
      : connections.find((c) => c.id === localConnOverride.id) ?? null;

  const handlePickConnection = (id: string | null) => {
    if (onSelectConnection) {
      onSelectConnection(id);
    } else {
      setLocalConnOverride({ active: true, id });
    }
    setConnPickerOpen(false);
    setConnPickerQuery("");
  };

  useEffect(() => {
    if (!connPickerOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        connPickerContainerRef.current &&
        !connPickerContainerRef.current.contains(e.target as Node)
      ) {
        setConnPickerOpen(false);
        setConnPickerQuery("");
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConnPickerOpen(false);
        setConnPickerQuery("");
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [connPickerOpen]);

  const isActiveSqlConn = Boolean(
    effectiveConnection &&
      (effectiveConnection.kind === "mysql" ||
        effectiveConnection.kind === "mariadb" ||
        effectiveConnection.kind === "postgres" ||
        effectiveConnection.kind === "sqlite"),
  );

  /** 按需懒加载当前关系型数据库的对象树（仅在用户输入 `@` 或发起 AI 对话时触发，绝不静默建连）。 */
  const ensureSchemaTree = async (conn: ConnectionSummary): Promise<DbSchemaTree | null> => {
    const cached = schemaTreeByConn[conn.id];
    if (cached) return cached;
    try {
      const tree = await oxiBridge.dbSchemaTree(conn.id);
      if (tree) {
        let hydrated = tree;
        const hasLoadedTables = tree.databases.some((d) => d.tables.length > 0);
        if (!hasLoadedTables) {
          // PostgreSQL 等多库引擎下若默认库为空，按需补充加载前 4 个非系统用户库表清单，确保 `@表名` 补全即开即用
          const systemDbs = new Set([
            "postgres",
            "template0",
            "template1",
            "information_schema",
            "pg_catalog",
            "mysql",
            "performance_schema",
            "sys",
          ]);
          const pendingUserDbs = tree.databases
            .filter(
              (d) =>
                d.tables.length === 0 &&
                !systemDbs.has(d.name.toLowerCase()) &&
                d.name !== conn.database,
            )
            .slice(0, 4);
          if (pendingUserDbs.length > 0) {
            const loadedPairs = await Promise.all(
              pendingUserDbs.map(async (db) => {
                try {
                  const tables = await oxiBridge.dbListDatabaseTables(conn.id, db.name);
                  return [db.name, tables] as const;
                } catch {
                  return [db.name, null] as const;
                }
              }),
            );
            const tableMap = new Map(
              loadedPairs.filter((p): p is readonly [string, NonNullable<(typeof p)[1]>] =>
                Array.isArray(p[1]),
              ),
            );
            if (tableMap.size > 0) {
              hydrated = {
                ...tree,
                databases: tree.databases.map((db) => {
                  const extra = tableMap.get(db.name);
                  return extra ? { ...db, tables: extra } : db;
                }),
              };
            }
          }
        }
        setSchemaTreeByConn((prev) => ({ ...prev, [conn.id]: hydrated }));
        return hydrated;
      }
    } catch {
      // 未连通或未解锁时静默忽略，不打扰正常对话
    }
    return null;
  };

  // 延迟 150ms 显示配置加载提示，消除本地高速启动时的文字闪烁
  useEffect(() => {
    if (configLoaded) {
      setShowLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setShowLoadingHint(true);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [configLoaded]);

  useEffect(() => {
    const onPrefs = (e: Event) => {
      const custom = e as CustomEvent<DbPreferences>;
      if (custom.detail) setDbPrefs(custom.detail);
    };
    window.addEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
    return () => window.removeEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
  }, []);
  const [drawerWidth, setDrawerWidth] = useState(380);
  const drawerAsideRef = useRef<HTMLElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  // 对话模式状态
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [bypassUnconfigured, setBypassUnconfigured] = useState(false);
  const [savedSessions, setSavedSessions] = useState<SavedChatSession[]>(() => loadSavedSessions());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});
  const [actionTargetOverrides, setActionTargetOverrides] = useState<Record<string, string>>({});
  const [runningActionKey, setRunningActionKey] = useState<string | null>(null);
  const [actionResults, setActionResults] = useState<Record<string, ActionInlineResult>>({});
  const [execResultPreview, setExecResultPreview] = useState<{
    command: string;
    output: string;
  } | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);
  const stoppedStreamIdsRef = useRef<Set<string>>(new Set());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);

  // 风控演练台状态
  const [domain, setDomain] = useState<ActionDomain>("sql");
  const [env, setEnv] = useState<EnvironmentTag>("dev");
  const [targetName, setTargetName] = useState("local_mysql");
  const [command, setCommand] = useState(DEMO_SAMPLES[1].command);
  const [auditLogs, setAuditLogs] = useState<
    { time: string; level: string; command: string; decision: string }[]
  >([]);

  // 统一风控确认弹窗状态
  const [pendingModal, setPendingModal] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    onApprove: (phrase?: string) => Promise<void>;
    onReject: () => void;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void oxiBridge
      .aiGetConfig()
      .then((cfg) => {
        if (active) setAiConfig(cfg);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setConfigLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [aiConfigTick]);

  // 卸载时清理可能尚未结束的抽屉拖拽状态
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // 卸载时主动中断尚未结束的流式请求，防止后台继续消耗 Token
  useEffect(() => {
    return () => {
      const sid = activeStreamIdRef.current;
      if (sid) {
        activeStreamIdRef.current = null;
        void oxiBridge.aiChatCancelStream(sid).catch(() => {});
      }
    };
  }, []);

  // 流式吐字期间智能跟随底部（用户主动上翻阅读时暂停自动滚底）
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !shouldAutoScrollRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns]);

  const stopActiveStream = () => {
    const sid = activeStreamIdRef.current;
    if (!sid) return;
    stoppedStreamIdsRef.current.add(sid);
    void oxiBridge.aiChatCancelStream(sid).catch(() => {});
  };

  const sendChat = async (textOverride?: string, extraContext?: string) => {
    const text = (textOverride ?? prompt).trim();
    if (!text || sending) return;
    const streamId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const assistantTurnId = `asst-${streamId}`;
    activeStreamIdRef.current = streamId;
    shouldAutoScrollRef.current = true;
    setSending(true);
    setChatError(null);

    const userMsg: ChatTurn = {
      id: `user-${streamId}`,
      role: "user",
      content: text,
    };
    const nextHistory = [...turns, userMsg];
    const placeholder: ChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      content: "",
      reasoning: "",
      model: aiConfig?.model ?? "OxiHelm AI",
      streaming: true,
    };
    setTurns([...nextHistory, placeholder]);
    if (!textOverride) setPrompt("");

    try {
      let mergedExtraContext = extraContext ?? null;
      if (effectiveConnection && isActiveSqlConn) {
        const tree = await ensureSchemaTree(effectiveConnection);
        if (tree) {
          const mentions = extractAtTableMentions(text);
          if (mentions.length > 0) {
            const allCands = flattenSchemaTables(tree, effectiveConnection.database);
            const matchedCands = allCands
              .filter((cand) =>
                mentions.some(
                  (m) =>
                    cand.table.name.toLowerCase() === m ||
                    cand.fullName.toLowerCase() === m ||
                    cand.table.name.toLowerCase().includes(m),
                ),
              )
              .slice(0, 3);
            await Promise.all(
              matchedCands.map(async (cand) => {
                const key = `${cand.database}::${cand.table.name}`;
                if (schemaStructCacheRef.current[key]) return;
                try {
                  const st = await oxiBridge.dbTableStructure(
                    effectiveConnection.id,
                    cand.database || null,
                    cand.table.name,
                  );
                  if (st) {
                    schemaStructCacheRef.current[key] = st;
                  }
                } catch {
                  // 忽略单表结构拉取异常
                }
              }),
            );
          }

          const { contextText } = buildRelevantSchemaPrompt({
            prompt: text,
            connectionName: effectiveConnection.name,
            dialect: effectiveConnection.kind,
            preferredDb: effectiveConnection.database,
            schemaTree: tree,
            structuresByKey: schemaStructCacheRef.current,
          });
          if (contextText) {
            mergedExtraContext = mergedExtraContext
              ? `${contextText}\n\n${mergedExtraContext}`
              : contextText;
          }
        }
      }

      const reply = await oxiBridge.aiChatStream(
        {
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          connectionId: effectiveConnection?.id ?? null,
          extraContext: mergedExtraContext,
        },
        {
          streamId,
          onChunk: (chunk) => {
            if (activeStreamIdRef.current !== streamId) return;
            setTurns((prev) =>
              prev.map((turn) => {
                if (turn.id !== assistantTurnId) return turn;
                if (chunk.kind === "reasoning") {
                  return {
                    ...turn,
                    model: chunk.model ?? turn.model,
                    reasoning: `${turn.reasoning ?? ""}${chunk.text}`,
                  };
                }
                return {
                  ...turn,
                  model: chunk.model ?? turn.model,
                  content: `${turn.content}${chunk.text}`,
                };
              }),
            );
          },
        },
      );

      if (activeStreamIdRef.current !== streamId) return;
      const wasStopped = stoppedStreamIdsRef.current.has(streamId);
      setTurns((prev) =>
        prev.map((turn) => {
          if (turn.id !== assistantTurnId) return turn;
          const finalContent = reply.reply || turn.content;
          const finalReasoning = reply.reasoning ?? (turn.reasoning?.trim() ? turn.reasoning : undefined);
          return {
            ...turn,
            content: finalContent,
            reasoning: finalReasoning,
            model: reply.model || turn.model,
            elapsedMs: reply.elapsedMs,
            actions: reply.actions,
            streaming: false,
            stopped: wasStopped,
          };
        }),
      );
    } catch (err) {
      if (activeStreamIdRef.current !== streamId) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      setChatError(errMsg);
      setTurns((prev) =>
        prev.flatMap((turn) => {
          if (turn.id !== assistantTurnId) return [turn];
          if (!turn.content && !(turn.reasoning ?? "").trim()) return [];
          return [{ ...turn, streaming: false }];
        }),
      );
    } finally {
      stoppedStreamIdsRef.current.delete(streamId);
      if (activeStreamIdRef.current === streamId) {
        activeStreamIdRef.current = null;
        setSending(false);
      }
    }
  };

  const resolveTargetForAction = (
    actionKey: string,
    domain: ActionDomain,
  ): ConnectionSummary | null => {
    const compatible = getCompatibleConnections(domain, connections);
    if (compatible.length === 0) return null;
    const overrideId = actionTargetOverrides[actionKey];
    if (overrideId) {
      const matched = compatible.find((c) => c.id === overrideId);
      if (matched) return matched;
    }
    if (effectiveConnection && compatible.some((c) => c.id === effectiveConnection.id)) {
      return effectiveConnection;
    }
    return compatible[0];
  };

  const runSuggestedActionReal = async (
    actionKey: string,
    targetConn: ConnectionSummary,
    action: AiSuggestedAction,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    setChatError(null);
    setRunningActionKey(actionKey);
    try {
      let summary = "";
      let elapsedMs: number | undefined;
      if (action.domain === "shell") {
        const res = await oxiBridge.sshExecCommand({
          connectionId: targetConn.id,
          command: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        elapsedMs = res.elapsedMs;
        summary = `退出码: ${res.exitCode}\n${res.stdout}${
          res.stderr ? `\n[STDERR]\n${res.stderr}` : ""
        }`.trim();
      } else if (action.domain === "sql") {
        const res = await oxiBridge.dbExecuteQuery({
          connectionId: targetConn.id,
          database: targetConn.database ?? null,
          sql: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        elapsedMs = res.elapsedMs;
        summary = `${res.message}\n${
          res.columns.length > 0
            ? JSON.stringify(
                { columns: res.columns, previewRows: res.rows.slice(0, 10) },
                null,
                2,
              )
            : `影响行数：${res.affectedRows}`
        }`;
      } else if (action.domain === "redis") {
        const res = await oxiBridge.redisExecuteCommand({
          connectionId: targetConn.id,
          command: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        elapsedMs = res.elapsedMs;
        summary = JSON.stringify(res.output, null, 2);
      } else {
        throw new Error("HTTP 请求建议请复制后前往「测试」工作台发送");
      }

      setActionResults((prev) => ({
        ...prev,
        [actionKey]: {
          ok: true,
          targetName: targetConn.name,
          output: summary,
          elapsedMs,
        },
      }));
      onNotify(`已在「${targetConn.name}」执行完成`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setActionResults((prev) => ({
        ...prev,
        [actionKey]: {
          ok: false,
          targetName: targetConn.name,
          output: errMsg,
        },
      }));
      setChatError(errMsg);
      onNotify(`执行失败：${errMsg}`);
    } finally {
      setRunningActionKey((cur) => (cur === actionKey ? null : cur));
    }
  };

  const handleClickRunAction = async (actionKey: string, action: AiSuggestedAction) => {
    if (runningActionKey === actionKey) return;
    if (action.domain === "http") {
      const msg = "HTTP 请求建议请复制后前往「测试」工作台发送";
      setActionResults((prev) => ({
        ...prev,
        [actionKey]: { ok: false, targetName: "HTTP", output: msg },
      }));
      onNotify(msg);
      return;
    }
    const targetConn = resolveTargetForAction(actionKey, action.domain);
    if (!targetConn) {
      const label = domainDisplayName(action.domain);
      const msg = `当前没有可用的 ${label} 连接，请先在左侧点击「+ 新建」添加`;
      setActionResults((prev) => ({
        ...prev,
        [actionKey]: { ok: false, targetName: label, output: msg },
      }));
      setChatError(msg);
      onNotify(msg);
      return;
    }

    const req: RiskAssessInput = {
      domain: action.domain,
      command: action.command,
      env: targetConn.env,
      targetName: targetConn.name,
    };
    let assessment: RiskAssessment;
    try {
      assessment = await oxiBridge.assessCommandRisk(req);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setActionResults((prev) => ({
        ...prev,
        [actionKey]: { ok: false, targetName: targetConn.name, output: errMsg },
      }));
      onNotify(`风控评估失败：${errMsg}`);
      return;
    }

    // 统一 L0/L1/L2 弹窗策略：L0 只读按偏好默认免弹窗直跑；L1 变更需二次确认；L2 高危始终口令锁
    let mustConfirm = true;
    if (assessment.level === "l0_read_only") {
      if (action.domain === "sql") {
        mustConfirm = dbPrefs.aiSqlConfirmSelect;
      } else if (action.domain === "redis") {
        mustConfirm = !dbPrefs.redisAutoReadOnly;
      } else if (action.domain === "shell") {
        mustConfirm = false;
      }
    } else if (assessment.level === "l1_write_change" && action.domain === "sql") {
      const trimmed = action.command.trim();
      const isMultiStmt = trimmed.replace(/;\s*$/, "").includes(";");
      const firstWord = (trimmed.split(/\s+/)[0] ?? "").toUpperCase();
      if (!isMultiStmt) {
        if (firstWord === "INSERT") {
          mustConfirm = dbPrefs.aiSqlConfirmInsert;
        } else if (firstWord === "UPDATE") {
          mustConfirm = dbPrefs.aiSqlConfirmUpdate;
        } else if (firstWord === "DELETE") {
          mustConfirm = dbPrefs.aiSqlConfirmDelete;
        }
      }
    }

    if (!mustConfirm) {
      await runSuggestedActionReal(actionKey, targetConn, action, true);
      return;
    }

    setPendingModal({
      req,
      assessment,
      onApprove: (phrase) =>
        runSuggestedActionReal(actionKey, targetConn, action, true, phrase),
      onReject: () => onNotify("已取消拦截该 AI 建议操作"),
    });
  };

  const handleEvaluateSandbox = async () => {
    const req: RiskAssessInput = {
      domain,
      command,
      env,
      targetName: targetName.trim() || "default_target",
    };
    const res = await oxiBridge.assessCommandRisk(req);
    setPendingModal({
      req,
      assessment: res,
      onApprove: async () => {
        setAuditLogs((prev) => [
          {
            time: new Date().toLocaleTimeString(),
            level: res.level,
            command: req.command,
            decision: "人工复核通过（演练放行）",
          },
          ...prev.slice(0, 7),
        ]);
      },
      onReject: () => {
        setAuditLogs((prev) => [
          {
            time: new Date().toLocaleTimeString(),
            level: res.level,
            command: req.command,
            decision: "已安全拦截取消",
          },
          ...prev.slice(0, 7),
        ]);
      },
    });
  };

  const archiveCurrentSession = (list: ChatTurn[]) => {
    const cleanList = list.map((item) => ({ ...item, streaming: false }));
    if (cleanList.length === 0) return;
    const title =
      cleanList
        .find((t) => t.role === "user")
        ?.content.replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "未命名对话";
    const entry: SavedChatSession = {
      id: `sess-${Date.now()}`,
      title,
      updatedAt: Date.now(),
      turns: cleanList,
    };
    setSavedSessions((prev) => {
      const next = [entry, ...prev].slice(0, 20);
      persistSessions(next);
      return next;
    });
  };

  const handleResetChat = (archive = true) => {
    const sid = activeStreamIdRef.current;
    if (sid) {
      activeStreamIdRef.current = null;
      stoppedStreamIdsRef.current.delete(sid);
      setSending(false);
      void oxiBridge.aiChatCancelStream(sid).catch(() => {});
    }
    if (archive && turns.length > 0) {
      archiveCurrentSession(turns);
    }
    setTurns([]);
    setExpandedReasoning({});
    setActionTargetOverrides({});
    setActionResults({});
    setRunningActionKey(null);
    setExecResultPreview(null);
    setChatError(null);
    setHistoryOpen(false);
  };

  const handleDeleteSession = (id: string) => {
    setSavedSessions((prev) => {
      const next = prev.filter((s) => s.id !== id);
      persistSessions(next);
      return next;
    });
  };

  const needsKey =
    aiConfig !== null && aiConfig.provider !== "ollama" && !aiConfig.hasApiKey;
  // 首页全画布始终直接呈现居中旗舰对话舞台（未配置 Key 时以内联提示引导，不再整屏拦死输入框）
  const showUnconfiguredEmpty =
    !isPage && needsKey && turns.length === 0 && !bypassUnconfigured;
  const isCenteredHomeEmpty =
    isPage && mode === "chat" && configLoaded && turns.length === 0;

  const isWideDrawer = drawerWidth >= 520;

  const firstTitle =
    turns.length > 0 && turns[0].role === "user"
      ? turns[0].content.replace(/\s+/g, " ").trim() || (isPage ? "新对话" : "AI 助手")
      : isPage
        ? "新对话"
        : "AI 助手";

  /** 复用同一套输入容器（支持 @表名 补全、IME 防误发与流式中止），在首页空态居中呈现、对话态贴底呈现。 */
  const filteredPickerConnections = (() => {
    const q = connPickerQuery.trim().toLowerCase();
    if (!q) return connections;
    return connections.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.kind.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        (c.database ?? "").toLowerCase().includes(q),
    );
  })();

  const renderComposer = (centered: boolean) => (
    <div
      ref={connPickerContainerRef}
      className={
        centered
          ? "relative w-full max-w-[680px]"
          : `relative shrink-0 px-4 pb-4 pt-2 ${isPage ? "mx-auto w-full max-w-[740px]" : ""}`
      }
    >
      {/* 数据源快速选择浮层（挂载在 overflow-hidden 输入卡片外，避免被裁切） */}
      {connPickerOpen && (
        <div
          role="listbox"
          aria-label="数据源列表"
          className={`oxi-shadow-popover absolute bottom-full z-40 mb-1.5 w-72 overflow-hidden rounded-xl border border-slate-700 bg-surface ${
            centered ? "left-0" : "left-4"
          }`}
        >
          <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2">
            <span className="text-2xs font-semibold text-slate-300">选择上下文数据源</span>
            {effectiveConnection && (
              <button
                type="button"
                onClick={() => handlePickConnection(null)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-2xs text-slate-400 transition-colors hover:bg-elevated hover:text-slate-100"
              >
                取消选择
              </button>
            )}
          </div>

          {connections.length > 5 && (
            <div className="border-b border-slate-800 p-2">
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-panel px-2 py-1">
                <Search className="h-3 w-3 shrink-0 text-slate-500" />
                <input
                  type="text"
                  autoFocus
                  value={connPickerQuery}
                  onChange={(e) => setConnPickerQuery(e.target.value)}
                  placeholder="搜索数据源名称、类型或地址..."
                  className="w-full bg-transparent text-xs text-slate-100 outline-none placeholder:text-slate-500"
                />
              </div>
            </div>
          )}

          <div className="max-h-60 overflow-y-auto p-1">
            {connections.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-3 py-5 text-center">
                <span className="text-xs text-slate-500">暂无已保存的数据源连接</span>
                {onOpenNewConnection && (
                  <button
                    type="button"
                    onClick={() => {
                      setConnPickerOpen(false);
                      onOpenNewConnection();
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg hover:bg-accent-hover"
                  >
                    <Plus className="h-3 w-3" />
                    新建连接
                  </button>
                )}
              </div>
            ) : filteredPickerConnections.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-slate-500">未找到匹配的数据源</div>
            ) : (
              filteredPickerConnections.map((conn) => {
                const selected = effectiveConnection?.id === conn.id;
                const envBadge = connectionEnvLabel(conn.env);
                const subText = [conn.host, conn.database].filter(Boolean).join(" / ");
                return (
                  <button
                    key={conn.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => handlePickConnection(conn.id)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? "bg-accent-soft text-accent"
                        : "text-slate-200 hover:bg-elevated"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={selected ? "text-accent" : "text-slate-400"}>
                        {renderConnectionKindIcon(conn.kind)}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium">{conn.name}</span>
                          <span className="shrink-0 rounded bg-panel px-1 py-0.5 font-mono text-[10px] uppercase text-slate-400">
                            {conn.kind}
                          </span>
                          <span
                            className={`shrink-0 rounded border px-1 py-0.5 text-[10px] ${envBadge.cls}`}
                          >
                            {envBadge.text}
                          </span>
                        </div>
                        {subText && (
                          <div className="truncate font-mono text-[10px] text-slate-500">
                            {subText}
                          </div>
                        )}
                      </div>
                    </div>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {(() => {
        if (!effectiveConnection || !isActiveSqlConn) return null;
        const atMatch = prompt.match(/(?:^|[\s\u4e00-\u9fa5，。：；（）()])@([a-zA-Z0-9_.-]*)$/);
        if (!atMatch) return null;
        const prefix = atMatch[1].toLowerCase();
        const allTables = flattenSchemaTables(
          schemaTreeByConn[effectiveConnection.id],
          effectiveConnection.database,
        );
        const suggestions = allTables
          .filter(
            (t) =>
              !prefix ||
              t.table.name.toLowerCase().includes(prefix) ||
              t.fullName.toLowerCase().includes(prefix),
          )
          .slice(0, 8);
        if (suggestions.length === 0) return null;
        return (
          <div className="oxi-shadow-popover mb-1.5 max-h-44 overflow-y-auto rounded-xl border border-slate-700 bg-surface p-1">
            <div className="px-2 py-1 text-2xs font-medium text-slate-500">
              选择表名注入精确字段结构
            </div>
            {suggestions.map((item) => (
              <button
                key={item.fullName}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPrompt((prev) =>
                    prev.replace(
                      /(^|[\s\u4e00-\u9fa5，。：；（）()])@[a-zA-Z0-9_.-]*$/,
                      `$1@${item.table.name} `,
                    ),
                  );
                }}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-accent-soft hover:text-accent"
              >
                <span className="truncate font-mono">{item.table.name}</span>
                <span className="shrink-0 font-mono text-2xs text-slate-500">
                  {item.database}
                </span>
              </button>
            ))}
          </div>
        );
      })()}

      <div
        className={`overflow-hidden rounded-2xl border bg-surface transition-colors duration-150 focus-within:border-accent ${
          centered
            ? "oxi-composer border-slate-700/85"
            : "border-slate-700/80 shadow-xs"
        }`}
      >
        <textarea
          rows={centered ? 3 : isPage ? 2 : 2}
          value={prompt}
          onChange={(e) => {
            const val = e.target.value;
            setPrompt(val);
            if (
              effectiveConnection &&
              isActiveSqlConn &&
              /(?:^|[\s\u4e00-\u9fa5，。：；（）()])@[a-zA-Z0-9_.-]*$/.test(val)
            ) {
              void ensureSchemaTree(effectiveConnection);
            }
          }}
          onCompositionStart={() => imeGateRef.current.onCompositionStart()}
          onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !imeGateRef.current.isComposingOrRecent(e)
            ) {
              e.preventDefault();
              if (!sending) void sendChat();
            }
          }}
          placeholder={
            isActiveSqlConn
              ? "描述你的需求（支持输入 @表名 精准注入字段；Enter 发送，Shift+Enter 换行）..."
              : "描述你的需求（Enter 发送，Shift+Enter 换行）..."
          }
          className={`w-full resize-none bg-transparent text-slate-100 outline-none placeholder:text-slate-500 ${
            centered ? "px-4 pt-3.5 pb-2 text-sm leading-relaxed" : "px-3.5 py-2.5 text-xs leading-relaxed"
          }`}
        />

        <div className="flex items-center justify-between px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-2xs text-slate-500">
            <button
              type="button"
              aria-label="选择数据源"
              aria-haspopup="listbox"
              aria-expanded={connPickerOpen}
              onClick={() => setConnPickerOpen((prev) => !prev)}
              title="点击选择或切换当前对话绑定的数据源"
              className={`inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 transition-colors ${
                effectiveConnection
                  ? "border-accent/30 bg-accent-soft/75 text-accent hover:bg-accent-soft"
                  : "border-transparent bg-elevated/75 text-slate-400 hover:border-slate-700 hover:bg-elevated hover:text-slate-200"
              }`}
            >
              {effectiveConnection ? (
                renderConnectionKindIcon(effectiveConnection.kind)
              ) : (
                <Database className="h-3 w-3 shrink-0" />
              )}
              <span className="max-w-[160px] truncate">
                {effectiveConnection ? effectiveConnection.name : "未选连接"}
              </span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 opacity-75 transition-transform ${
                  connPickerOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            {effectiveConnection &&
              isActiveSqlConn &&
              flattenSchemaTables(
                schemaTreeByConn[effectiveConnection.id],
                effectiveConnection.database,
              ).length > 0 && (
                <span
                  title="已自动加载当前库表结构，支持输入 @表名 精准注入列定义"
                  className="hidden shrink-0 rounded-md bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent sm:inline"
                >
                  Schema{" "}
                  {
                    flattenSchemaTables(
                      schemaTreeByConn[effectiveConnection.id],
                      effectiveConnection.database,
                    ).length
                  }{" "}
                  表
                </span>
              )}
            {turns.length > 0 && (
              <button
                type="button"
                onClick={() => handleResetChat(true)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-slate-500 hover:bg-elevated hover:text-slate-200"
              >
                <Trash2 className="h-3 w-3" />
                <span>清空</span>
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {needsKey ? (
              <button
                type="button"
                onClick={onOpenSettings}
                className="cursor-pointer rounded-md px-2 py-1 text-2xs font-medium text-accent transition-colors hover:bg-accent-soft"
              >
                配置 AI 服务
              </button>
            ) : (
              <span className="font-mono text-2xs text-slate-500">
                {aiConfig ? aiConfig.model : "加载中..."}
              </span>
            )}
            {sending ? (
              <button
                type="button"
                aria-label="停止生成"
                title="停止生成"
                onClick={stopActiveStream}
                className="flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-full bg-red-500 text-white transition-colors hover:bg-red-600"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送"
                disabled={!prompt.trim()}
                onClick={() => void sendChat()}
                className="oxi-btn-signal flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-fg transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  const shellContent = (
    <div
      className={`relative flex min-h-0 flex-1 flex-col overflow-hidden bg-panel ${
        isCenteredHomeEmpty ? "oxi-velvet-stage" : ""
      }`}
    >
      {/* 头部标题栏（首页空态下隐藏冗余底线与占位字，保留右上角静谧工具组） */}
      <div
        className={`flex h-11 shrink-0 items-center justify-between px-4 ${
          isCenteredHomeEmpty ? "" : "border-b border-slate-800/90"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 pr-3">
          {!isCenteredHomeEmpty && (
            <>
              <Sparkles className="h-4 w-4 shrink-0 text-accent" />
              <span
                title={mode === "sandbox" ? "风控演练台" : firstTitle}
                className="truncate text-ui-sm font-semibold text-slate-100"
              >
                {mode === "sandbox" ? "风控演练台" : firstTitle}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={mode === "chat" ? "切换到风控演练台" : "返回 AI 对话"}
            onClick={() => {
              setMode((m) => (m === "chat" ? "sandbox" : "chat"));
              setHistoryOpen(false);
            }}
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-2xs font-medium transition ${
              mode === "sandbox"
                ? "bg-accent-soft text-accent"
                : "text-slate-400 hover:bg-elevated hover:text-slate-100"
            }`}
          >
            {mode === "sandbox" ? (
              <>
                <MessageSquare className="h-3.5 w-3.5" />
                <span>对话</span>
              </>
            ) : (
              <>
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>风控演练</span>
              </>
            )}
          </button>
          <button
            type="button"
            title="新建对话"
            onClick={() => handleResetChat(true)}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <SquarePen className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="历史对话"
            onClick={() => setHistoryOpen((v) => !v)}
            className={`rounded-lg p-1.5 transition ${
              historyOpen
                ? "bg-accent-soft text-accent"
                : "text-slate-400 hover:bg-elevated hover:text-slate-100"
            }`}
          >
            <History className="h-3.5 w-3.5" />
          </button>
          {!isPage && (
            <button
              type="button"
              title={isWideDrawer ? "恢复默认宽度" : "加宽面板"}
              onClick={() => setDrawerWidth(isWideDrawer ? 380 : 580)}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              {isWideDrawer ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            title="前往设置配置大模型"
            onClick={onOpenSettings}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
          {!isPage && onClose && (
            <button
              type="button"
              title="关闭抽屉"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 本地历史对话下拉面板 */}
      {historyOpen && (
        <div className="absolute right-3 top-12 z-20 w-72 rounded-xl border border-slate-800 bg-surface p-2 shadow-xl">
          <div className="mb-1.5 flex items-center justify-between px-2 py-1 text-2xs font-semibold text-slate-400">
            <span>历史对话 ({savedSessions.length})</span>
            <button
              type="button"
              onClick={() => setHistoryOpen(false)}
              className="rounded p-0.5 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          {savedSessions.length === 0 ? (
            <div className="px-2 py-4 text-center text-2xs text-slate-500">
              暂无历史记录，发起对话后点击新建即可归档
            </div>
          ) : (
            <div className="max-h-64 space-y-0.5 overflow-y-auto">
              {savedSessions.map((sess) => (
                <div
                  key={sess.id}
                  onClick={() => {
                    const sid = activeStreamIdRef.current;
                    if (sid) {
                      activeStreamIdRef.current = null;
                      stoppedStreamIdsRef.current.delete(sid);
                      setSending(false);
                      void oxiBridge.aiChatCancelStream(sid).catch(() => {});
                    }
                    setTurns(sess.turns.map((t) => ({ ...t, streaming: false })));
                    setExpandedReasoning({});
                    setActionTargetOverrides({});
                    setActionResults({});
                    setRunningActionKey(null);
                    setMode("chat");
                    setHistoryOpen(false);
                    setChatError(null);
                  }}
                  className="group flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs hover:bg-elevated"
                >
                  <div className="min-w-0 flex-1">
                    <div title={sess.title} className="truncate font-medium text-slate-200">
                      {sess.title}
                    </div>
                    <div className="text-2xs text-slate-500">
                      {new Date(sess.updatedAt).toLocaleString()} · {sess.turns.length} 条
                    </div>
                  </div>
                  <button
                    type="button"
                    title="删除记录"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteSession(sess.id);
                    }}
                    className="ml-1 rounded p-1 text-slate-500 opacity-0 hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === "chat" ? (
        !configLoaded ? (
          showLoadingHint ? (
            <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
              正在加载助手配置...
            </div>
          ) : (
            <div className="flex-1 bg-panel" />
          )
        ) : showUnconfiguredEmpty ? (
          /* 抽屉态未配置 AI 引导 */
          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center">
            <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <Sparkles className="h-5 w-5" />
            </div>
            <h2 className="text-base font-bold tracking-tight text-slate-100">
              还没有配置 AI
            </h2>
            <p className="mt-2 max-w-xs text-xs leading-relaxed text-slate-400">
              在设置中配置 AI 服务，即可在这里提问、生成 SQL 与排查故障（支持本地 Ollama 免密直连）。
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="oxi-btn-signal mt-5 cursor-pointer rounded-xl bg-accent px-5 py-2 text-xs font-semibold text-accent-fg transition-colors hover:bg-accent-hover"
            >
              配置 AI 服务
            </button>
            <div className="mt-4 flex items-center justify-center gap-3 text-2xs text-slate-500">
              <button
                type="button"
                onClick={() => setMode("sandbox")}
                className="cursor-pointer transition-colors hover:text-accent"
              >
                风控演练台
              </button>
              <span>·</span>
              <button
                type="button"
                onClick={() => setBypassUnconfigured(true)}
                className="cursor-pointer transition-colors hover:text-slate-300"
              >
                仍进入对话
              </button>
            </div>
          </div>
        ) : isCenteredHomeEmpty ? (
          /* 首页旗舰居中沉浸舞台：单一视觉主角，居中悬浮大输入框 + 轻盈快捷指令芯片 */
          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-16 pt-4">
            <div className="flex w-full max-w-[680px] flex-col items-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-soft text-accent ring-1 ring-accent-border/60">
                <Sparkles className="h-6 w-6" />
              </div>
              <h1 className="text-center text-[26px] font-bold tracking-tight text-slate-100">
                OxiHelm 智能助手
              </h1>
              <p className="mt-2 max-w-md text-center text-ui-sm leading-relaxed text-slate-400">
                结合左侧本地连接，安全生成 SQL、排查服务器与容器故障
              </p>

              {/* 核心居中大输入框 */}
              <div className="mt-7 w-full">{renderComposer(true)}</div>

              {/* 极轻盈快捷指令微按钮（无重卡片框堆砌） */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {HERO_CARDS.map((card) => {
                  const Icon = card.icon;
                  return (
                    <button
                      key={card.title}
                      type="button"
                      title={card.desc}
                      onClick={() => void sendChat(card.prompt)}
                      className="group inline-flex cursor-pointer items-center gap-2 rounded-full border border-slate-800/90 bg-panel/85 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors duration-150 hover:border-accent-border hover:bg-accent-soft/45 hover:text-slate-100"
                    >
                      <Icon className="h-3.5 w-3.5 text-accent" />
                      <span>{card.title}</span>
                    </button>
                  );
                })}
              </div>

              {/* 底部极简一行状态说明 */}
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2 text-2xs text-slate-500">
                {needsKey ? (
                  <>
                    <span>尚未配置大模型 · 支持 DeepSeek、OpenAI、通义千问或本地 Ollama</span>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="cursor-pointer font-medium text-accent hover:underline"
                    >
                      前往配置
                    </button>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5 text-accent/80" />
                    <span>所有非只读操作均经 Rust 三级风控引擎本地复核</span>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : (
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 对话内容 / 空态引导 */}
          <div
            ref={scrollContainerRef}
            onScroll={() => {
              const el = scrollContainerRef.current;
              if (!el) return;
              shouldAutoScrollRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            }}
            className="flex-1 overflow-y-auto px-4 py-4 text-xs"
          >
            {turns.length === 0 ? (
              <div
                className={`flex min-h-full flex-col items-center justify-center py-6 ${
                  isPage ? "mx-auto max-w-2xl" : ""
                }`}
              >
                <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-accent-fg">
                  <Sparkles className="h-6 w-6" />
                </div>
                <h2 className="text-center text-lg font-bold tracking-tight text-slate-100">
                  {isPage ? "OxiHelm 智能助手" : "想从哪里开始？"}
                </h2>
                <p className="mt-1.5 max-w-md text-center text-xs leading-relaxed text-slate-400">
                  {isPage
                    ? "直接提问，或从左侧选择连接，让回答贴合当前环境"
                    : `当前页面 · ${activeModuleLabel}`}
                </p>

                {isPage ? (
                  <div className="mt-7 grid w-full grid-cols-1 gap-3 sm:grid-cols-3">
                    {HERO_CARDS.map((card) => {
                      const Icon = card.icon;
                      return (
                        <button
                          key={card.title}
                          type="button"
                          onClick={() => void sendChat(card.prompt)}
                          className="group flex flex-col items-start rounded-xl border border-slate-800 bg-surface p-3.5 text-left transition hover:border-accent-border hover:shadow-sm"
                        >
                          <div className="flex w-full items-center justify-between">
                            <span
                              className={`flex h-7 w-7 items-center justify-center rounded-lg ${card.iconBg}`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                            </span>
                            <ArrowUpRight className="h-3.5 w-3.5 text-slate-500 transition group-hover:text-accent" />
                          </div>
                          <div className="mt-3 text-xs font-semibold text-slate-100">
                            {card.title}
                          </div>
                          <div className="mt-1 text-2xs leading-snug text-slate-500">
                            {card.desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="mt-5 w-full space-y-2">
                    {HERO_CARDS.map((card) => {
                      const Icon = card.icon;
                      return (
                        <button
                          key={card.title}
                          type="button"
                          onClick={() => void sendChat(card.prompt)}
                          className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-surface px-3 py-2.5 text-left transition hover:border-accent-border hover:bg-accent-soft/40"
                        >
                          <span className="flex items-center gap-2.5">
                            <span
                              className={`flex h-6 w-6 items-center justify-center rounded-md ${card.iconBg}`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                            </span>
                            <span className="text-xs font-medium text-slate-200">{card.prompt}</span>
                          </span>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className={`space-y-4 ${isPage ? "mx-auto max-w-2xl" : ""}`}>
                {turns.map((turn, idx) => (
                  <div
                    key={idx}
                    className={
                      turn.role === "user"
                        ? "flex justify-end"
                        : "space-y-2"
                    }
                  >
                    {turn.role === "user" ? (
                      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-elevated px-3.5 py-2.5 text-xs leading-relaxed text-slate-100">
                        {turn.content}
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between text-2xs text-slate-500">
                          <span className="inline-flex items-center gap-1 font-medium text-slate-400">
                            <Sparkles className="h-3 w-3 text-accent" />
                            {turn.model ?? "OxiHelm AI"}
                            {turn.streaming && (
                              <span className="ml-1 inline-flex items-center gap-1 text-accent">
                                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                                生成中
                              </span>
                            )}
                            {!turn.streaming && turn.stopped && (
                              <span className="ml-1 text-amber-400">已停止</span>
                            )}
                          </span>
                          {turn.elapsedMs !== undefined && <span>{turn.elapsedMs} ms</span>}
                        </div>

                        {turn.reasoning && turn.reasoning.trim().length > 0 && (() => {
                          const rKey = turn.id ?? `r-${idx}`;
                          const isOpen = expandedReasoning[rKey] ?? Boolean(turn.streaming && !turn.content);
                          return (
                            <div className="overflow-hidden rounded-lg border border-slate-800 bg-elevated/40">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedReasoning((prev) => ({ ...prev, [rKey]: !isOpen }))
                                }
                                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-2xs font-medium text-slate-400 transition hover:text-slate-200"
                              >
                                {isOpen ? (
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                                )}
                                <span>{turn.streaming && !turn.content ? "深度思考中..." : "思考过程"}</span>
                              </button>
                              {isOpen && (
                                <div className="whitespace-pre-wrap break-words border-t border-slate-800/70 px-2.5 py-2 text-2xs leading-relaxed text-slate-400">
                                  {turn.reasoning}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {turn.streaming && !turn.content && !(turn.reasoning ?? "").trim() ? (
                          <div className="inline-flex items-center gap-2 py-1 text-xs text-slate-400">
                            <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
                            <span>正在思考...</span>
                          </div>
                        ) : (
                          <MarkdownRenderer
                            content={turn.content}
                            streaming={Boolean(turn.streaming)}
                            onCopyCode={() => onNotify("已复制代码")}
                          />
                        )}

                        {turn.actions && turn.actions.length > 0 && (
                          <div className="space-y-2 pt-1">
                            {turn.actions.map((act, aIdx) => {
                              const actionKey = `${turn.id ?? `t-${idx}`}-${aIdx}`;
                              const compatible = getCompatibleConnections(act.domain, connections);
                              const targetConn = resolveTargetForAction(actionKey, act.domain);
                              const isRunning = runningActionKey === actionKey;
                              const inlineRes = actionResults[actionKey];

                              return (
                                <div
                                  key={actionKey}
                                  className="overflow-hidden rounded-xl border border-slate-800 bg-code"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/60 px-2.5 py-1.5">
                                    <span
                                      className={`rounded-full border px-2 py-0.5 text-2xs font-medium ${riskBadgeClass(
                                        act.assessment.level,
                                      )}`}
                                    >
                                      {act.domain.toUpperCase()} · {act.assessment.summary}
                                    </span>

                                    {act.domain !== "http" &&
                                      (compatible.length >= 2 ? (
                                        <select
                                          aria-label="选择执行目标连接"
                                          value={targetConn?.id ?? ""}
                                          onChange={(e) =>
                                            setActionTargetOverrides((prev) => ({
                                              ...prev,
                                              [actionKey]: e.target.value,
                                            }))
                                          }
                                          className="max-w-[160px] rounded-md border border-slate-700 bg-panel px-1.5 py-0.5 text-2xs text-slate-200 outline-none focus:border-accent"
                                        >
                                          {compatible.map((c) => (
                                            <option key={c.id} value={c.id}>
                                              {c.name}
                                            </option>
                                          ))}
                                        </select>
                                      ) : compatible.length === 1 ? (
                                        <span className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-panel px-1.5 py-0.5 text-2xs text-slate-300">
                                          <Database className="h-2.5 w-2.5 text-accent" />
                                          目标：{compatible[0].name}
                                        </span>
                                      ) : (
                                        <span className="text-2xs text-slate-500">
                                          未配置 {domainDisplayName(act.domain)} 连接
                                        </span>
                                      ))}
                                  </div>
                                  <pre className="max-h-28 overflow-auto p-2.5 font-mono text-2xs text-slate-100">
                                    {act.command}
                                  </pre>
                                  <div className="flex items-center justify-end gap-2 border-t border-slate-800/80 bg-panel px-2.5 py-1.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        void navigator.clipboard?.writeText(act.command);
                                        onNotify("已复制命令");
                                      }}
                                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-2xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                                    >
                                      <Copy className="h-3 w-3" />
                                      复制
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isRunning}
                                      onClick={() => void handleClickRunAction(actionKey, act)}
                                      className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-60"
                                    >
                                      {isRunning ? (
                                        <>
                                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                          执行中...
                                        </>
                                      ) : (
                                        <>
                                          <Play className="h-2.5 w-2.5 fill-current" />
                                          执行
                                        </>
                                      )}
                                    </button>
                                  </div>

                                  {inlineRes && (
                                    <div
                                      className={`border-t p-2.5 ${
                                        inlineRes.ok
                                          ? "border-accent-border bg-accent-soft/40"
                                          : "border-red-500/30 bg-red-500/10"
                                      }`}
                                    >
                                      <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs">
                                        <span
                                          className={`font-semibold ${
                                            inlineRes.ok ? "text-accent" : "text-red-400"
                                          }`}
                                        >
                                          {inlineRes.ok
                                            ? `已执行 · ${inlineRes.targetName}${
                                                inlineRes.elapsedMs !== undefined
                                                  ? ` · ${inlineRes.elapsedMs} ms`
                                                  : ""
                                              }`
                                            : `执行失败 · ${inlineRes.targetName}`}
                                        </span>
                                        <div className="flex items-center gap-1.5">
                                          {inlineRes.ok && (
                                            <>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  void navigator.clipboard?.writeText(inlineRes.output);
                                                  onNotify("已复制输出");
                                                }}
                                                className="rounded px-1.5 py-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                                              >
                                                复制输出
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  void sendChat(
                                                    "请分析刚才命令的执行结果，并给出结论和下一步建议。",
                                                    inlineRes.output,
                                                  )
                                                }
                                                className="rounded bg-accent px-1.5 py-0.5 font-medium text-accent-fg hover:bg-accent-hover"
                                              >
                                                发给 AI 分析
                                              </button>
                                            </>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setActionResults((prev) => {
                                                const next = { ...prev };
                                                delete next[actionKey];
                                                return next;
                                              })
                                            }
                                            className="rounded px-1.5 py-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                                          >
                                            关闭
                                          </button>
                                        </div>
                                      </div>
                                      <pre
                                        className={`max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border p-2 font-mono text-2xs leading-relaxed ${
                                          inlineRes.ok
                                            ? "border-slate-800 bg-panel text-slate-100"
                                            : "border-red-500/20 bg-panel text-red-400"
                                        }`}
                                      >
                                        {inlineRes.output}
                                      </pre>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}

                {execResultPreview && (
                  <div className="overflow-hidden rounded-xl border border-accent-border bg-accent-soft/60 p-3">
                    <div className="mb-1.5 flex items-center justify-between text-2xs text-accent">
                      <span className="font-semibold">最近执行输出</span>
                      <button
                        type="button"
                        onClick={() =>
                          void sendChat(
                            "请分析刚才命令的执行结果，并给出结论和下一步建议。",
                            execResultPreview.output,
                          )
                        }
                        className="rounded-md bg-accent px-2 py-0.5 text-2xs font-medium text-accent-fg hover:bg-accent-hover"
                      >
                        发给 AI 分析
                      </button>
                    </div>
                    <pre className="max-h-40 overflow-auto rounded-lg border border-slate-800 bg-panel p-2.5 font-mono text-2xs text-slate-100">
                      {execResultPreview.output}
                    </pre>
                  </div>
                )}

                {chatError && (
                  <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-2.5 text-2xs text-red-400">
                    {chatError}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 底部悬浮大圆角输入容器 */}
          {renderComposer(false)}
        </div>
        )
      ) : (
        /* ========================= 风控演练台 ========================= */
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <div className="rounded-xl border border-accent-border bg-accent-soft p-3 text-xs leading-relaxed text-slate-200">
            <div className="mb-1 flex items-center gap-1.5 font-semibold text-accent">
              <ShieldCheck className="h-4 w-4" />
              Rust 三级风控护栏离线演练
            </div>
            可在这里安全模拟各类高危 SQL、Shell 或 Redis 命令，验证本地 AST 与规则引擎拦截效果。
          </div>

          <div>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-400">
              <Sparkles className="h-3.5 w-3.5 text-accent" />
              快捷风控场景
            </div>
            <div className="flex flex-wrap gap-1.5">
              {DEMO_SAMPLES.map((sample) => (
                <button
                  key={sample.label}
                  type="button"
                  onClick={() => {
                    setDomain(sample.domain);
                    setEnv(sample.env);
                    setCommand(sample.command);
                    setTargetName(sample.env === "prod" ? "prod_orders_db" : "local_mysql");
                  }}
                  className="rounded-full border border-slate-700 bg-panel px-2.5 py-1 text-2xs text-slate-300 transition hover:border-accent hover:text-accent"
                >
                  {sample.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2.5 rounded-xl border border-slate-800 bg-elevated/40 p-3.5">
            <div className="grid grid-cols-2 gap-2">
              <select
                value={domain}
                onChange={(e) => setDomain(e.target.value as ActionDomain)}
                className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
              >
                <option value="sql">SQL 语句</option>
                <option value="shell">Shell 终端</option>
                <option value="redis">Redis 命令</option>
                <option value="http">HTTP 请求</option>
              </select>
              <select
                value={env}
                onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
                className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
              >
                <option value="dev">DEV 开发</option>
                <option value="test">TEST 测试</option>
                <option value="staging">STAGING 预发</option>
                <option value="prod">PROD 生产红线</option>
              </select>
            </div>

            <input
              type="text"
              value={targetName}
              onChange={(e) => setTargetName(e.target.value)}
              list="oxi-conn-targets"
              placeholder="目标连接名（用于 L2 确认词）"
              className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
            />
            <datalist id="oxi-conn-targets">
              {connections.map((c) => (
                <option key={c.id} value={c.name} />
              ))}
            </datalist>

            <textarea
              rows={4}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="输入待评估的 SQL / Shell / Redis 命令..."
              className="w-full resize-none rounded-lg border border-slate-700 bg-panel p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />

            <button
              type="button"
              onClick={() => void handleEvaluateSandbox()}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              运行 Rust 风控预检并触发确认闭环
            </button>
          </div>

          <div>
            <div className="mb-2 text-xs font-medium text-slate-400">本地演练记录</div>
            {auditLogs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-2xs text-slate-500">
                点击上方按钮验证 L0 / L1 / L2 安全拦截弹窗
              </div>
            ) : (
              <div className="space-y-2">
                {auditLogs.map((log, i) => (
                  <div
                    key={i}
                    className="rounded-xl border border-slate-800 bg-surface p-2.5 text-2xs"
                  >
                    <div className="flex items-center justify-between text-slate-400">
                      <span className="font-mono">{log.time}</span>
                      <span className="font-medium text-accent">{log.decision}</span>
                    </div>
                    <div className="mt-1 truncate font-mono text-slate-200">{log.command}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {pendingModal && (
        <RiskConfirmModal
          request={pendingModal.req}
          assessment={pendingModal.assessment}
          onCancel={() => {
            pendingModal.onReject();
            setPendingModal(null);
          }}
          onConfirm={(phrase) => {
            const action = pendingModal.onApprove;
            setPendingModal(null);
            void action(phrase);
          }}
        />
      )}
    </div>
  );

  if (isPage) {
    return <section className="flex min-h-0 min-w-0 flex-1 flex-col">{shellContent}</section>;
  }

  return (
    <aside
      ref={drawerAsideRef}
      aria-label="AI 安全助手抽屉"
      style={{ width: drawerWidth }}
      className="relative flex shrink-0 flex-col overflow-hidden rounded-xl border border-slate-800 bg-panel shadow-xs"
    >
      {/* 左侧拖拽调宽把手 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整 AI 抽屉宽度"
        onMouseDown={(e) => {
          dragCleanupRef.current?.();
          dragCleanupRef.current = startPanelResizeDrag({
            event: e,
            axis: "x",
            direction: -1,
            startSize: drawerWidth,
            min: 320,
            max: 620,
            targetEl: drawerAsideRef.current,
            onCommit: setDrawerWidth,
          });
        }}
        className="absolute bottom-0 -left-1.5 top-0 z-10 w-3 cursor-col-resize after:pointer-events-none after:absolute after:inset-y-0 after:left-1 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
      />
      {shellContent}
    </aside>
  );
}
