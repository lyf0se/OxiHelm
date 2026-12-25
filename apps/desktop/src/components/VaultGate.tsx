import { useState } from "react";
import { ArrowRight, Eye, EyeOff, KeyRound, Lock, ShieldCheck, Sparkles } from "lucide-react";
import { OxiHelmLogo } from "./OxiHelmLogo";
import { Button } from "./ui";
import type { VaultStatus } from "../types/oxihelm";

interface VaultGateProps {
  vault: VaultStatus;
  onInitialize: (password: string) => Promise<void>;
  onUnlock: (password: string) => Promise<void>;
}

/**
 * 零知识本地加密保险库门禁：全屏建筑微点阵背景 + 旗舰双栏安全金库卡片（含本地加密管线视觉）。
 */
export function VaultGate({ vault, onInitialize, onUnlock }: VaultGateProps) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isInit = !vault.initialized;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 6) {
      setError("主密码长度不能少于 6 位");
      return;
    }
    if (isInit && password !== confirmPassword) {
      setError("两次输入的主密码不一致");
      return;
    }

    setSubmitting(true);
    try {
      if (isInit) {
        await onInitialize(password);
      } else {
        await onUnlock(password);
      }
      setPassword("");
      setConfirmPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="oxi-velvet-stage flex flex-1 items-center justify-center overflow-auto bg-canvas p-6">
      <div className="oxi-shadow-popover grid w-full max-w-4xl grid-cols-1 overflow-hidden rounded-3xl border border-slate-800/90 bg-surface md:grid-cols-12">
        {/* 左侧曜石安全背板（自带几何同心光环 SVG 装饰与三步本地加密流水线） */}
        <div className="relative flex flex-col justify-between overflow-hidden bg-gradient-to-br from-[#0E131B] via-[#0B0F17] to-[#080A0F] p-8 text-white md:col-span-5">
          {/* 原创几何航标光环纹样 */}
          <svg
            aria-hidden="true"
            viewBox="0 0 280 280"
            className="pointer-events-none absolute -right-16 -top-16 h-64 w-64 text-teal-400/12"
          >
            <circle cx="140" cy="140" r="110" fill="none" stroke="currentColor" strokeWidth="1" />
            <circle
              cx="140"
              cy="140"
              r="76"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray="4 6"
            />
            <circle cx="140" cy="140" r="42" fill="none" stroke="currentColor" strokeWidth="1" />
            <line x1="140" y1="16" x2="140" y2="264" stroke="currentColor" strokeWidth="0.75" />
            <line x1="16" y1="140" x2="264" y2="140" stroke="currentColor" strokeWidth="0.75" />
          </svg>

          <div className="relative space-y-6">
            <div className="flex items-center gap-3.5">
              <OxiHelmLogo className="h-11 w-11 shrink-0" />
              <div>
                <div className="text-xl font-bold tracking-tight text-white">OxiHelm</div>
                <div className="text-xs text-teal-300/75">锈舵 · 本地优先开发运维工作台</div>
              </div>
            </div>

            <p className="text-ui-sm leading-relaxed text-white/75">
              把数据库、SSH/SFTP、Docker、抓包压测、本地软件服务与 AI 风控统一收敛在零知识加密桌面环境中。
            </p>

            {/* 加密管线可视化 */}
            <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3.5">
              <div className="mb-2.5 text-2xs font-semibold tracking-wide text-white/55">
                本地零知识密钥管线
              </div>
              <div className="flex items-center justify-between gap-1 font-mono text-2xs">
                <span className="rounded-lg border border-white/12 bg-white/8 px-2 py-1 text-white/90">
                  主密码
                </span>
                <ArrowRight className="h-3 w-3 shrink-0 text-teal-400" />
                <span className="rounded-lg border border-teal-400/30 bg-teal-500/15 px-2 py-1 text-teal-300">
                  Argon2id
                </span>
                <ArrowRight className="h-3 w-3 shrink-0 text-teal-400" />
                <span className="rounded-lg border border-emerald-400/30 bg-emerald-500/15 px-2 py-1 text-emerald-300">
                  AES-256
                </span>
              </div>
            </div>

            <div className="space-y-2.5 text-xs text-white/75">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="h-4 w-4 shrink-0 text-teal-400" />
                <span>纯本地派生会话密钥，锁定时自动内存清零</span>
              </div>
              <div className="flex items-center gap-2.5">
                <Lock className="h-4 w-4 shrink-0 text-teal-400" />
                <span>支持 .oxhvault 端到端加密备份与原子密码轮换</span>
              </div>
              <div className="flex items-center gap-2.5">
                <Sparkles className="h-4 w-4 shrink-0 text-teal-400" />
                <span>开源零遥测 · 无连接数限制 · 无需云端账号</span>
              </div>
            </div>
          </div>

          <div className="relative mt-8 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-xs">
            <div className="font-medium text-white/80">本地数据目录</div>
            <div className="mt-1 break-words font-mono text-2xs leading-relaxed text-white/55">
              {vault.dataDir}
            </div>
          </div>
        </div>

        {/* 右侧纯净解锁 / 初始化表单区 */}
        <div className="flex flex-col justify-center p-8 md:col-span-7 md:p-11">
          <div className="mb-7">
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-accent-border bg-accent-soft px-2.5 py-0.5 font-mono text-2xs font-semibold text-accent">
              <Lock className="h-3 w-3" />
              {isInit ? "首次初始化" : "安全门禁"}
            </div>
            <h2 className="text-2xl font-bold tracking-tight text-slate-100">
              {isInit ? "初始化本地零知识加密保险库" : "解锁 OxiHelm 安全保险库"}
            </h2>
            <p className="mt-2 text-ui-sm leading-relaxed text-slate-400">
              {isInit
                ? "首次启动请设置主密码，用于派生本地加密密钥，请务必妥善保管。"
                : "输入你的主密码以派生会话密钥并加载已加密的本地连接。"}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-200">
                主密码（至少 6 位）
              </label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3.5 top-3 h-4 w-4 text-slate-500" />
                <input
                  type={showPwd ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={isInit ? "请设置一个高强度主密码" : "请输入主密码以解锁本地连接"}
                  className="h-11 w-full rounded-xl border border-slate-700 bg-panel pl-10 pr-10 text-sm text-slate-100 placeholder:text-slate-500 outline-none transition-colors duration-150 focus:border-accent"
                  autoFocus
                />
                <button
                  type="button"
                  aria-label={showPwd ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPwd((v) => !v)}
                  className="absolute right-3 top-3 cursor-pointer rounded p-0.5 text-slate-500 transition-colors hover:text-slate-200"
                >
                  {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {isInit && (
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-200">
                  确认主密码
                </label>
                <input
                  type={showPwd ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="再次输入主密码"
                  className="h-11 w-full rounded-xl border border-slate-700 bg-panel px-3.5 text-sm text-slate-100 placeholder:text-slate-500 outline-none transition-colors duration-150 focus:border-accent"
                />
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-400">
                {error}
              </div>
            )}

            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={submitting}
              className="mt-2 h-11 w-full text-sm"
            >
              {submitting
                ? "正在执行 Argon2id 密钥派生..."
                : isInit
                  ? "创建并解锁保险库"
                  : "验证主密码并解锁"}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
