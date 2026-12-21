import { useMemo, useState } from "react";
import {
  Check,
  Database,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  Layers,
  Lock,
  Search,
  Server,
  Terminal,
  X,
} from "lucide-react";
import type {
  ConnectionKind,
  ConnectionSummary,
  EnvironmentTag,
  SaveConnectionInput,
} from "../types/oxihelm";

interface ConnectionModalProps {
  initial?: ConnectionSummary | null;
  defaultKind?: ConnectionKind;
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

interface KindMeta {
  value: ConnectionKind;
  label: string;
  shortLabel: string;
  desc: string;
  group: "database" | "server";
  badgeBg: string;
  icon: typeof Database;
}

const KIND_METAS: KindMeta[] = [
  {
    value: "mysql",
    label: "MySQL / MariaDB",
    shortLabel: "MySQL",
    desc: "关系型数据库",
    group: "database",
    badgeBg: "#16A34A",
    icon: Database,
  },
  {
    value: "postgres",
    label: "PostgreSQL",
    shortLabel: "PostgreSQL",
    desc: "开源对象关系库",
    group: "database",
    badgeBg: "#2563EB",
    icon: Database,
  },
  {
    value: "sqlite",
    label: "SQLite 本地库",
    shortLabel: "SQLite",
    desc: "本地嵌入式文件库",
    group: "database",
    badgeBg: "#0891B2",
    icon: HardDrive,
  },
  {
    value: "redis",
    label: "Redis 缓存",
    shortLabel: "Redis",
    desc: "键值与内存数据结构",
    group: "database",
    badgeBg: "#E11D48",
    icon: Layers,
  },
  {
    value: "ssh",
    label: "SSH / SFTP 服务器",
    shortLabel: "SSH",
    desc: "远程终端与文件管理",
    group: "server",
    badgeBg: "#7C3AED",
    icon: Terminal,
  },
  {
    value: "http_env",
    label: "HTTP API 环境",
    shortLabel: "HTTP API",
    desc: "接口环境与基准 URL",
    group: "server",
    badgeBg: "#0284C7",
    icon: Globe,
  },
];

const ENV_OPTIONS: {
  value: EnvironmentTag;
  label: string;
  short: string;
  color: string;
  activeClass: string;
}[] = [
  {
    value: "dev",
    label: "DEV 开发",
    short: "DEV",
    color: "#16A34A",
    activeClass: "border-accent-border bg-accent-soft text-accent",
  },
  {
    value: "test",
    label: "TEST 测试",
    short: "TEST",
    color: "#2563EB",
    activeClass: "border-blue-500/40 bg-blue-500/10 text-blue-400",
  },
  {
    value: "staging",
    label: "STAGING 预发",
    short: "STAGING",
    color: "#D97706",
    activeClass: "border-amber-500/40 bg-amber-500/10 text-amber-400",
  },
  {
    value: "prod",
    label: "PROD 生产红线",
    short: "PROD",
    color: "#DC2626",
    activeClass: "border-red-500/40 bg-red-500/10 text-red-400",
  },
];

const COLOR_DOTS = [
  "#EF4444",
  "#F97316",
  "#EAB308",
  "#16A34A",
  "#06B6D4",
  "#2563EB",
  "#7C3AED",
  "#475569",
];

function getKindMeta(kind: ConnectionKind): KindMeta {
  return KIND_METAS.find((m) => m.value === kind) ?? KIND_METAS[0];
}

/**
 * 新建/编辑连接两步向导弹窗（Step 1 选择连接类型卡片，Step 2 填写加密参数）。
 * 所有敏感凭证交由 Rust AES-256-GCM 加密后持久化。
 */
export function ConnectionModal({
  initial,
  defaultKind = "mysql",
  onClose,
  onSave,
}: ConnectionModalProps) {
  const [step, setStep] = useState<1 | 2>(initial ? 2 : 1);
  const [kindQuery, setKindQuery] = useState("");
  const [uriMode, setUriMode] = useState(false);
  const [uriInput, setUriInput] = useState("");
  const [uriError, setUriError] = useState<string | null>(null);
  const [kind, setKind] = useState<ConnectionKind>(initial?.kind ?? defaultKind);
  const [name, setName] = useState(initial?.name ?? "");
  const [env, setEnv] = useState<EnvironmentTag>(initial?.env ?? "dev");
  const [host, setHost] = useState(
    initial?.host ??
      (defaultKind === "sqlite"
        ? "./local.db"
        : defaultKind === "http_env"
          ? "https://api.example.com"
          : "127.0.0.1"),
  );
  const [port, setPort] = useState<number>(initial?.port ?? DEFAULT_PORTS[defaultKind]);
  const [username, setUsername] = useState(
    initial?.username ??
      (defaultKind === "sqlite" || defaultKind === "http_env" || defaultKind === "redis"
        ? ""
        : "root"),
  );
  const [database, setDatabase] = useState(initial?.database ?? "");
  const [secretPayload, setSecretPayload] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [sshAuthType, setSshAuthType] = useState<"password" | "private_key">("password");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [color, setColor] = useState(initial?.color ?? "#16A34A");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeMeta = getKindMeta(kind);
  const ActiveIcon = activeMeta.icon;
  const activeEnv = ENV_OPTIONS.find((e) => e.value === env) ?? ENV_OPTIONS[0];

  const applyKindDefaults = (nextKind: ConnectionKind) => {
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
      } else if (nextKind === "postgres") {
        setHost("127.0.0.1");
        setUsername("postgres");
      } else {
        setHost("127.0.0.1");
        setUsername("root");
      }
      setColor(getKindMeta(nextKind).badgeBg);
    }
  };

  const filteredDbKinds = useMemo(() => {
    const q = kindQuery.trim().toLowerCase();
    return KIND_METAS.filter(
      (m) =>
        m.group === "database" &&
        (!q ||
          m.label.toLowerCase().includes(q) ||
          m.shortLabel.toLowerCase().includes(q) ||
          m.desc.toLowerCase().includes(q) ||
          m.value.includes(q)),
    );
  }, [kindQuery]);

  const filteredServerKinds = useMemo(() => {
    const q = kindQuery.trim().toLowerCase();
    return KIND_METAS.filter(
      (m) =>
        m.group === "server" &&
        (!q ||
          m.label.toLowerCase().includes(q) ||
          m.shortLabel.toLowerCase().includes(q) ||
          m.desc.toLowerCase().includes(q) ||
          m.value.includes(q)),
    );
  }, [kindQuery]);

  const applyUriString = () => {
    setUriError(null);
    const raw = uriInput.trim();
    if (!raw) {
      setUriError("请输入连接 URI");
      return;
    }
    try {
      const normalized = raw.startsWith("sqlite:")
        ? raw.replace(/^sqlite:(\/\/)?/, "sqlite://localhost/")
        : raw;
      const parsed = new URL(normalized);
      const scheme = parsed.protocol.replace(":", "").toLowerCase();
      let nextKind: ConnectionKind;
      if (scheme === "mysql" || scheme === "mariadb") nextKind = "mysql";
      else if (scheme === "postgres" || scheme === "postgresql") nextKind = "postgres";
      else if (scheme === "redis" || scheme === "rediss") nextKind = "redis";
      else if (scheme === "sqlite" || scheme === "file") nextKind = "sqlite";
      else if (scheme === "ssh" || scheme === "sftp") nextKind = "ssh";
      else if (scheme === "http" || scheme === "https") nextKind = "http_env";
      else {
        setUriError(`暂不支持的协议：${scheme}`);
        return;
      }

      setKind(nextKind);
      if (nextKind === "sqlite") {
        const pathPart = raw.replace(/^sqlite:(\/\/)?/, "");
        setHost(pathPart || "./local.db");
        setPort(0);
        setUsername("");
        setDatabase("");
        setName(pathPart.split(/[\\/]/).pop() || "SQLite 本地库");
      } else if (nextKind === "http_env") {
        setHost(parsed.origin + parsed.pathname.replace(/\/$/, ""));
        setPort(parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80);
        setUsername("");
        setDatabase("");
        setName(parsed.hostname || "HTTP API 环境");
      } else {
        const decodedUser = parsed.username ? decodeURIComponent(parsed.username) : "";
        const decodedPass = parsed.password ? decodeURIComponent(parsed.password) : "";
        const dbPath = parsed.pathname.replace(/^\//, "");
        const nextPort = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[nextKind];
        setHost(parsed.hostname || "127.0.0.1");
        setPort(nextPort);
        setUsername(decodedUser || (nextKind === "postgres" ? "postgres" : nextKind === "redis" ? "" : "root"));
        setSecretPayload(decodedPass);
        setDatabase(dbPath);
        setName(dbPath ? `${dbPath} (${parsed.hostname})` : `${getKindMeta(nextKind).shortLabel} (${parsed.hostname})`);
      }
      setColor(getKindMeta(nextKind).badgeBg);
      setUriMode(false);
      setStep(2);
    } catch {
      setUriError("URI 格式无效，示例：postgres://user:pass@127.0.0.1:5432/mydb");
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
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
        name: name.trim() || `${activeMeta.shortLabel} (${host})`,
        kind,
        env,
        host,
        port: Number(port) || 0,
        username: username.trim() || null,
        database: database.trim() || null,
        color: env === "prod" ? "#DC2626" : color || activeMeta.badgeBg,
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className={`w-full rounded-2xl border border-slate-800 bg-surface shadow-2xl ${
          step === 1 ? "max-w-[580px]" : "max-w-[500px]"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部栏 */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <h3 className="text-base font-bold text-slate-100">
            {initial ? "编辑连接配置" : step === 1 ? "新建连接" : `新建 ${activeMeta.shortLabel} 连接`}
          </h3>
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {step === 1 ? (
          <div className="space-y-4 p-5">
            {/* 搜索连接类型 */}
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                type="text"
                value={kindQuery}
                onChange={(e) => setKindQuery(e.target.value)}
                placeholder="搜索连接类型，如 MySQL、PostgreSQL、SSH"
                className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-9 pr-3 text-xs text-slate-100 outline-none transition focus:border-accent"
                autoFocus
              />
            </div>

            {/* 分组：数据库 */}
            {filteredDbKinds.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                  <Database className="h-3.5 w-3.5" />
                  <span>数据库与缓存</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {filteredDbKinds.map((meta) => {
                    const Icon = meta.icon;
                    const selected = kind === meta.value;
                    return (
                      <button
                        key={meta.value}
                        type="button"
                        onClick={() => applyKindDefaults(meta.value)}
                        onDoubleClick={() => {
                          applyKindDefaults(meta.value);
                          setStep(2);
                        }}
                        className={`relative flex flex-col items-center gap-2 rounded-xl border p-3.5 text-center transition ${
                          selected
                            ? "border-accent bg-accent-soft"
                            : "border-slate-800 bg-panel hover:border-slate-700 hover:bg-elevated/60"
                        }`}
                      >
                        {selected && (
                          <span className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <span
                          className="flex h-9 w-9 items-center justify-center rounded-lg text-white shadow-xs"
                          style={{ backgroundColor: meta.badgeBg }}
                        >
                          <Icon className="h-4.5 w-4.5" />
                        </span>
                        <div className="leading-tight">
                          <div className="text-xs font-semibold text-slate-100">{meta.shortLabel}</div>
                          <div className="mt-0.5 text-[10px] text-slate-500">{meta.desc}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 分组：服务器 & 接口 */}
            {filteredServerKinds.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                  <Server className="h-3.5 w-3.5" />
                  <span>服务器与接口环境</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {filteredServerKinds.map((meta) => {
                    const Icon = meta.icon;
                    const selected = kind === meta.value;
                    return (
                      <button
                        key={meta.value}
                        type="button"
                        onClick={() => applyKindDefaults(meta.value)}
                        onDoubleClick={() => {
                          applyKindDefaults(meta.value);
                          setStep(2);
                        }}
                        className={`relative flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                          selected
                            ? "border-accent bg-accent-soft"
                            : "border-slate-800 bg-panel hover:border-slate-700 hover:bg-elevated/60"
                        }`}
                      >
                        {selected && (
                          <span className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <span
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white shadow-xs"
                          style={{ backgroundColor: meta.badgeBg }}
                        >
                          <Icon className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 leading-tight">
                          <div className="truncate text-xs font-semibold text-slate-100">
                            {meta.shortLabel}
                          </div>
                          <div className="mt-0.5 truncate text-[10px] text-slate-500">
                            {meta.desc}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {filteredDbKinds.length === 0 && filteredServerKinds.length === 0 && (
              <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                未找到匹配的连接类型
              </div>
            )}

            {uriMode && (
              <div className="space-y-2 rounded-xl border border-slate-800 bg-elevated/45 p-3.5">
                <div className="text-xs font-semibold text-slate-200">通过连接 URI 快速填充</div>
                <input
                  type="text"
                  value={uriInput}
                  onChange={(e) => setUriInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && applyUriString()}
                  placeholder="例如：postgres://user:pass@127.0.0.1:5432/mydb"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  autoFocus
                />
                {uriError && <div className="text-[11px] text-red-400">{uriError}</div>}
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[10px] text-slate-500">
                    支持 mysql://、postgres://、redis://、sqlite://、ssh://、https://
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setUriMode(false);
                        setUriError(null);
                      }}
                      className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-[11px] text-slate-300 hover:bg-elevated"
                    >
                      收起
                    </button>
                    <button
                      type="button"
                      onClick={applyUriString}
                      className="rounded-lg bg-accent px-3 py-1 text-[11px] font-semibold text-accent-fg hover:bg-accent-hover"
                    >
                      解析并继续
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between border-t border-slate-800 pt-4">
              <button
                type="button"
                onClick={() => {
                  setUriMode((v) => !v);
                  setUriError(null);
                }}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100"
              >
                通过 URI 新建
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-panel px-4 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
                >
                  下一步
                </button>
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3.5 p-5">
            {/* 连接预览概览条 */}
            <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-elevated/60 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white"
                  style={{ backgroundColor: activeMeta.badgeBg }}
                >
                  <ActiveIcon className="h-4 w-4" />
                </span>
                <div className="min-w-0 leading-tight">
                  <div className="truncate text-xs font-semibold text-slate-100">
                    {name.trim() || activeMeta.label}
                  </div>
                  <div className="truncate font-mono text-[11px] text-slate-500">
                    {host}
                    {kind !== "sqlite" && port > 0 ? `:${port}` : ""}
                  </div>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${activeEnv.activeClass}`}
              >
                {activeEnv.short}
              </span>
            </div>

            {/* 所属环境（关联三级风控等级） */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">
                所属环境（关联风控红线等级）
              </label>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {ENV_OPTIONS.map((opt) => {
                  const active = env === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setEnv(opt.value)}
                      className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                        active
                          ? opt.activeClass
                          : "border-slate-800 bg-panel text-slate-400 hover:border-slate-700 hover:text-slate-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 颜色标签 + 备注 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">颜色标签</label>
                <div className="flex h-9 items-center gap-1.5 rounded-lg border border-slate-800 bg-panel px-2.5">
                  {COLOR_DOTS.map((dot) => (
                    <button
                      key={dot}
                      type="button"
                      aria-label={`颜色 ${dot}`}
                      onClick={() => setColor(dot)}
                      className={`h-4 w-4 rounded-full transition ${
                        color === dot ? "scale-110 ring-2 ring-accent ring-offset-2 ring-offset-panel" : ""
                      }`}
                      style={{ backgroundColor: dot }}
                    />
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">备注（可选）</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="例如：跳板机 / 核心库"
                  className="h-9 w-full rounded-lg border border-slate-700 bg-panel px-3 text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            </div>

            {/* 连接名称 */}
            <div>
              <label className="mb-1 block text-xs text-slate-400">连接名称 *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：本地测试 MySQL / 线上香港节点"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                autoFocus
              />
            </div>

            {/* 主机 : 端口同行冒号拼接 */}
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {kind === "sqlite"
                  ? "本地数据库文件路径 *"
                  : kind === "http_env"
                    ? "Base URL *"
                    : "主机地址 : 端口 *"}
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  required
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                {kind !== "sqlite" && (
                  <>
                    <span className="font-mono text-sm font-bold text-slate-500">:</span>
                    <input
                      type="number"
                      aria-label="端口"
                      min={0}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(Number(e.target.value))}
                      className="w-24 shrink-0 rounded-lg border border-slate-700 bg-panel px-2.5 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </>
                )}
              </div>
            </div>

            {/* 用户名 & 默认库 */}
            {kind !== "sqlite" && kind !== "http_env" && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">用户名（可选）</label>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    {kind === "redis" ? "DB 索引（可选）" : "默认库（可选）"}
                  </label>
                  <input
                    type="text"
                    value={database}
                    onChange={(e) => setDatabase(e.target.value)}
                    placeholder={kind === "redis" ? "0" : "orders"}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
              </div>
            )}

            {/* 凭证加密区 */}
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="flex items-center gap-1.5 text-xs text-slate-400">
                  <Lock className="h-3.5 w-3.5 text-accent" />
                  {kind === "ssh"
                    ? "SSH 认证凭证（AES-256-GCM 加密）"
                    : "密码 / API Token（AES-256-GCM 加密）"}
                </label>
                {kind === "ssh" && (
                  <div className="flex rounded-lg border border-slate-800 bg-elevated p-0.5 text-[10px]">
                    <button
                      type="button"
                      onClick={() => {
                        setSshAuthType("password");
                        setSecretPayload("");
                      }}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        sshAuthType === "password"
                          ? "bg-panel text-accent shadow-xs"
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
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        sshAuthType === "private_key"
                          ? "bg-panel text-accent shadow-xs"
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
                    className="w-full rounded-lg border border-slate-700 bg-panel p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <input
                    type="password"
                    value={sshPassphrase}
                    onChange={(e) => setSshPassphrase(e.target.value)}
                    placeholder="私钥口令 Passphrase（若无加密可留空）"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
              ) : (
                <div className="relative">
                  <input
                    type={showSecret ? "text" : "password"}
                    value={secretPayload}
                    onChange={(e) => setSecretPayload(e.target.value)}
                    placeholder={
                      initial?.hasSecret
                        ? "留空则保留已加密凭证不变"
                        : "输入密码或 Token，绝不以明文落盘"
                    }
                    className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-3 pr-9 text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    aria-label={showSecret ? "隐藏凭证" : "显示凭证"}
                    onClick={() => setShowSecret((v) => !v)}
                    className="absolute right-2.5 top-2 rounded p-0.5 text-slate-500 hover:text-slate-200"
                  >
                    {showSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              )}
            </div>

            {error && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {error}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-slate-800 pt-3.5">
              <div>
                {!initial && (
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
                  >
                    上一步
                  </button>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-panel px-4 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-accent-hover disabled:opacity-50"
                >
                  {saving ? "加密保存中..." : "加密保存连接"}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
