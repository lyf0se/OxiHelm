import { useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Check,
  Clock,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Lock,
  PlugZap,
  Search,
  Server,
  X,
} from "lucide-react";
import { oxiBridge } from "../lib/bridge";
import { ModalBackdrop } from "./ModalBackdrop";
import { ConnectionBrandIcon } from "./SoftwareBrandIcon";
import type {
  ConnectionKind,
  ConnectionSummary,
  DbSslMode,
  DbTestResult,
  EnvironmentTag,
  LocalSshKeyInfo,
  SaveConnectionInput,
} from "../types/oxihelm";

interface ConnectionModalProps {
  initial?: ConnectionSummary | null;
  defaultKind?: ConnectionKind;
  /** 保险库已有连接列表，用于为数据库/Redis 选择 SSH 跳板机隧道。 */
  existingConnections?: ConnectionSummary[];
  onClose: () => void;
  onSave: (input: SaveConnectionInput) => Promise<void>;
}

const RECENT_KINDS_KEY = "oxihelm.recentConnKinds";
const MAX_KEY_BYTES = 65_536;

const DEFAULT_PORTS: Record<ConnectionKind, number> = {
  mysql: 3306,
  mariadb: 3306,
  postgres: 5432,
  sqlite: 0,
  redis: 6379,
  mongodb: 27017,
  clickhouse: 8123,
  sqlserver: 1433,
  oracle: 1521,
  ssh: 22,
  ssh_tunnel: 22,
  rdp: 3389,
  telnet: 23,
  serial: 0,
  http_env: 443,
};

interface KindMeta {
  value: ConnectionKind;
  label: string;
  shortLabel: string;
  desc: string;
  group: "database" | "server";
  badgeBg: string;
}

const KIND_METAS: KindMeta[] = [
  // 数据库与缓存（8 种）
  {
    value: "mysql",
    label: "MySQL",
    shortLabel: "MySQL",
    desc: "关系型数据库",
    group: "database",
    badgeBg: "#00618A",
  },
  {
    value: "postgres",
    label: "PostgreSQL",
    shortLabel: "PostgreSQL",
    desc: "开源对象关系库",
    group: "database",
    badgeBg: "#336791",
  },
  {
    value: "mariadb",
    label: "MariaDB",
    shortLabel: "MariaDB",
    desc: "兼容 MySQL 协议",
    group: "database",
    badgeBg: "#003545",
  },
  {
    value: "sqlite",
    label: "SQLite 本地库",
    shortLabel: "SQLite",
    desc: "本地嵌入式文件库",
    group: "database",
    badgeBg: "#0284C7",
  },
  {
    value: "redis",
    label: "Redis 缓存",
    shortLabel: "Redis",
    desc: "键值与内存数据结构",
    group: "database",
    badgeBg: "#DC382D",
  },
  {
    value: "mongodb",
    label: "MongoDB",
    shortLabel: "MongoDB",
    desc: "文档型 NoSQL 数据库",
    group: "database",
    badgeBg: "#13AA52",
  },
  {
    value: "clickhouse",
    label: "ClickHouse",
    shortLabel: "ClickHouse",
    desc: "列式 OLAP 分析库（HTTP）",
    group: "database",
    badgeBg: "#D97706",
  },
  {
    value: "sqlserver",
    label: "SQL Server",
    shortLabel: "SQL Server",
    desc: "微软关系型数据库",
    group: "database",
    badgeBg: "#CC2927",
  },
  {
    value: "oracle",
    label: "Oracle",
    shortLabel: "Oracle",
    desc: "企业级关系型数据库（纯 Rust TNS 实验驱动）",
    group: "database",
    badgeBg: "#F80000",
  },
  // 服务器与网络（6 种）
  {
    value: "ssh",
    label: "SSH / SFTP 服务器",
    shortLabel: "SSH",
    desc: "远程终端与文件管理",
    group: "server",
    badgeBg: "#7C3AED",
  },
  {
    value: "ssh_tunnel",
    label: "SSH 隧道",
    shortLabel: "SSH 隧道",
    desc: "安全端口转发",
    group: "server",
    badgeBg: "#0D9488",
  },
  {
    value: "rdp",
    label: "RDP 远程桌面",
    shortLabel: "RDP",
    desc: "Windows 远程桌面",
    group: "server",
    badgeBg: "#2563EB",
  },
  {
    value: "telnet",
    label: "Telnet 终端",
    shortLabel: "Telnet",
    desc: "设备调试明文终端",
    group: "server",
    badgeBg: "#D97706",
  },
  {
    value: "serial",
    label: "串口设备",
    shortLabel: "串口",
    desc: "COM / tty 串口调试",
    group: "server",
    badgeBg: "#6366F1",
  },
  {
    value: "http_env",
    label: "HTTP API 环境",
    shortLabel: "HTTP API",
    desc: "接口环境与基准 URL",
    group: "server",
    badgeBg: "#0284C7",
  },
];

const VALID_KINDS = new Set<ConnectionKind>(KIND_METAS.map((m) => m.value));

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

function loadRecentKinds(): ConnectionKind[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KINDS_KEY);
    if (!raw) return ["mysql", "postgres"];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return ["mysql", "postgres"];
    const list = parsed.filter(
      (item): item is ConnectionKind =>
        typeof item === "string" && VALID_KINDS.has(item as ConnectionKind),
    );
    return list.length > 0 ? list.slice(0, 4) : ["mysql", "postgres"];
  } catch {
    return ["mysql", "postgres"];
  }
}

function saveRecentKind(kind: ConnectionKind): ConnectionKind[] {
  const prev = loadRecentKinds();
  const next = [kind, ...prev.filter((k) => k !== kind)].slice(0, 4);
  try {
    window.localStorage.setItem(RECENT_KINDS_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限存储环境
  }
  return next;
}

function defaultHostForKind(kind: ConnectionKind): string {
  if (kind === "sqlite") return "./local.db";
  if (kind === "serial") return "COM3";
  if (kind === "http_env") return "https://api.example.com";
  return "127.0.0.1";
}

function defaultUsernameForKind(kind: ConnectionKind): string {
  if (kind === "sqlite" || kind === "http_env" || kind === "redis" || kind === "serial") {
    return "";
  }
  if (kind === "postgres") return "postgres";
  if (kind === "clickhouse") return "default";
  if (kind === "sqlserver") return "sa";
  if (kind === "oracle") return "system";
  if (kind === "rdp") return "Administrator";
  if (kind === "mongodb" || kind === "telnet") return "";
  return "root";
}

/**
 * 新建/编辑连接两步向导弹窗（Step 1 选择连接类型卡片，Step 2 填写加密参数）。
 * 所有敏感凭证交由 Rust AES-256-GCM 加密后持久化；外层采用防误关 ModalBackdrop 遮罩。
 */
export function ConnectionModal({
  initial,
  defaultKind = "mysql",
  existingConnections = [],
  onClose,
  onSave,
}: ConnectionModalProps) {
  const [step, setStep] = useState<1 | 2>(initial ? 2 : 1);
  const [kindQuery, setKindQuery] = useState("");
  const [recentKinds, setRecentKinds] = useState<ConnectionKind[]>(() => loadRecentKinds());
  const [uriMode, setUriMode] = useState(false);
  const [uriInput, setUriInput] = useState("");
  const [uriError, setUriError] = useState<string | null>(null);
  const [kind, setKind] = useState<ConnectionKind>(initial?.kind ?? defaultKind);
  const [name, setName] = useState(initial?.name ?? "");
  const [env, setEnv] = useState<EnvironmentTag>(initial?.env ?? "dev");
  const [host, setHost] = useState(initial?.host ?? defaultHostForKind(defaultKind));
  const [port, setPort] = useState<number>(initial?.port ?? DEFAULT_PORTS[defaultKind]);
  const [username, setUsername] = useState(initial?.username ?? defaultUsernameForKind(defaultKind));
  const [database, setDatabase] = useState(
    initial?.database ?? (defaultKind === "serial" ? "115200" : ""),
  );
  const [secretPayload, setSecretPayload] = useState("");
  const [loadedKeyName, setLoadedKeyName] = useState<string | null>(null);
  const [localKeys, setLocalKeys] = useState<LocalSshKeyInfo[] | null>(null);
  const [scanningKeys, setScanningKeys] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [sshAuthType, setSshAuthType] = useState<"password" | "private_key">("password");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [color, setColor] = useState(initial?.color ?? getKindMeta(defaultKind).badgeBg);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [sshTunnelConnectionId, setSshTunnelConnectionId] = useState<string>(
    initial?.sshTunnelConnectionId ?? "",
  );
  const [sslMode, setSslMode] = useState<DbSslMode>(initial?.sslMode ?? "preferred");
  const [readOnly, setReadOnly] = useState<boolean>(initial?.readOnly ?? false);
  const [sslCaPem, setSslCaPem] = useState(initial?.sslCaPem ?? "");
  const [sslCertPem, setSslCertPem] = useState(initial?.sslCertPem ?? "");
  const [sslKeyPem, setSslKeyPem] = useState(initial?.sslKeyPem ?? "");
  const [showSslKey, setShowSslKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<DbTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keyFileInputRef = useRef<HTMLInputElement | null>(null);

  const isSshLike = kind === "ssh" || kind === "ssh_tunnel";
  const isNoDbFieldKind = kind === "ssh" || kind === "rdp" || kind === "telnet";
  const supportsNetworkDbSecurity =
    kind === "mysql" ||
    kind === "mariadb" ||
    kind === "postgres" ||
    kind === "redis" ||
    kind === "mongodb" ||
    kind === "clickhouse" ||
    kind === "sqlserver" ||
    kind === "oracle";
  const sshBastionOptions = existingConnections.filter(
    (c) => (c.kind === "ssh" || c.kind === "ssh_tunnel") && c.id !== initial?.id,
  );
  const activeMeta = getKindMeta(kind);
  const activeEnv = ENV_OPTIONS.find((e) => e.value === env) ?? ENV_OPTIONS[0];
  const effectiveColor = env === "prod" ? "#DC2626" : color || activeMeta.badgeBg;

  const clearTestState = () => {
    if (testResult) setTestResult(null);
    if (testError) setTestError(null);
  };

  const applyKindDefaults = (nextKind: ConnectionKind) => {
    setKind(nextKind);
    setKeyError(null);
    if (!initial) {
      setPort(DEFAULT_PORTS[nextKind]);
      setHost(defaultHostForKind(nextKind));
      setUsername(defaultUsernameForKind(nextKind));
      setDatabase(nextKind === "serial" ? "115200" : "");
      setColor(getKindMeta(nextKind).badgeBg);
      setLoadedKeyName(null);
    }
  };

  const goToStep2 = (targetKind?: ConnectionKind) => {
    const k = targetKind ?? kind;
    if (targetKind) applyKindDefaults(targetKind);
    setRecentKinds(saveRecentKind(k));
    setStep(2);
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

  const readTextFile = (file: File): Promise<string> =>
    typeof file.text === "function"
      ? file.text()
      : new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
          reader.readAsText(file, "utf-8");
        });

  const handlePickLocalKeyFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setKeyError(null);
    if (file.size > MAX_KEY_BYTES) {
      setKeyError("私钥文件超过 64 KB 大小限制，请确认选择的是 PEM/OpenSSH 私钥文本文件");
      return;
    }
    try {
      const text = await readTextFile(file);
      if (!text.trim()) {
        setKeyError("所选文件内容为空");
        return;
      }
      if (text.includes("\0")) {
        setKeyError("所选文件似乎是二进制文件，请选择文本格式私钥");
        return;
      }
      setSecretPayload(text);
      setLoadedKeyName(file.name);
      setLocalKeys(null);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : "读取私钥文件失败");
    }
  };

  const handleScanSshDir = async () => {
    setScanningKeys(true);
    setKeyError(null);
    try {
      const list = await oxiBridge.sshListLocalKeys();
      setLocalKeys(list);
      if (list.length === 0) {
        setKeyError("未在 ~/.ssh 目录下检测到可用私钥文件，可改用「选择本地文件」");
      }
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanningKeys(false);
    }
  };

  const handleSelectScannedKey = async (keyInfo: LocalSshKeyInfo) => {
    setKeyError(null);
    try {
      const content = await oxiBridge.sshReadLocalKey(keyInfo.name);
      setSecretPayload(content);
      setLoadedKeyName(keyInfo.name);
      setLocalKeys(null);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    }
  };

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
        : raw.startsWith("serial:")
          ? raw.replace(/^serial:(\/\/)?/, "serial://localhost/")
          : raw;
      const parsed = new URL(normalized);
      const scheme = parsed.protocol.replace(":", "").toLowerCase();
      let nextKind: ConnectionKind;
      if (scheme === "mysql") nextKind = "mysql";
      else if (scheme === "mariadb") nextKind = "mariadb";
      else if (scheme === "postgres" || scheme === "postgresql") nextKind = "postgres";
      else if (scheme === "redis" || scheme === "rediss") nextKind = "redis";
      else if (scheme === "mongodb" || scheme === "mongodb+srv") nextKind = "mongodb";
      else if (scheme === "clickhouse" || scheme === "clickhouses") nextKind = "clickhouse";
      else if (scheme === "mssql" || scheme === "sqlserver") nextKind = "sqlserver";
      else if (scheme === "oracle") nextKind = "oracle";
      else if (scheme === "sqlite" || scheme === "file") nextKind = "sqlite";
      else if (scheme === "ssh" || scheme === "sftp") nextKind = "ssh";
      else if (scheme === "rdp") nextKind = "rdp";
      else if (scheme === "telnet") nextKind = "telnet";
      else if (scheme === "serial") nextKind = "serial";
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
      } else if (nextKind === "serial") {
        const devPath = raw.replace(/^serial:(\/\/)?/, "").split("?")[0] || "COM3";
        setHost(devPath);
        setPort(0);
        setUsername("");
        setDatabase(parsed.searchParams.get("baud") || "115200");
        setName(`串口 ${devPath}`);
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
        setUsername(decodedUser || defaultUsernameForKind(nextKind));
        setSecretPayload(decodedPass);
        setDatabase(dbPath);
        setName(
          dbPath
            ? `${dbPath} (${parsed.hostname})`
            : `${getKindMeta(nextKind).shortLabel} (${parsed.hostname})`,
        );
      }
      setColor(getKindMeta(nextKind).badgeBg);
      setRecentKinds(saveRecentKind(nextKind));
      setUriMode(false);
      setStep(2);
    } catch {
      setUriError("URI 格式无效，示例：postgres://user:pass@127.0.0.1:5432/mydb");
    }
  };

  const buildPayload = (): SaveConnectionInput => {
    let finalSecret: string | null = secretPayload.length > 0 ? secretPayload : null;
    if (isSshLike && sshAuthType === "private_key" && secretPayload.trim().length > 0) {
      finalSecret = JSON.stringify({
        authType: "private_key",
        privateKey: secretPayload.trim(),
        passphrase: sshPassphrase.length > 0 ? sshPassphrase : null,
      });
    }
    return {
      id: initial?.id ?? null,
      name: name.trim() || `${activeMeta.shortLabel} (${host})`,
      kind,
      env,
      host,
      port: kind === "sqlite" || kind === "serial" ? 0 : Number(port) || 0,
      username: username.trim() || null,
      database: database.trim() || null,
      color: effectiveColor,
      notes: notes.trim() || null,
      sshTunnelConnectionId:
        supportsNetworkDbSecurity && sshTunnelConnectionId.trim()
          ? sshTunnelConnectionId.trim()
          : null,
      sslMode: supportsNetworkDbSecurity ? sslMode : null,
      readOnly,
      sslCaPem: supportsNetworkDbSecurity ? sslCaPem.trim() || null : null,
      sslCertPem: supportsNetworkDbSecurity ? sslCertPem.trim() || null : null,
      sslKeyPem: supportsNetworkDbSecurity ? sslKeyPem.trim() || null : null,
      secretPayload: finalSecret,
    };
  };

  const handleTestDraft = async () => {
    setTestingConn(true);
    setTestResult(null);
    setTestError(null);
    setError(null);
    try {
      const res = await oxiBridge.testConnectionDraft(buildPayload());
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingConn(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const payload = buildPayload();
      saveRecentKind(kind);
      await onSave(payload);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClose={onClose}
    >
      <div
        className={`max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-surface shadow-2xl ${
          step === 1 ? "max-w-[680px]" : "max-w-[520px]"
        }`}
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
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={kindQuery}
                onChange={(e) => setKindQuery(e.target.value)}
                placeholder="搜索连接类型，如 MySQL、MariaDB、MongoDB、SSH"
                className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-9 pr-3 text-xs text-slate-100 outline-none transition focus:border-accent"
                autoFocus
              />
            </div>

            {/* 最近使用（仅在无搜索关键字时展示） */}
            {!kindQuery.trim() && recentKinds.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-2xs font-medium text-slate-500">
                  <Clock className="h-3.5 w-3.5" />
                  <span>最近使用</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {recentKinds.map((rk) => {
                    const meta = getKindMeta(rk);
                    const selected = kind === rk;
                    return (
                      <button
                        key={rk}
                        type="button"
                        onClick={() => applyKindDefaults(rk)}
                        onDoubleClick={() => goToStep2(rk)}
                        className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                          selected
                            ? "border-accent bg-accent-soft text-slate-100"
                            : "border-slate-800 bg-panel text-slate-200 hover:border-slate-700 hover:bg-elevated/60"
                        }`}
                      >
                        <ConnectionBrandIcon kind={rk} size="xs" />
                        <span>{meta.shortLabel}</span>
                        {selected && (
                          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 分组：数据库与缓存（8 种） */}
            {filteredDbKinds.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-2xs font-medium text-slate-500">
                  <Database className="h-3.5 w-3.5" />
                  <span>数据库与缓存</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {filteredDbKinds.map((meta) => {
                    const selected = kind === meta.value;
                    return (
                      <button
                        key={meta.value}
                        type="button"
                        onClick={() => applyKindDefaults(meta.value)}
                        onDoubleClick={() => goToStep2(meta.value)}
                        className={`relative flex flex-col items-center gap-2 rounded-xl border p-3 text-center transition ${
                          selected
                            ? "border-accent bg-accent-soft"
                            : "border-slate-800 bg-panel hover:border-slate-700 hover:bg-elevated/60"
                        }`}
                      >
                        {selected && (
                          <span className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <ConnectionBrandIcon kind={meta.value} size="md" />
                        <div className="leading-tight">
                          <div className="text-xs font-semibold text-slate-100">{meta.shortLabel}</div>
                          <div className="mt-0.5 text-2xs text-slate-500">{meta.desc}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 分组：服务器与网络（6 种） */}
            {filteredServerKinds.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-2xs font-medium text-slate-500">
                  <Server className="h-3.5 w-3.5" />
                  <span>服务器与网络</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {filteredServerKinds.map((meta) => {
                    const selected = kind === meta.value;
                    return (
                      <button
                        key={meta.value}
                        type="button"
                        onClick={() => applyKindDefaults(meta.value)}
                        onDoubleClick={() => goToStep2(meta.value)}
                        className={`relative flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                          selected
                            ? "border-accent bg-accent-soft"
                            : "border-slate-800 bg-panel hover:border-slate-700 hover:bg-elevated/60"
                        }`}
                      >
                        {selected && (
                          <span className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <ConnectionBrandIcon kind={meta.value} size="sm" />
                        <div className="min-w-0 leading-tight">
                          <div className="truncate text-xs font-semibold text-slate-100">
                            {meta.shortLabel}
                          </div>
                          <div className="mt-0.5 truncate text-2xs text-slate-500">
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
                {uriError && <div className="text-2xs text-red-400">{uriError}</div>}
                <div className="flex items-center justify-between pt-1">
                  <span className="text-2xs text-slate-500">
                    支持 mysql://、mariadb://、postgres://、mongodb://、mssql://、oracle://、redis://、sqlite://、ssh://、rdp://、telnet://、serial://、https://
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setUriMode(false);
                        setUriError(null);
                      }}
                      className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs text-slate-300 hover:bg-elevated"
                    >
                      收起
                    </button>
                    <button
                      type="button"
                      onClick={applyUriString}
                      className="rounded-lg bg-accent px-3 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover"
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
                  onClick={() => goToStep2()}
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
            <div
              role="region"
              aria-label="连接预览"
              className="relative flex items-center justify-between overflow-hidden rounded-xl border border-slate-800 bg-elevated/60 py-2.5 pl-4 pr-3.5"
            >
              <span
                aria-hidden="true"
                className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full transition-colors"
                style={{ backgroundColor: effectiveColor }}
              />
              <div className="flex min-w-0 items-center gap-2.5">
                <ConnectionBrandIcon kind={kind} size="sm" accentColor={effectiveColor} />
                <div className="min-w-0 leading-tight">
                  <div className="truncate text-xs font-semibold text-slate-100">
                    {name.trim() || activeMeta.label}
                  </div>
                  <div className="truncate font-mono text-2xs text-slate-500">
                    {host}
                    {kind !== "sqlite" && kind !== "serial" && port > 0 ? `:${port}` : ""}
                    {kind === "serial" && database.trim() ? ` · ${database.trim()} bps` : ""}
                  </div>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-2xs font-semibold ${activeEnv.activeClass}`}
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
                      className={`rounded-lg border px-2 py-1.5 text-2xs font-medium transition ${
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
                        color === dot
                          ? "scale-110 ring-2 ring-accent ring-offset-2 ring-offset-panel"
                          : ""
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
                  : kind === "serial"
                    ? "串口设备路径 *"
                    : kind === "http_env"
                      ? "Base URL *"
                      : "主机地址 : 端口 *"}
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  required
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value);
                    clearTestState();
                  }}
                  placeholder={kind === "serial" ? "COM3 或 /dev/ttyUSB0" : undefined}
                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                {kind !== "sqlite" && kind !== "serial" && (
                  <>
                    <span className="font-mono text-sm font-bold text-slate-500">:</span>
                    <input
                      type="number"
                      aria-label="端口"
                      min={0}
                      max={65535}
                      value={port}
                      onChange={(e) => {
                        setPort(Number(e.target.value));
                        clearTestState();
                      }}
                      className="w-24 shrink-0 rounded-lg border border-slate-700 bg-panel px-2.5 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </>
                )}
              </div>
            </div>

            {/* 串口波特率 */}
            {kind === "serial" && (
              <div>
                <label className="mb-1 block text-xs text-slate-400">波特率（bps）</label>
                <input
                  type="text"
                  value={database}
                  onChange={(e) => setDatabase(e.target.value)}
                  placeholder="115200"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            )}

            {/* 用户名 & 默认库/转发规则（智能按类型显隐） */}
            {kind !== "sqlite" && kind !== "http_env" && kind !== "serial" && (
              <div className={`grid gap-3 ${isNoDbFieldKind ? "grid-cols-1" : "grid-cols-2"}`}>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">用户名（可选）</label>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      clearTestState();
                    }}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
                {!isNoDbFieldKind && (
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">
                      {kind === "redis"
                        ? "DB 索引（可选）"
                        : kind === "ssh_tunnel"
                          ? "隧道转发规则（可选）"
                          : "默认库（可选）"}
                    </label>
                    <input
                      type="text"
                      value={database}
                      onChange={(e) => setDatabase(e.target.value)}
                      placeholder={
                        kind === "redis"
                          ? "0"
                          : kind === "ssh_tunnel"
                            ? "127.0.0.1:3307 -> 127.0.0.1:3306"
                            : "orders"
                      }
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                )}
              </div>
            )}

            {/* 高级网络：SSH 跳板机隧道、SSL/TLS 自定义 PEM 与连接级只读保护 */}
            <div className="rounded-xl border border-slate-800 bg-elevated/35 p-3">
              <div className="mb-2 text-2xs font-semibold text-slate-300">
                高级网络与只读保护（可选）
              </div>
              {supportsNetworkDbSecurity && (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="conn-ssh-tunnel"
                        className="mb-1 block text-xs text-slate-400"
                      >
                        SSH 跳板机隧道
                      </label>
                      <select
                        id="conn-ssh-tunnel"
                        aria-label="SSH 跳板机隧道"
                        value={sshTunnelConnectionId}
                        onChange={(e) => {
                          setSshTunnelConnectionId(e.target.value);
                          clearTestState();
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                      >
                        <option value="">直连（不使用跳板机）</option>
                        {sshBastionOptions.map((ssh) => (
                          <option key={ssh.id} value={ssh.id}>
                            {ssh.name} ({ssh.host}:{ssh.port})
                          </option>
                        ))}
                      </select>
                      {sshBastionOptions.length === 0 && (
                        <p className="mt-1 text-2xs text-slate-500">
                          先新建 SSH 服务器连接后，即可在此选为跳板机
                        </p>
                      )}
                    </div>
                    <div>
                      <label
                        htmlFor="conn-ssl-mode"
                        className="mb-1 block text-xs text-slate-400"
                      >
                        SSL / TLS 模式
                      </label>
                      <select
                        id="conn-ssl-mode"
                        aria-label="SSL / TLS 模式"
                        value={sslMode}
                        onChange={(e) => {
                          setSslMode(e.target.value as DbSslMode);
                          clearTestState();
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                      >
                        <option value="preferred">优先 TLS（默认，自动兼容明文）</option>
                        <option value="disabled">关闭（明文直连）</option>
                        <option value="required">强制 TLS（允许自签名/隧道）</option>
                        <option value="verify_ca">严格校验 CA 证书</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="conn-ssl-ca-pem"
                        className="mb-1 block text-xs text-slate-400"
                      >
                        CA 证书
                      </label>
                      <textarea
                        id="conn-ssl-ca-pem"
                        rows={2}
                        value={sslCaPem}
                        onChange={(e) => {
                          setSslCaPem(e.target.value);
                          clearTestState();
                        }}
                        placeholder="留空则使用系统证书（可选）；粘贴 CA 根证书 PEM"
                        className="w-full rounded-lg border border-slate-700 bg-panel p-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="conn-ssl-cert-pem"
                        className="mb-1 block text-xs text-slate-400"
                      >
                        客户端证书
                      </label>
                      <textarea
                        id="conn-ssl-cert-pem"
                        rows={2}
                        value={sslCertPem}
                        onChange={(e) => {
                          setSslCertPem(e.target.value);
                          clearTestState();
                        }}
                        placeholder="客户端证书 PEM（可选，mTLS 需与客户端私钥同时配置）"
                        className="w-full rounded-lg border border-slate-700 bg-panel p-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                      />
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor="conn-ssl-key-pem"
                      className="mb-1 block text-xs text-slate-400"
                    >
                      客户端私钥
                    </label>
                    <div className="relative">
                      <input
                        id="conn-ssl-key-pem"
                        type={showSslKey ? "text" : "password"}
                        value={sslKeyPem}
                        onChange={(e) => {
                          setSslKeyPem(e.target.value);
                          clearTestState();
                        }}
                        onPaste={(e) => {
                          const text = e.clipboardData.getData("text");
                          if (text.includes("\n")) {
                            e.preventDefault();
                            setSslKeyPem(text);
                            clearTestState();
                          }
                        }}
                        placeholder="客户端证书支持 PKCS#8 PEM（PostgreSQL）；留空则不使用 mTLS"
                        className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-3 pr-9 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        aria-label={showSslKey ? "隐藏客户端私钥" : "显示客户端私钥"}
                        onClick={() => setShowSslKey((v) => !v)}
                        className="absolute right-2.5 top-2 rounded p-0.5 text-slate-500 hover:text-slate-200"
                      >
                        {showSslKey ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              <label
                htmlFor="conn-read-only"
                className={`flex cursor-pointer items-start gap-2.5 ${
                  supportsNetworkDbSecurity ? "mt-3 border-t border-slate-800 pt-3" : ""
                }`}
              >
                <input
                  id="conn-read-only"
                  type="checkbox"
                  aria-label="只读连接"
                  checked={readOnly}
                  onChange={(e) => {
                    setReadOnly(e.target.checked);
                    clearTestState();
                  }}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber-500"
                />
                <span className="leading-tight">
                  <span className="block text-xs font-medium text-slate-200">只读连接</span>
                  <span className="block text-2xs text-slate-500">
                    开启后服务端强制禁止写入与 DDL，保护生产/分析库
                  </span>
                </span>
              </label>
            </div>

            {/* 凭证加密区 */}
            {kind !== "serial" && (
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-xs text-slate-400">
                    <Lock className="h-3.5 w-3.5 text-accent" />
                    {isSshLike
                      ? "SSH 认证凭证（AES-256-GCM 加密）"
                      : "密码 / API Token（AES-256-GCM 加密）"}
                  </label>
                  {isSshLike && (
                    <div className="flex rounded-lg border border-slate-800 bg-elevated p-0.5 text-2xs">
                      <button
                        type="button"
                        onClick={() => {
                          setSshAuthType("password");
                          setSecretPayload("");
                          setLoadedKeyName(null);
                          setLocalKeys(null);
                          setKeyError(null);
                          clearTestState();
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
                          setLoadedKeyName(null);
                          setKeyError(null);
                          clearTestState();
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

                {isSshLike && sshAuthType === "private_key" ? (
                  <div className="space-y-2">
                    {/* 本地私钥文件选择 / 扫描 ~/.ssh */}
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        ref={keyFileInputRef}
                        type="file"
                        aria-label="选择本地私钥文件"
                        onChange={(e) => void handlePickLocalKeyFile(e)}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => keyFileInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-2xs font-medium text-slate-200 transition hover:bg-elevated"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-accent" />
                        <span>选择本地文件</span>
                      </button>
                      <button
                        type="button"
                        disabled={scanningKeys}
                        onClick={() => void handleScanSshDir()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-2xs font-medium text-slate-200 transition hover:bg-elevated disabled:opacity-50"
                      >
                        <KeyRound className="h-3.5 w-3.5 text-accent" />
                        <span>{scanningKeys ? "扫描中..." : "从 ~/.ssh 读取"}</span>
                      </button>
                      {loadedKeyName && (
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-accent-border bg-accent-soft px-2 py-1 font-mono text-2xs text-accent">
                          <span className="max-w-40 truncate">已载入：{loadedKeyName}</span>
                          <button
                            type="button"
                            aria-label="清除已载入私钥"
                            onClick={() => {
                              setLoadedKeyName(null);
                              setSecretPayload("");
                            }}
                            className="rounded hover:bg-accent/15"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      )}
                    </div>

                    {localKeys && localKeys.length > 0 && (
                      <div className="rounded-lg border border-slate-800 bg-elevated/45 p-2">
                        <div className="mb-1.5 flex items-center justify-between text-2xs text-slate-500">
                          <span>点击下列私钥自动载入：</span>
                          <button
                            type="button"
                            onClick={() => setLocalKeys(null)}
                            className="hover:text-slate-200"
                          >
                            收起
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {localKeys.map((item) => (
                            <button
                              key={item.name}
                              type="button"
                              title={item.path}
                              onClick={() => void handleSelectScannedKey(item)}
                              className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 transition hover:border-accent hover:text-accent"
                            >
                              {item.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {keyError && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-500">
                        {keyError}
                      </div>
                    )}

                    <textarea
                      rows={4}
                      value={secretPayload}
                      onChange={(e) => {
                        setSecretPayload(e.target.value);
                        if (loadedKeyName) setLoadedKeyName(null);
                      }}
                      placeholder={
                        initial?.hasSecret
                          ? "留空则保留已加密凭证不变；如需更换请选择文件或粘贴完整 PEM 私钥"
                          : "选择本地私钥文件，或粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 完整内容"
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
                      {showSecret ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            )}

            {testResult && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  testResult.ok
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                    : "border-red-500/30 bg-red-500/10 text-red-400"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{testResult.message}</span>
                  <span className="shrink-0 font-mono text-2xs opacity-80">
                    {testResult.serverVersion} · {testResult.elapsedMs} ms
                  </span>
                </div>
              </div>
            )}

            {testError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                测试连接失败：{testError}
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3.5">
              <div className="flex items-center gap-2">
                {!initial && (
                  <button
                    type="button"
                    onClick={() => {
                      clearTestState();
                      setStep(1);
                    }}
                    className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
                  >
                    上一步
                  </button>
                )}
                <button
                  type="button"
                  disabled={testingConn || !host.trim()}
                  onClick={() => void handleTestDraft()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-elevated disabled:opacity-50"
                >
                  <PlugZap className="h-3.5 w-3.5 text-accent" />
                  <span>{testingConn ? "测试中..." : "测试连接"}</span>
                </button>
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
                  className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
                >
                  {saving ? "加密保存中..." : "加密保存连接"}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </ModalBackdrop>
  );
}
