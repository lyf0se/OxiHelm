import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, GitFork, Play, Plus, RefreshCw, Square, Trash2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type { IntranetTunnelOverview, TunnelProviderKind } from "../../types/oxihelm";

function randomSubdomain(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

interface IntranetTunnelPanelProps {
  /** 当前标签是否处于激活可见状态（切走时暂停后台轮询，切回时立即刷新） */
  active?: boolean;
  onNotify: (msg: string) => void;
}

/**
 * 运维 → 内网穿透面板：支持 Cloudflare Quick Tunnel、国内 cpolar 与 SSH 反向隧道。
 */
export function IntranetTunnelPanel({ active = true, onNotify }: IntranetTunnelPanelProps) {
  const [overview, setOverview] = useState<IntranetTunnelOverview>({
    tunnels: [],
    tools: { cloudflared: false, ssh: false, cpolar: false },
  });
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [provider, setProvider] = useState<TunnelProviderKind>("cloudflare");
  const [localPort, setLocalPort] = useState(8080);
  const [subdomain, setSubdomain] = useState(() => randomSubdomain());
  const [cpolarSubdomain, setCpolarSubdomain] = useState("");
  const [sshTarget, setSshTarget] = useState("");
  const [remotePort, setRemotePort] = useState(18080);
  const [cpolarRegion, setCpolarRegion] = useState("cn_top");
  const [cpolarToken, setCpolarToken] = useState("");

  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
  const pollingInFlightRef = useRef(false);

  const fetchOverview = useCallback(async (clearError: boolean) => {
    if (clearError) {
      setError(null);
    }
    try {
      const ov = await oxiBridge.opsTunnelOverview();
      setOverview(ov);
    } catch (err) {
      if (clearError) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    await fetchOverview(true);
  }, [fetchOverview]);

  useEffect(() => {
    if (!active) return;
    void fetchOverview(false);
  }, [active, fetchOverview]);

  const hasStarting = overview.tunnels.some((item) => item.status === "starting");
  const hasRunning = overview.tunnels.some((item) => item.status === "running");

  // 存在启动中/运行中的隧道时自动轮询状态（分配地址中每 1.5 秒、运行中每 5 秒），无需手动点刷新
  useEffect(() => {
    if (!active || (!hasStarting && !hasRunning)) return;
    const intervalMs = hasStarting ? 1500 : 5000;
    const timer = window.setInterval(() => {
      if (pollingInFlightRef.current) return;
      pollingInFlightRef.current = true;
      void fetchOverview(false).finally(() => {
        pollingInFlightRef.current = false;
      });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, hasStarting, hasRunning, fetchOverview]);

  // 页面级错误提示在 6 秒后自动消失，避免长期滞留界面
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => {
      setError(null);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [error]);

  const openModal = () => {
    setModalError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalError(null);
    setModalOpen(false);
  };

  const handleCreateAndStart = async () => {
    setModalError(null);
    setError(null);
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      setModalError("本地端口须在 1 至 65535 之间");
      return;
    }
    if (provider === "ssh_reverse" && !sshTarget.trim()) {
      setModalError("SSH 反向隧道请填写目标主机（如 root@1.2.3.4）");
      return;
    }
    try {
      const ov = await oxiBridge.opsTunnelSave({
        name: name.trim() || `本地端口 :${localPort}`,
        provider,
        localPort,
        subdomain:
          provider === "cloudflare"
            ? subdomain.trim() || null
            : provider === "cpolar"
              ? cpolarSubdomain.trim() || null
              : null,
        sshTarget: provider === "ssh_reverse" ? sshTarget.trim() || null : null,
        remotePort: provider === "ssh_reverse" ? remotePort : null,
        cpolarRegion: provider === "cpolar" ? cpolarRegion.trim() || "cn_top" : null,
        cpolarToken: provider === "cpolar" ? cpolarToken.trim() || null : null,
        startImmediately: true,
      });
      setOverview(ov);
      setModalOpen(false);
      setModalError(null);
      setName("");
      onNotify("穿透连接已创建并尝试启动");
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStart = async (id: string) => {
    setError(null);
    try {
      const ov = await oxiBridge.opsTunnelStart(id);
      setOverview(ov);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStop = async (id: string) => {
    setError(null);
    try {
      const ov = await oxiBridge.opsTunnelStop(id);
      setOverview(ov);
      onNotify("穿透连接已停止");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      const ov = await oxiBridge.opsTunnelDelete(id);
      setOverview(ov);
      onNotify("已删除穿透连接");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onNotify("已复制公网地址");
    } catch {
      onNotify("复制失败，请手动复制");
    }
  };

  const previewHost =
    provider === "cloudflare"
      ? `由 cloudflared 自动分配（标识 ${subdomain || "demo"}）`
      : provider === "ssh_reverse"
        ? `http://${(sshTarget || "server").split("@").pop()}:${remotePort}`
        : cpolarSubdomain.trim()
          ? `https://${cpolarSubdomain.trim()}.cpolar.top（节点 ${cpolarRegion}）`
          : `由 cpolar（节点 ${cpolarRegion}）自动分配国内 HTTPS 域名`;

  return (
    <div className="flex-1 overflow-y-auto bg-canvas/45 p-7">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
              <GitFork className="h-6 w-6 text-accent" />
              内网穿透
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              把本机端口映射到公网 HTTPS 域名，适合本地调试 Webhook、演示和远程访问。
            </p>
            <div className="mt-2 flex flex-wrap gap-2 text-xs">
              {(
                [
                  ["cloudflared", overview.tools.cloudflared],
                  ["cpolar", overview.tools.cpolar],
                  ["ssh", overview.tools.ssh],
                ] as const
              ).map(([tool, ready]) => (
                <span
                  key={tool}
                  className={`rounded-full border px-2.5 py-0.5 font-mono ${
                    ready
                      ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                      : "border-slate-800 bg-panel text-slate-500"
                  }`}
                >
                  {tool}: {ready ? "已就绪" : "未安装"}
                </span>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 text-sm text-slate-200 hover:bg-elevated"
            >
              <RefreshCw className="h-4 w-4" />
              刷新
            </button>
            <button
              type="button"
              onClick={openModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Plus className="h-4 w-4" />
              新建连接
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-500"
          >
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => setError(null)}
              className="shrink-0 rounded-md p-0.5 text-red-500/80 transition hover:bg-red-500/15 hover:text-red-500"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {overview.tunnels.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-800 bg-surface px-6 py-16 text-center">
            <GitFork className="h-9 w-9 text-slate-400" />
            <div className="text-base font-bold text-slate-100">暂无穿透连接</div>
            <p className="text-sm text-slate-500">
              新建连接后会自动启动，并为本地端口分配公网 HTTPS 地址
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {overview.tunnels.map((item) => {
              const running = item.status === "running" || item.status === "starting";
              const logOpen = Boolean(expandedLogs[item.config.id]);
              return (
                <div
                  key={item.config.id}
                  className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-bold text-slate-100">{item.config.name}</span>
                        <span className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-xs text-slate-300">
                          {item.config.provider}
                        </span>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            item.status === "running"
                              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                              : item.status === "starting"
                                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                                : item.status === "error"
                                  ? "bg-rose-500/15 text-rose-500"
                                  : "bg-elevated text-slate-500"
                          }`}
                        >
                          {item.status === "running"
                            ? "运行中"
                            : item.status === "starting"
                              ? "分配地址中"
                              : item.status === "error"
                                ? "异常退出"
                                : "已停止"}
                        </span>
                        {item.pid && <span className="font-mono text-xs text-slate-500">PID {item.pid}</span>}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-slate-400">
                        <span>127.0.0.1:{item.config.localPort}</span>
                        <span>→</span>
                        {item.publicUrl ? (
                          <button
                            type="button"
                            onClick={() => void copyUrl(item.publicUrl!)}
                            className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"
                          >
                            {item.publicUrl}
                            <Copy className="h-3 w-3" />
                          </button>
                        ) : (
                          <span>等待分配公网地址</span>
                        )}
                      </div>

                      {item.lastError && <div className="text-xs text-rose-500">{item.lastError}</div>}
                    </div>

                    <div className="flex items-center gap-2">
                      {running ? (
                        <button
                          type="button"
                          onClick={() => void handleStop(item.config.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-500"
                        >
                          <Square className="h-3.5 w-3.5" />
                          停止
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleStart(item.config.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg"
                        >
                          <Play className="h-3.5 w-3.5" />
                          启动
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedLogs((prev) => ({ ...prev, [item.config.id]: !logOpen }))
                        }
                        className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-300"
                      >
                        {logOpen ? "收起日志" : "日志"}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${item.config.name}`}
                        onClick={() => void handleDelete(item.config.id)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-500"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {logOpen && (
                    <pre className="max-h-40 overflow-auto rounded-xl border border-slate-800 bg-code p-3 font-mono text-xs text-slate-300">
                      {item.logsTail.length > 0 ? item.logsTail.join("\n") : "暂无输出日志"}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 创建公网穿透弹窗 */}
      {modalOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          onClose={closeModal}
        >
          <div
            className="w-full max-w-md space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">创建公网穿透</h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={closeModal}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">名称</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 本地网站"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">本地端口</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={localPort}
                    onChange={(e) => setLocalPort(Number(e.target.value) || 8080)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-xs text-slate-400">穿透引擎</span>
                  <select
                    aria-label="穿透引擎"
                    value={provider}
                    onChange={(e) => {
                      setProvider(e.target.value as TunnelProviderKind);
                      setModalError(null);
                    }}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100"
                  >
                    <option value="cloudflare">Cloudflare Tunnel</option>
                    <option value="cpolar">cpolar（国内直连）</option>
                    <option value="ssh_reverse">SSH 反向隧道</option>
                  </select>
                </label>
              </div>

              {provider === "cloudflare" && (
                <div className="space-y-1">
                  <span className="text-xs text-slate-400">子域名标识</span>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={subdomain}
                      onChange={(e) => setSubdomain(e.target.value)}
                      placeholder="abc123"
                      className="flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={() => setSubdomain(randomSubdomain())}
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-xs text-slate-200 hover:bg-elevated"
                    >
                      随机
                    </button>
                  </div>
                </div>
              )}

              {provider === "ssh_reverse" && (
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-xs text-slate-400">SSH 目标</span>
                    <input
                      type="text"
                      value={sshTarget}
                      onChange={(e) => {
                        setSshTarget(e.target.value);
                        if (modalError) setModalError(null);
                      }}
                      placeholder="root@1.2.3.4"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-slate-400">远端端口</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={remotePort}
                      onChange={(e) => setRemotePort(Number(e.target.value) || 18080)}
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                    />
                  </label>
                </div>
              )}

              {provider === "cpolar" && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1">
                      <span className="text-xs text-slate-400">线路区域</span>
                      <select
                        aria-label="cpolar 线路区域"
                        value={cpolarRegion}
                        onChange={(e) => {
                          setCpolarRegion(e.target.value);
                          if (modalError) setModalError(null);
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100"
                      >
                        <option value="cn_top">国内高速（cn_top）</option>
                        <option value="cn">中国大陆（cn）</option>
                        <option value="cn_vip">国内 VIP（cn_vip）</option>
                        <option value="hk">中国香港（hk）</option>
                        <option value="us">美国（us）</option>
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs text-slate-400">固定子域名（可选）</span>
                      <input
                        type="text"
                        value={cpolarSubdomain}
                        onChange={(e) => setCpolarSubdomain(e.target.value)}
                        placeholder="留空随机分配"
                        className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1">
                    <span className="flex items-center justify-between text-xs text-slate-400">
                      <span>Authtoken（可选）</span>
                      <button
                        type="button"
                        onClick={() =>
                          void oxiBridge.openExternalUrl("https://dashboard.cpolar.com/auth")
                        }
                        className="cursor-pointer text-accent hover:underline"
                      >
                        去 cpolar 控制台获取
                      </button>
                    </span>
                    <input
                      type="password"
                      value={cpolarToken}
                      onChange={(e) => {
                        setCpolarToken(e.target.value);
                        if (modalError) setModalError(null);
                      }}
                      placeholder="留空则复用本机已登录的 cpolar 凭证"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                    />
                  </label>
                </div>
              )}

              <div className="rounded-lg border border-slate-800 bg-panel px-3 py-2 text-xs text-slate-400">
                公网地址预览：<span className="font-mono text-slate-200">{previewHost}</span>
              </div>

              {modalError && (
                <div
                  role="alert"
                  className="flex items-start justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-500"
                >
                  <span className="min-w-0 flex-1 break-words">{modalError}</span>
                  <button
                    type="button"
                    aria-label="关闭弹窗错误提示"
                    onClick={() => setModalError(null)}
                    className="shrink-0 rounded p-0.5 text-red-500/80 hover:bg-red-500/15 hover:text-red-500"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={closeModal}
                className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-sm text-slate-300"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateAndStart()}
                className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
              >
                创建并启动
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
}
