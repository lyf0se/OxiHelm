import { useState } from "react";
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, Sparkles } from "lucide-react";
import { OxiHelmLogo } from "./OxiHelmLogo";
import type { VaultStatus } from "../types/oxihelm";

interface VaultGateProps {
  vault: VaultStatus;
  onInitialize: (password: string) => Promise<void>;
  onUnlock: (password: string) => Promise<void>;
}

/**
 * 零知识本地加密保险库门禁：左右双栏建筑感设计（深曜石品牌安全面板 + 纯净解锁表单）。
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
    <div className="flex flex-1 items-center justify-center overflow-auto bg-canvas p-6">
      <div className="grid w-full max-w-3xl grid-cols-1 overflow-hidden rounded-3xl border border-slate-800 bg-surface shadow-xl md:grid-cols-12">
        {/* 左侧深海青黛品牌安全面板（固定深底，显式使用白阶文字避免浅色反色变量干扰） */}
        <div className="flex flex-col justify-between bg-gradient-to-br from-[#0F2329] via-[#101B26] to-[#0C131D] p-8 text-white md:col-span-5">
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <OxiHelmLogo className="h-11 w-11 shrink-0" />
              <div>
                <div className="text-lg font-bold tracking-tight text-white">OxiHelm</div>
                <div className="text-xs text-white/55">锈舵 · 精工航海控制台</div>
              </div>
            </div>

            <p className="text-sm leading-relaxed text-white/75">
              把数据库、SSH/SFTP、容器、抓包压测、本地服务与 AI 风控统一收敛在零知识加密桌面工作台中。
            </p>

            <div className="space-y-2.5 border-t border-white/10 pt-4 text-xs text-white/75">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="h-4 w-4 shrink-0 text-teal-400" />
                <span>Argon2id 抗暴力密钥派生</span>
              </div>
              <div className="flex items-center gap-2.5">
                <Lock className="h-4 w-4 shrink-0 text-teal-400" />
                <span>AES-256-GCM 本地凭证全加密</span>
              </div>
              <div className="flex items-center gap-2.5">
                <Sparkles className="h-4 w-4 shrink-0 text-teal-400" />
                <span>零遥测 · 密钥永不出本机内存</span>
              </div>
            </div>
          </div>

          <div className="mt-8 rounded-xl border border-white/10 bg-white/5 p-3 text-xs">
            <div className="font-medium text-white/80">本地数据目录</div>
            <div className="mt-1 break-all font-mono text-[11px] leading-relaxed text-white/50">
              {vault.dataDir}
            </div>
          </div>
        </div>

        {/* 右侧纯净解锁 / 初始化表单区 */}
        <div className="flex flex-col justify-center p-8 md:col-span-7 md:p-10">
          <div className="mb-6">
            <h2 className="text-2xl font-bold tracking-tight text-slate-100">
              {isInit ? "初始化本地零知识加密保险库" : "解锁 OxiHelm 安全保险库"}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-500">
              {isInit
                ? "首次启动请设置主密码，用于派生本地加密密钥，请务必妥善保管。"
                : "输入你的主密码以派生会话密钥并加载已加密的本地连接。"}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="mb-1.5 block text-sm font-medium text-slate-200">
                主密码（至少 6 位）
              </label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                <input
                  type={showPwd ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={isInit ? "请设置一个高强度主密码" : "请输入主密码以解锁本地连接"}
                  className="w-full rounded-xl border border-slate-700 bg-panel py-2.5 pl-9 pr-10 text-sm text-slate-100 outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/15"
                  autoFocus
                />
                <button
                  type="button"
                  aria-label={showPwd ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPwd((v) => !v)}
                  className="absolute right-2.5 top-2.5 rounded p-0.5 text-slate-500 hover:text-slate-200"
                >
                  {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {isInit && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-200">
                  确认主密码
                </label>
                <input
                  type={showPwd ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="再次输入主密码"
                  className="w-full rounded-xl border border-slate-700 bg-panel px-3.5 py-2.5 text-sm text-slate-100 outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/15"
                />
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-500">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="mt-2 w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-accent-fg shadow-xs transition hover:bg-accent-hover disabled:opacity-50"
            >
              {submitting
                ? "正在执行 Argon2id 密钥派生..."
                : isInit
                  ? "创建并解锁保险库"
                  : "验证主密码并解锁"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
