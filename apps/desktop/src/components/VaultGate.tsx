import { useState } from "react";
import { KeyRound, Lock, ShieldCheck } from "lucide-react";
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
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-[#161920] p-7 shadow-2xl">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#E06C3A]/15 text-[#E06C3A] ring-1 ring-[#E06C3A]/30">
            {isInit ? <ShieldCheck className="h-6 w-6" /> : <Lock className="h-6 w-6" />}
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-100">
              {isInit ? "初始化本地零知识加密保险库" : "解锁 OxiHelm 安全保险库"}
            </h2>
            <p className="text-xs text-slate-400">
              Argon2id 密钥派生 · AES-256-GCM 凭证加密 · 数据永不上传云端
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              主密码（至少 6 位）
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isInit ? "请设置一个高强度主密码" : "请输入主密码以解锁本地连接"}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] py-2 pl-9 pr-3 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
                autoFocus
              />
            </div>
          </div>

          {isInit && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                确认主密码
              </label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次输入主密码"
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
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
            className="w-full rounded-lg bg-[#E06C3A] py-2.5 text-sm font-medium text-white transition hover:bg-[#ea7d4f] disabled:opacity-50"
          >
            {submitting
              ? "正在执行 Argon2id 密钥派生..."
              : isInit
                ? "创建并解锁保险库"
                : "验证主密码并解锁"}
          </button>
        </form>

        <div className="mt-5 rounded-lg border border-slate-800 bg-[#0F1115]/80 p-3 text-[11px] leading-relaxed text-slate-400">
          <div className="font-medium text-slate-300">本地数据目录（零遥测）</div>
          <div className="mt-1 break-all font-mono text-slate-500">{vault.dataDir}</div>
        </div>
      </div>
    </div>
  );
}
