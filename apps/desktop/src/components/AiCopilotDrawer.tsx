import { useEffect, useState } from "react";
import {
  Bot,
  MessageSquare,
  Play,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { oxiBridge } from "../lib/bridge";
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
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

interface ChatTurn extends AiChatMessage {
  model?: string;
  elapsedMs?: number;
  actions?: AiSuggestedAction[];
  execOutput?: string;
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

const QUICK_PROMPTS = [
  "检查服务器磁盘、内存与运行中的服务",
  "帮我写一条安全的 SQLite 查询最近 20 条记录",
  "找出 Redis 中常用的健康检查只读命令",
];

function riskBadgeClass(level: RiskAssessment["level"]): string {
  if (level === "l2_destructive") return "bg-red-500/15 text-red-300 border-red-500/30";
  if (level === "l1_write_change") return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
}

/**
 * 右侧可折叠 AI 安全助手抽屉：支持 BYOK 真实对话执行闭环 + 离线风控演练台。
 */
export function AiCopilotDrawer({
  connections,
  activeConnection,
  aiConfigTick = 0,
  onOpenSettings,
  onNotify,
  onClose,
}: AiCopilotDrawerProps) {
  const [mode, setMode] = useState<"chat" | "sandbox">("chat");
  const [aiConfig, setAiConfig] = useState<AiConfigView | null>(null);

  // 对话模式状态
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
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
    void oxiBridge.aiGetConfig().then(setAiConfig).catch(() => {});
  }, [aiConfigTick]);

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
      setChatError("请先在左侧选择一个目标连接（SQLite / MySQL / Redis / SSH）后再执行建议命令");
      return;
    }
    setChatError(null);
    try {
      let summary = "";
      if (action.domain === "shell") {
        if (activeConnection.kind !== "ssh") {
          throw new Error("当前选中的连接不是 SSH 服务器，请先在左侧切换到 SSH 连接");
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
        if (activeConnection.kind !== "mysql" && activeConnection.kind !== "sqlite") {
          throw new Error("当前选中的连接不是 SQLite/MySQL，请先在左侧切换连接");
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
          throw new Error("当前选中的连接不是 Redis，请先在左侧切换连接");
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

  const needsKey =
    aiConfig !== null && aiConfig.provider !== "ollama" && !aiConfig.hasApiKey;

  return (
    <aside className="flex w-96 shrink-0 flex-col border-l border-slate-800 bg-[#13161C]">
      {/* 头部标题与关闭 */}
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-[#E06C3A]" />
          <span className="text-sm font-semibold text-slate-100">AI 安全助手（BYOK）</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="前往设置配置大模型 Key"
            onClick={onOpenSettings}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <Settings className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 模式切换 */}
      <div className="flex shrink-0 gap-1 border-b border-slate-800 bg-[#11141A] p-2 text-xs">
        <button
          type="button"
          onClick={() => setMode("chat")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition ${
            mode === "chat"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800/70"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          AI 对话助手
        </button>
        <button
          type="button"
          onClick={() => setMode("sandbox")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition ${
            mode === "sandbox"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800/70"
          }`}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          风控演练台
        </button>
      </div>

      {mode === "chat" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 当前上下文与模型状态条 */}
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800/80 px-3 py-1.5 text-[11px] text-slate-400">
            <span className="truncate">
              目标：
              <strong className="text-slate-200">
                {activeConnection ? activeConnection.name : "未选中连接"}
              </strong>
            </span>
            <span className="shrink-0 font-mono text-[10px] text-[#E06C3A]">
              {aiConfig ? aiConfig.model : "加载中..."}
            </span>
          </div>

          {needsKey && (
            <div className="m-3 mb-0 flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
              <span>尚未配置 API Key（Ollama 本地免填）</span>
              <button
                type="button"
                onClick={onOpenSettings}
                className="shrink-0 rounded bg-amber-500/20 px-2 py-1 font-medium text-amber-100 hover:bg-amber-500/30"
              >
                去配置
              </button>
            </div>
          )}

          {/* 对话消息列表 */}
          <div className="flex-1 space-y-3 overflow-y-auto p-3 text-xs">
            {turns.length === 0 && (
              <div className="space-y-3">
                <div className="rounded-xl border border-slate-800 bg-[#0F1115] p-3 leading-relaxed text-slate-400">
                  向 AI 描述你的排错、SQL 查询或 Redis 需求。它生成的每条建议命令都会经 Rust
                  风控引擎定级，点击「执行」须二次确认后才触达目标。
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-500">快捷提问</div>
                  {QUICK_PROMPTS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendChat(q)}
                      className="block w-full rounded-lg border border-slate-800 bg-[#161920] px-3 py-2 text-left text-[11px] text-slate-300 hover:border-[#E06C3A]/50 hover:text-white"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {turns.map((turn, idx) => (
              <div
                key={idx}
                className={`rounded-xl border p-3 ${
                  turn.role === "user"
                    ? "ml-6 border-[#E06C3A]/30 bg-[#E06C3A]/10 text-slate-100"
                    : "border-slate-800 bg-[#0F1115] text-slate-200"
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>{turn.role === "user" ? "我" : `AI · ${turn.model ?? ""}`}</span>
                  {turn.elapsedMs !== undefined && <span>{turn.elapsedMs} ms</span>}
                </div>
                <div className="whitespace-pre-wrap break-words leading-relaxed">
                  {turn.content}
                </div>

                {turn.actions && turn.actions.length > 0 && (
                  <div className="mt-2.5 space-y-2 border-t border-slate-800 pt-2">
                    <div className="text-[10px] font-medium text-slate-400">
                      已识别可执行建议（强制经本地风控确认）：
                    </div>
                    {turn.actions.map((act, aIdx) => (
                      <div
                        key={aIdx}
                        className="rounded-lg border border-slate-800 bg-[#161920] p-2"
                      >
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[9px] font-medium ${riskBadgeClass(
                              act.assessment.level,
                            )}`}
                          >
                            {act.domain.toUpperCase()} · {act.assessment.summary}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleClickRunAction(act)}
                            className="flex shrink-0 items-center gap-1 rounded bg-[#E06C3A] px-2 py-0.5 text-[10px] font-medium text-white hover:bg-[#ea7d4f]"
                          >
                            <Play className="h-2.5 w-2.5" />
                            执行
                          </button>
                        </div>
                        <pre className="max-h-24 overflow-auto font-mono text-[10px] text-slate-200">
                          {act.command}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}

            {execResultPreview && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3">
                <div className="mb-1 flex items-center justify-between text-[10px] text-emerald-300">
                  <span className="font-semibold">最近执行输出</span>
                  <button
                    type="button"
                    onClick={() =>
                      void sendChat(
                        "请分析刚才命令的执行结果，并给出结论和下一步建议。",
                        execResultPreview.output,
                      )
                    }
                    className="rounded bg-emerald-500/20 px-2 py-0.5 text-emerald-200 hover:bg-emerald-500/30"
                  >
                    发给 AI 分析
                  </button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-black/40 p-2 font-mono text-[10px] text-slate-100">
                  {execResultPreview.output}
                </pre>
              </div>
            )}

            {chatError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-300">
                {chatError}
              </div>
            )}
          </div>

          {/* 底部输入框 */}
          <div className="shrink-0 border-t border-slate-800 bg-[#11141A] p-3">
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendChat();
                }
              }}
              placeholder="描述你的需求（Enter 发送，Shift+Enter 换行）..."
              className="w-full resize-none rounded-lg border border-slate-700 bg-[#0B0D11] p-2 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
            />
            <div className="mt-2 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  setTurns([]);
                  setExecResultPreview(null);
                  setChatError(null);
                }}
                className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300"
              >
                <Trash2 className="h-3 w-3" />
                清空对话
              </button>
              <button
                type="button"
                disabled={sending || !prompt.trim()}
                onClick={() => void sendChat()}
                className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {sending ? "思考中..." : "发送"}
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* ========================= 风控演练台 ========================= */
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <div className="rounded-xl border border-[#E06C3A]/30 bg-[#E06C3A]/10 p-3 text-xs leading-relaxed text-slate-200">
            <div className="mb-1 flex items-center gap-1.5 font-semibold text-[#E06C3A]">
              <ShieldCheck className="h-4 w-4" />
              Rust 三级风控护栏离线演练
            </div>
            可在这里安全模拟各类高危 SQL、Shell 或 Redis 命令，验证本地 AST 与规则引擎拦截效果。
          </div>

          <div>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-400">
              <Sparkles className="h-3.5 w-3.5 text-[#E06C3A]" />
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
                  className="rounded-md border border-slate-700 bg-[#0F1115] px-2 py-1 text-[11px] text-slate-300 hover:border-[#E06C3A] hover:text-white"
                >
                  {sample.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2.5 rounded-xl border border-slate-800 bg-[#0F1115] p-3">
            <div className="grid grid-cols-2 gap-2">
              <select
                value={domain}
                onChange={(e) => setDomain(e.target.value as ActionDomain)}
                className="rounded-lg border border-slate-700 bg-[#161920] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
              >
                <option value="sql">SQL 语句</option>
                <option value="shell">Shell 终端</option>
                <option value="redis">Redis 命令</option>
                <option value="http">HTTP 请求</option>
              </select>
              <select
                value={env}
                onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
                className="rounded-lg border border-slate-700 bg-[#161920] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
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
              className="w-full rounded-lg border border-slate-700 bg-[#161920] px-2.5 py-1.5 text-xs text-slate-200 outline-none focus:border-[#E06C3A]"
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
              className="w-full resize-none rounded-lg border border-slate-700 bg-[#161920] p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
            />

            <button
              type="button"
              onClick={() => void handleEvaluateSandbox()}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#E06C3A] py-2 text-xs font-medium text-white hover:bg-[#ea7d4f]"
            >
              <Play className="h-3.5 w-3.5" />
              运行 Rust 风控预检并触发确认闭环
            </button>
          </div>

          <div>
            <div className="mb-2 text-xs font-medium text-slate-400">本地演练记录</div>
            {auditLogs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 p-3 text-center text-[11px] text-slate-500">
                点击上方按钮验证 L0 / L1 / L2 安全拦截弹窗
              </div>
            ) : (
              <div className="space-y-2">
                {auditLogs.map((log, i) => (
                  <div
                    key={i}
                    className="rounded-lg border border-slate-800 bg-[#0F1115] p-2.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between text-slate-400">
                      <span className="font-mono">{log.time}</span>
                      <span className="font-medium text-[#E06C3A]">{log.decision}</span>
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
    </aside>
  );
}
