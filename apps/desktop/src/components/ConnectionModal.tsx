import { useState } from "react";
import { Lock, X } from "lucide-react";
import type {
  ConnectionKind,
  ConnectionSummary,
  EnvironmentTag,
  SaveConnectionInput,
} from "../types/oxihelm";

interface ConnectionModalProps {
  initial?: ConnectionSummary | null;
  onClose: () => void;
  onSave: (input: SaveConnectionInput) => Promise<void>;
}

const DEFAULT_PORTS: Record<ConnectionKind, number> = {
  mysql: 3306,
  postgres: 5432,
  redis: 6379,
  ssh: 22,
  sqlite: 0,
  http_env: 443,
};

const KIND_OPTIONS: { value: ConnectionKind; label: string }[] = [
  { value: "mysql", label: "MySQL / MariaDB" },
  { value: "sqlite", label: "SQLite 本地库" },
  { value: "redis", label: "Redis 缓存" },
  { value: "ssh", label: "SSH / SFTP 服务器" },
  { value: "http_env", label: "HTTP API 环境" },
  { value: "postgres", label: "PostgreSQL" },
];

const ENV_OPTIONS: { value: EnvironmentTag; label: string; color: string }[] = [
  { value: "dev", label: "开发环境 (DEV)", color: "#10B981" },
  { value: "test", label: "测试环境 (TEST)", color: "#3B82F6" },
  { value: "staging", label: "预发环境 (STAGING)", color: "#F59E0B" },
  { value: "prod", label: "生产环境 (PROD · 红线保护)", color: "#EF4444" },
];

/**
 * 新建/编辑连接弹窗，所有敏感凭证交由 Rust AES-256-GCM 加密后持久化。
 */
export function ConnectionModal({
  initial,
  onClose,
  onSave,
}: ConnectionModalProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<ConnectionKind>(initial?.kind ?? "mysql");
  const [env, setEnv] = useState<EnvironmentTag>(initial?.env ?? "dev");
  const [host, setHost] = useState(initial?.host ?? "127.0.0.1");
  const [port, setPort] = useState<number>(initial?.port ?? DEFAULT_PORTS.mysql);
  const [username, setUsername] = useState(initial?.username ?? "root");
  const [database, setDatabase] = useState(initial?.database ?? "");
  const [secretPayload, setSecretPayload] = useState("");
  const [sshAuthType, setSshAuthType] = useState<"password" | "private_key">("password");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleKindChange = (nextKind: ConnectionKind) => {
    setKind(nextKind);
    if (!initial) {
      setPort(DEFAULT_PORTS[nextKind]);
      if (nextKind === "sqlite") {
        setHost("./local.db");
        setUsername("");
      } else if (nextKind === "http_env") {
        setHost("https://api.example.com");
        setUsername("");
      } else if (nextKind === "redis") {
        setHost("127.0.0.1");
        setUsername("");
      } else {
        setHost("127.0.0.1");
        setUsername("root");
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const envColor = ENV_OPTIONS.find((item) => item.value === env)?.color;
      let finalSecret: string | null = secretPayload.length > 0 ? secretPayload : null;
      if (kind === "ssh" && sshAuthType === "private_key" && secretPayload.trim().length > 0) {
        finalSecret = JSON.stringify({
          authType: "private_key",
          privateKey: secretPayload.trim(),
          passphrase: sshPassphrase.length > 0 ? sshPassphrase : null,
        });
      }
      await onSave({
        id: initial?.id ?? null,
        name,
        kind,
        env,
        host,
        port: Number(port) || 0,
        username: username.trim() || null,
        database: database.trim() || null,
        color: envColor ?? "#E06C3A",
        notes: notes.trim() || null,
        secretPayload: finalSecret,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#161920] shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <h3 className="text-base font-semibold text-slate-100">
            {initial ? "编辑连接配置" : "新建连接（本地加密保存）"}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">连接类型</label>
              <select
                value={kind}
                onChange={(e) => handleKindChange(e.target.value as ConnectionKind)}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              >
                {KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">所属环境（关联风控等级）</label>
              <select
                value={env}
                onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              >
                {ENV_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs text-slate-400">连接名称 *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：本地测试 MySQL / 线上香港节点"
              className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
            />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="mb-1 block text-xs text-slate-400">
                {kind === "sqlite"
                  ? "本地数据库文件路径 *"
                  : kind === "http_env"
                    ? "Base URL *"
                    : "主机地址 *"}
              </label>
              <input
                type="text"
                required
                value={host}
                onChange={(e) => setHost(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">端口</label>
              <input
                type="number"
                min={0}
                max={65535}
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">用户名（可选）</label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">默认库 / DB 索引（可选）</label>
              <input
                type="text"
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
                placeholder={kind === "redis" ? "0" : "orders"}
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-xs text-slate-400">
                <Lock className="h-3.5 w-3.5 text-[#E06C3A]" />
                {kind === "ssh"
                  ? "SSH 认证凭证（AES-256-GCM 加密保存）"
                  : "密码 / API Token（AES-256-GCM 加密保存）"}
              </label>
              {kind === "ssh" && (
                <div className="flex rounded-md border border-slate-700 bg-[#0F1115] p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => {
                      setSshAuthType("password");
                      setSecretPayload("");
                    }}
                    className={`rounded px-2 py-0.5 ${
                      sshAuthType === "password"
                        ? "bg-[#E06C3A] text-white"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    密码
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSshAuthType("private_key");
                      setSecretPayload("");
                    }}
                    className={`rounded px-2 py-0.5 ${
                      sshAuthType === "private_key"
                        ? "bg-[#E06C3A] text-white"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    私钥 (PEM)
                  </button>
                </div>
              )}
            </div>
            {kind === "ssh" && sshAuthType === "private_key" ? (
              <div className="space-y-2">
                <textarea
                  rows={4}
                  value={secretPayload}
                  onChange={(e) => setSecretPayload(e.target.value)}
                  placeholder={
                    initial?.hasSecret
                      ? "留空则保留已加密凭证不变；如需更换请粘贴完整 PEM 私钥"
                      : "粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 完整内容"
                  }
                  className="w-full rounded-lg border border-slate-700 bg-[#0F1115] p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                />
                <input
                  type="password"
                  value={sshPassphrase}
                  onChange={(e) => setSshPassphrase(e.target.value)}
                  placeholder="私钥口令 Passphrase（若无加密可留空）"
                  className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                />
              </div>
            ) : (
              <input
                type="password"
                value={secretPayload}
                onChange={(e) => setSecretPayload(e.target.value)}
                placeholder={
                  initial?.hasSecret
                    ? "留空则保留已加密凭证不变"
                    : "输入密码或 Token，绝不以明文落盘"
                }
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs text-slate-400">备注（可选）</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="例如：需经跳板机访问 / 核心交易库"
              className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#E06C3A]"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-[#E06C3A] px-4 py-2 text-sm font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
            >
              {saving ? "加密保存中..." : "加密保存连接"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
