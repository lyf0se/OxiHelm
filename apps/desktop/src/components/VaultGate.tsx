import { useState } from "react";
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck } from "lucide-react";
import type { VaultStatus } from "../types/oxihelm";

interface VaultGateProps {
  vault: VaultStatus;
  onInitialize: (password: string) => Promise<void>;
  onUnlock: (password: string) => Promise<void>;
}

/**
 * 零知识本地加密保险库初始化与解锁门禁组件。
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
    <div className="relative flex flex-1 items-center justify-center overflow-hidden bg-canvas p-6">
      <div className="oxi-hero-glow pointer-events-none absolute inset-0" />
      <div className="relative w-full max-w-md rounded-2xl border border-slate-800 bg-surface p-7 shadow-lg">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-white shadow-sm">
            {isInit ? <ShieldCheck className="h-6 w-6" /> : <Lock className="h-6 w-6" />}
          </div>
          <h2 className="text-lg font-bold tracking-tight text-slate-100">
            {isInit ? "初始化本地零知识加密保险库" : "解锁 OxiHelm 安全保险库"}
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
            Argon2id 密钥派生 · AES-256-GCM 凭证加密 · 数据永不上传云端
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              主密码（至少 6 位）
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                type={showPwd ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isInit ? "请设置一个高强度主密码" : "请输入主密码以解锁本地连接"}
                className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-9 pr-10 text-sm text-slate-100 outline-none transition focus:border-accent"
                autoFocus
              />
              <button
                type="button"
                aria-label={showPwd ? "隐藏密码" : "显示密码"}
                onClick={() => setShowPwd((v) => !v)}
                className="absolute right-2.5 top-2 rounded p-0.5 text-slate-500 hover:text-slate-200"
              >
                {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {isInit && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                确认主密码
              </label>
              <input
                type={showPwd ? "text" : "password"}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次输入主密码"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-accent"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-white transition hover:bg-accent-hover disabled:opacity-50"
          >
            {submitting
              ? "正在执行 Argon2id 密钥派生..."
              : isInit
                ? "创建并解锁保险库"
                : "验证主密码并解锁"}
          </button>
        </form>

        <div className="mt-5 rounded-xl border border-slate-800 bg-elevated/70 p-3 text-[11px] leading-relaxed text-slate-400">
          <div className="font-medium text-slate-300">本地数据目录（零遥测）</div>
          <div className="mt-1 break-all font-mono text-slate-500">{vault.dataDir}</div>
        </div>
      </div>
    </div>
  );
}
