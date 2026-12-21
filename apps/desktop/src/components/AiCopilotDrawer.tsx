import { useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  ArrowUpRight,
  Code2,
  Copy,
  Database,
  History,
  Maximize2,
  MessageSquare,
  Minimize2,
  Play,
  Settings,
  ShieldCheck,
  Sparkles,
  SquarePen,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { oxiBridge } from "../lib/bridge";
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
  EnvironmentTag,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";
import { RiskConfirmModal } from "./RiskConfirmModal";

interface AiCopilotDrawerProps {
  connections: ConnectionSummary[];
  activeConnection: ConnectionSummary | null;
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
  model?: string;
  elapsedMs?: number;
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

/**
 * AI 安全助手组件：同时支持首页全宽主画布（variant="page"）与右侧可拖拽调宽停靠抽屉（variant="drawer"）。
 * 内置 BYOK 真实对话闭环（所有建议操作强制经 Rust 三级风控确认）与离线风控演练台。
 */
export function AiCopilotDrawer({
  connections,
  activeConnection,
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
  const [dbPrefs, setDbPrefs] = useState<DbPreferences>(() => loadDbPreferences());

  useEffect(() => {
    const onPrefs = (e: Event) => {
      const custom = e as CustomEvent<DbPreferences>;
      if (custom.detail) setDbPrefs(custom.detail);
    };
    window.addEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
    return () => window.removeEventListener(DB_PREFS_CHANGE_EVENT, onPrefs);
  }, []);
  const [drawerWidth, setDrawerWidth] = useState(380);
  const dragStartRef = useRef<{ x: number; w: number } | null>(null);

  // 对话模式状态
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [bypassUnconfigured, setBypassUnconfigured] = useState(false);
  const [savedSessions, setSavedSessions] = useState<SavedChatSession[]>(() => loadSavedSessions());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [execResultPreview, setExecResultPreview] = useState<{
    command: string;
    output: string;
  } | null>(null);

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

  // 抽屉左侧拖拽调宽
  useEffect(() => {
    if (isPage) return;
    const onMove = (e: MouseEvent) => {
      if (!dragStartRef.current) return;
      const delta = dragStartRef.current.x - e.clientX;
      const next = Math.min(620, Math.max(320, dragStartRef.current.w + delta));
      setDrawerWidth(next);
    };
    const onUp = () => {
      dragStartRef.current = null;
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isPage]);

  const sendChat = async (textOverride?: string, extraContext?: string) => {
    const text = (textOverride ?? prompt).trim();
    if (!text) return;
    setSending(true);
    setChatError(null);
    const userMsg: ChatTurn = { role: "user", content: text };
    const nextHistory = [...turns, userMsg];
    setTurns(nextHistory);
    if (!textOverride) setPrompt("");

    try {
      const reply = await oxiBridge.aiChat({
        messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        connectionId: activeConnection?.id ?? null,
        extraContext: extraContext ?? null,
      });
      setTurns((prev) => [
        ...prev,
        {
          role: "assistant",
          content: reply.reply,
          model: reply.model,
          elapsedMs: reply.elapsedMs,
          actions: reply.actions,
        },
      ]);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const runSuggestedActionReal = async (
    action: AiSuggestedAction,
    confirmed: boolean,
    confirmPhrase?: string,
  ) => {
    if (!activeConnection) {
      setChatError("请先在左侧选择一个目标连接（SQLite / MySQL / PostgreSQL / Redis / SSH）后再执行建议命令");
      return;
    }
    setChatError(null);
    try {
      let summary = "";
      if (action.domain === "shell") {
        if (activeConnection.kind !== "ssh") {
          throw new Error("当前选中的连接不是 SSH 服务器，请先切换到 SSH 连接");
        }
        const res = await oxiBridge.sshExecCommand({
          connectionId: activeConnection.id,
          command: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        summary = `退出码: ${res.exitCode} · 耗时 ${res.elapsedMs} ms\n${res.stdout}${
          res.stderr ? `\n[STDERR]\n${res.stderr}` : ""
        }`.trim();
      } else if (action.domain === "sql") {
        if (
          activeConnection.kind !== "mysql" &&
          activeConnection.kind !== "sqlite" &&
          activeConnection.kind !== "postgres"
        ) {
          throw new Error("当前选中的连接不是数据库，请先切换连接");
        }
        const res = await oxiBridge.dbExecuteQuery({
          connectionId: activeConnection.id,
          database: activeConnection.database ?? null,
          sql: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        summary = `${res.message} · 耗时 ${res.elapsedMs} ms\n${
          res.columns.length > 0
            ? JSON.stringify(
                { columns: res.columns, previewRows: res.rows.slice(0, 10) },
                null,
                2,
              )
            : `影响行数：${res.affectedRows}`
        }`;
      } else if (action.domain === "redis") {
        if (activeConnection.kind !== "redis") {
          throw new Error("当前选中的连接不是 Redis，请先切换连接");
        }
        const res = await oxiBridge.redisExecuteCommand({
          connectionId: activeConnection.id,
          command: action.command,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        summary = `耗时 ${res.elapsedMs} ms\n${JSON.stringify(res.output, null, 2)}`;
      } else {
        throw new Error("HTTP 请求建议请在「测试」工作台导入或发送");
      }

      setExecResultPreview({ command: action.command, output: summary });
      onNotify("AI 建议命令已通过风控并执行完成");
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClickRunAction = async (action: AiSuggestedAction) => {
    if (!activeConnection) {
      setChatError("请先在左侧栏点击选中一个目标连接，再点击执行");
      return;
    }
    const req: RiskAssessInput = {
      domain: action.domain,
      command: action.command,
      env: activeConnection.env,
      targetName: activeConnection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);

    // 结合「设置 → 数据库」中用户的二次确认偏好；L2 高危/生产/多语句/结构变更始终强制确认
    let mustConfirm = true;
    if (assessment.level !== "l2_destructive") {
      if (action.domain === "sql") {
        const trimmed = action.command.trim();
        const isMultiStmt = trimmed.replace(/;\s*$/, "").includes(";");
        const firstWord = (trimmed.split(/\s+/)[0] ?? "").toUpperCase();
        if (!isMultiStmt) {
          if (
            assessment.level === "l0_read_only" &&
            ["SELECT", "SHOW", "DESC", "DESCRIBE", "EXPLAIN"].includes(firstWord)
          ) {
            mustConfirm = dbPrefs.aiSqlConfirmSelect;
          } else if (firstWord === "INSERT") {
            mustConfirm = dbPrefs.aiSqlConfirmInsert;
          } else if (firstWord === "UPDATE") {
            mustConfirm = dbPrefs.aiSqlConfirmUpdate;
          } else if (firstWord === "DELETE") {
            mustConfirm = dbPrefs.aiSqlConfirmDelete;
          }
        }
      } else if (action.domain === "redis" && assessment.level === "l0_read_only") {
        mustConfirm = !dbPrefs.redisAutoReadOnly;
      }
    }

    if (!mustConfirm) {
      await runSuggestedActionReal(action, true);
      return;
    }

    setPendingModal({
      req,
      assessment,
      onApprove: (phrase) => runSuggestedActionReal(action, true, phrase),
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
    if (list.length === 0) return;
    const title =
      list.find((t) => t.role === "user")?.content.slice(0, 22) || "未命名对话";
    const entry: SavedChatSession = {
      id: `sess-${Date.now()}`,
      title,
      updatedAt: Date.now(),
      turns: list,
    };
    setSavedSessions((prev) => {
      const next = [entry, ...prev].slice(0, 20);
      persistSessions(next);
      return next;
    });
  };

  const handleResetChat = (archive = true) => {
    if (archive && turns.length > 0) {
      archiveCurrentSession(turns);
    }
    setTurns([]);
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
  const showUnconfiguredEmpty =
    needsKey && turns.length === 0 && !bypassUnconfigured;

  const isWideDrawer = drawerWidth >= 520;

  const firstTitle =
    turns.length > 0 && turns[0].role === "user"
      ? turns[0].content.slice(0, 18)
      : isPage
        ? "新对话"
        : "AI 助手";

  const shellContent = (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 头部标题栏 */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-slate-800 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-accent" />
          <span className="truncate text-sm font-semibold text-slate-100">
            {mode === "sandbox" ? "风控演练台" : firstTitle}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={mode === "chat" ? "切换到风控演练台" : "返回 AI 对话"}
            onClick={() => {
              setMode((m) => (m === "chat" ? "sandbox" : "chat"));
              setHistoryOpen(false);
            }}
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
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
          <div className="mb-1.5 flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-slate-400">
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
            <div className="px-2 py-4 text-center text-[11px] text-slate-500">
              暂无历史记录，发起对话后点击新建即可归档
            </div>
          ) : (
            <div className="max-h-64 space-y-0.5 overflow-y-auto">
              {savedSessions.map((sess) => (
                <div
                  key={sess.id}
                  onClick={() => {
                    setTurns(sess.turns);
                    setMode("chat");
                    setHistoryOpen(false);
                    setChatError(null);
                  }}
                  className="group flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs hover:bg-elevated"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-slate-200">{sess.title}</div>
                    <div className="text-[10px] text-slate-500">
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
          <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
            正在加载助手配置...
          </div>
        ) : showUnconfiguredEmpty ? (
          /* 未配置 AI 洁净引导空态：隐藏黄条、Prompt 卡片与大输入框，单按钮闭环 */
          <div className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <Sparkles className="h-6 w-6" />
            </div>
            <h2 className="text-lg font-bold tracking-tight text-slate-100">
              {isPage ? "OxiHelm 智能助手" : "还没有配置 AI"}
            </h2>
            <p className="mt-2 max-w-sm text-xs leading-relaxed text-slate-400">
              在设置中配置 AI 服务，即可在这里提问、生成 SQL 与排查故障（支持本地 Ollama 免密直连）。
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-5 rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
            >
              配置 AI 服务
            </button>
            <div className="mt-4 flex items-center gap-3 text-[11px] text-slate-500">
              <button
                type="button"
                onClick={() => setMode("sandbox")}
                className="transition hover:text-accent"
              >
                风控演练台
              </button>
              <span>·</span>
              <button
                type="button"
                onClick={() => setBypassUnconfigured(true)}
                className="transition hover:text-slate-300"
              >
                仍进入对话
              </button>
            </div>
          </div>
        ) : (
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 对话内容 / 空态引导 */}
          <div className="flex-1 overflow-y-auto px-4 py-4 text-xs">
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
                          <div className="mt-1 text-[11px] leading-snug text-slate-500">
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
                        <div className="flex items-center justify-between text-[10px] text-slate-500">
                          <span className="inline-flex items-center gap-1 font-medium text-slate-400">
                            <Sparkles className="h-3 w-3 text-accent" />
                            {turn.model ?? "OxiHelm AI"}
                          </span>
                          {turn.elapsedMs !== undefined && <span>{turn.elapsedMs} ms</span>}
                        </div>
                        <div className="whitespace-pre-wrap break-words leading-relaxed text-slate-200">
                          {turn.content}
                        </div>

                        {turn.actions && turn.actions.length > 0 && (
                          <div className="space-y-2 pt-1">
                            {turn.actions.map((act, aIdx) => (
                              <div
                                key={aIdx}
                                className="overflow-hidden rounded-xl border border-slate-800 bg-code"
                              >
                                <div className="flex items-center justify-between border-b border-slate-800 bg-elevated/60 px-2.5 py-1.5">
                                  <span
                                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${riskBadgeClass(
                                      act.assessment.level,
                                    )}`}
                                  >
                                    {act.domain.toUpperCase()} · {act.assessment.summary}
                                  </span>
                                </div>
                                <pre className="max-h-28 overflow-auto p-2.5 font-mono text-[11px] text-slate-100">
                                  {act.command}
                                </pre>
                                <div className="flex items-center justify-end gap-2 border-t border-slate-800/80 bg-panel px-2.5 py-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(act.command);
                                      onNotify("已复制命令");
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-slate-400 hover:bg-elevated hover:text-slate-100"
                                  >
                                    <Copy className="h-3 w-3" />
                                    复制
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleClickRunAction(act)}
                                    className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[10px] font-semibold text-accent-fg hover:bg-accent-hover"
                                  >
                                    <Play className="h-2.5 w-2.5 fill-current" />
                                    执行
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}

                {execResultPreview && (
                  <div className="overflow-hidden rounded-xl border border-accent-border bg-accent-soft/60 p-3">
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-accent">
                      <span className="font-semibold">最近执行输出</span>
                      <button
                        type="button"
                        onClick={() =>
                          void sendChat(
                            "请分析刚才命令的执行结果，并给出结论和下一步建议。",
                            execResultPreview.output,
                          )
                        }
                        className="rounded-md bg-accent px-2 py-0.5 text-[10px] font-medium text-accent-fg hover:bg-accent-hover"
                      >
                        发给 AI 分析
                      </button>
                    </div>
                    <pre className="max-h-40 overflow-auto rounded-lg border border-slate-800 bg-panel p-2.5 font-mono text-[10px] text-slate-100">
                      {execResultPreview.output}
                    </pre>
                  </div>
                )}

                {chatError && (
                  <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-400">
                    {chatError}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 底部悬浮大圆角输入容器 */}
          <div className={`shrink-0 px-4 pb-4 pt-2 ${isPage ? "mx-auto w-full max-w-2xl" : ""}`}>
            <div className="overflow-hidden rounded-2xl border border-slate-700 bg-surface shadow-xs transition focus-within:border-accent">
              <textarea
                rows={isPage ? 3 : 2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendChat();
                  }
                }}
                placeholder="描述你的需求（Enter 发送，Shift+Enter 换行）..."
                className="w-full resize-none bg-transparent px-3.5 py-2.5 text-xs leading-relaxed text-slate-100 outline-none placeholder:text-slate-500"
              />

              <div className="flex items-center justify-between border-t border-slate-800/60 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2 text-[11px] text-slate-500">
                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                    <Database className="h-3 w-3 shrink-0" />
                    <span className="truncate">
                      {activeConnection ? activeConnection.name : "未选连接"}
                    </span>
                  </span>
                  {turns.length > 0 && (
                    <button
                      type="button"
                      onClick={() => handleResetChat(true)}
                      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-slate-500 hover:bg-elevated hover:text-slate-200"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>清空</span>
                    </button>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[10px] text-slate-400">
                    {aiConfig ? aiConfig.model : "加载中..."}
                  </span>
                  <button
                    type="button"
                    aria-label="发送"
                    disabled={sending || !prompt.trim()}
                    onClick={() => void sendChat()}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-accent text-accent-fg transition hover:bg-accent-hover disabled:opacity-40"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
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
                  className="rounded-full border border-slate-700 bg-panel px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-accent hover:text-accent"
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
              <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-[11px] text-slate-500">
                点击上方按钮验证 L0 / L1 / L2 安全拦截弹窗
              </div>
            ) : (
              <div className="space-y-2">
                {auditLogs.map((log, i) => (
                  <div
                    key={i}
                    className="rounded-xl border border-slate-800 bg-surface p-2.5 text-[11px]"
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
          dragStartRef.current = { x: e.clientX, w: drawerWidth };
          document.body.style.cursor = "col-resize";
        }}
        className="absolute bottom-0 left-0 top-0 z-10 w-1 cursor-col-resize transition hover:bg-accent/40"
      />
      {shellContent}
    </aside>
  );
}
