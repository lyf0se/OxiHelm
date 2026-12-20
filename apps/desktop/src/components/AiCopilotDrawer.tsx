import { useState } from "react";
import { Bot, Play, ShieldCheck, Sparkles, X } from "lucide-react";
import { oxiBridge } from "../lib/bridge";
import type {
  ActionDomain,
  ConnectionSummary,
  EnvironmentTag,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";
import { RiskConfirmModal } from "./RiskConfirmModal";

interface AiCopilotDrawerProps {
  connections: ConnectionSummary[];
  onClose: () => void;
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

/**
 * 右侧可折叠 AI 助手抽屉（Phase 0 内置实时 Rust 三级风控验证闭环，Phase 1 接入 BYOK 对话）。
 */
export function AiCopilotDrawer({ connections, onClose }: AiCopilotDrawerProps) {
  const [domain, setDomain] = useState<ActionDomain>("sql");
  const [env, setEnv] = useState<EnvironmentTag>("dev");
  const [targetName, setTargetName] = useState("local_mysql");
  const [command, setCommand] = useState(DEMO_SAMPLES[1].command);
  const [pendingRequest, setPendingRequest] = useState<RiskAssessInput | null>(null);
  const [pendingAssessment, setPendingAssessment] = useState<RiskAssessment | null>(null);
  const [auditLogs, setAuditLogs] = useState<
    { time: string; level: string; command: string; decision: string }[]
  >([]);

  const handleEvaluate = async () => {
    const req: RiskAssessInput = {
      domain,
      command,
      env,
      targetName: targetName.trim() || "default_target",
    };
    const res = await oxiBridge.assessCommandRisk(req);
    setPendingRequest(req);
    setPendingAssessment(res);
  };

  const recordDecision = (decision: string) => {
    if (!pendingRequest || !pendingAssessment) return;
    setAuditLogs((prev) => [
      {
        time: new Date().toLocaleTimeString(),
        level: pendingAssessment.level,
        command: pendingRequest.command,
        decision,
      },
      ...prev.slice(0, 7),
    ]);
    setPendingRequest(null);
    setPendingAssessment(null);
  };

  return (
    <aside className="flex w-96 shrink-0 flex-col border-l border-slate-800 bg-[#13161C]">
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-[#E06C3A]" />
          <span className="text-sm font-semibold text-slate-100">AI 安全助手（BYOK）</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div className="rounded-xl border border-[#E06C3A]/30 bg-[#E06C3A]/10 p-3 text-xs leading-relaxed text-slate-200">
          <div className="mb-1 flex items-center gap-1.5 font-semibold text-[#E06C3A]">
            <ShieldCheck className="h-4 w-4" />
            Rust 三级风控护栏已在线
          </div>
          所有由 AI 生成的 SQL、Shell、Redis、HTTP 命令在触达目标前，都会经过本地
          <code className="mx-1 rounded bg-black/30 px-1">oxihelm-ai</code>
          静态 AST/规则引擎定级拦截。
        </div>

        <div>
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-400">
            <Sparkles className="h-3.5 w-3.5 text-[#E06C3A]" />
            快捷风控场景体验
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
            onClick={handleEvaluate}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#E06C3A] py-2 text-xs font-medium text-white hover:bg-[#ea7d4f]"
          >
            <Play className="h-3.5 w-3.5" />
            运行 Rust 风控预检并触发确认闭环
          </button>
        </div>

        <div>
          <div className="mb-2 text-xs font-medium text-slate-400">本地审计记录</div>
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

      {pendingRequest && pendingAssessment && (
        <RiskConfirmModal
          request={pendingRequest}
          assessment={pendingAssessment}
          onCancel={() => recordDecision("已安全拦截取消")}
          onConfirm={() => recordDecision("人工复核通过（模拟放行）")}
        />
      )}
    </aside>
  );
}
