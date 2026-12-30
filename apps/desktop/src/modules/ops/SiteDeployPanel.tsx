import { useCallback, useEffect, useState } from "react";
import { Globe2, Plus, RefreshCw, Rocket, Server, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  DeploySiteInput,
  DeploySiteResult,
  RemoteSitesOverview,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";

interface SiteDeployPanelProps {
  connection: ConnectionSummary | null;
  active: boolean;
  sshConnections?: ConnectionSummary[];
  onActivateConnection?: (id: string) => void;
  onNotify: (msg: string) => void;
}

/**
 * 运维 → 网站部署面板：选择目标 SSH 服务器管理 Nginx/Caddy 站点配置与一键发布。
 */
export function SiteDeployPanel({
  connection,
  active,
  sshConnections = [],
  onActivateConnection,
  onNotify,
}: SiteDeployPanelProps) {
  const [overview, setOverview] = useState<RemoteSitesOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [siteName, setSiteName] = useState("demo-site");
  const [domain, setDomain] = useState("demo.example.com");
  const [mode, setMode] = useState<"static" | "proxy">("static");
  const [rootPath, setRootPath] = useState("/var/www/demo-site");
  const [proxyTarget, setProxyTarget] = useState("http://127.0.0.1:3000");
  const [localBuildCmd, setLocalBuildCmd] = useState("");
  const [localDistDir, setLocalDistDir] = useState("");
  const [reloadAfter, setReloadAfter] = useState(true);

  const [deploying, setDeploying] = useState(false);
  const [deployResult, setDeployResult] = useState<DeploySiteResult | null>(null);
  const [pendingRisk, setPendingRisk] = useState<{
    input: DeploySiteInput;
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);

  const refreshSites = useCallback(async () => {
    if (!connection) return;
    setLoading(true);
    setError(null);
    try {
      const data = await oxiBridge.opsListRemoteSites(connection.id);
      setOverview(data);
    } catch (err) {
      setOverview(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection]);

  useEffect(() => {
    if (connection && active) {
      void refreshSites();
    } else if (!connection) {
      setOverview(null);
      setError(null);
    }
  }, [connection, active, refreshSites]);

  const requestDeploy = async () => {
    if (!connection) return;
    const input: DeploySiteInput = {
      connectionId: connection.id,
      siteName: siteName.trim(),
      domain: domain.trim(),
      mode,
      rootPath: rootPath.trim(),
      proxyTarget: mode === "proxy" ? proxyTarget.trim() : null,
      localBuildCmd: localBuildCmd.trim() || null,
      localDistDir: localDistDir.trim() || null,
      reloadAfter,
      confirmed: false,
      confirmPhrase: null,
    };
    const req: RiskAssessInput = {
      domain: "shell",
      command: `nginx deploy ${input.siteName} (${input.domain} -> ${input.mode === "proxy" ? input.proxyTarget : input.rootPath})`,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({ input, request: req, assessment });
  };

  const confirmDeploy = async (confirmPhrase?: string) => {
    if (!pendingRisk) return;
    const payload: DeploySiteInput = {
      ...pendingRisk.input,
      confirmed: true,
      confirmPhrase: confirmPhrase ?? null,
    };
    setPendingRisk(null);
    setDeploying(true);
    setError(null);
    try {
      const res = await oxiBridge.opsDeploySite(payload);
      setDeployResult(res);
      setModalOpen(false);
      onNotify(res.message);
      await refreshSites();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeploying(false);
    }
  };

  if (!connection || !active) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-canvas/45 p-8 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-800 bg-surface text-accent">
          <Globe2 className="h-6 w-6" />
        </span>
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-100">网站部署</h2>
          <p className="mt-1 text-sm text-slate-500">
            选择下方或右上角 SSH 服务器，管理站点配置和项目发布
          </p>
        </div>
        {sshConnections.length > 0 && onActivateConnection && (
          <div className="flex flex-wrap justify-center gap-2.5">
            {sshConnections.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onActivateConnection(c.id)}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-800 bg-surface px-4 py-2.5 text-sm font-semibold text-slate-100 shadow-2xs transition hover:border-accent hover:text-accent"
              >
                <Server className="h-4 w-4 text-accent" />
                <span>{c.name}</span>
                <span className="font-mono text-xs font-normal text-slate-500">{c.host}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto bg-canvas/45 p-7">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
              <Globe2 className="h-6 w-6 text-accent" />
              网站部署
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              当前主机：<span className="font-semibold text-slate-200">{connection.name}</span>（{connection.host}）
              {overview ? ` · ${overview.message}` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshSites()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Plus className="h-4 w-4" />
              新建部署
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

        {deployResult && (
          <div
            className={`space-y-1.5 rounded-2xl border p-4 text-sm ${
              deployResult.ok
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
            }`}
          >
            <div className="font-semibold">{deployResult.message}</div>
            <ul className="list-disc space-y-0.5 pl-5 text-xs">
              {deployResult.steps.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
          {loading ? (
            <div className="px-6 py-12 text-center text-sm text-slate-500">正在读取远端站点配置...</div>
          ) : !overview || overview.sites.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center text-sm text-slate-500">
              <Server className="h-8 w-8 text-slate-400" />
              <span>暂未检测到已配置的 Nginx 站点</span>
              <span className="text-xs">点击右上角「新建部署」生成静态站点或反向代理配置</span>
            </div>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 bg-elevated/60 text-xs text-slate-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">站点名</th>
                  <th className="px-4 py-2.5 font-medium">域名</th>
                  <th className="px-4 py-2.5 font-medium">端口</th>
                  <th className="px-4 py-2.5 font-medium">目录 / 反代目标</th>
                  <th className="px-4 py-2.5 font-medium">HTTPS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {overview.sites.map((site) => (
                  <tr key={site.configPath} className="hover:bg-elevated/40">
                    <td className="px-4 py-3 font-semibold text-slate-100">{site.name}</td>
                    <td className="px-4 py-3 font-mono text-slate-200">{site.domains.join(", ") || "—"}</td>
                    <td className="px-4 py-3 font-mono text-slate-400">{site.listenPorts.join(", ") || "80"}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-300">{site.rootOrProxy || "—"}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                          site.sslEnabled
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-elevated text-slate-500"
                        }`}
                      >
                        {site.sslEnabled ? "已启用" : "未启用"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* 新建站点 / 一键发布弹窗 */}
      {modalOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          onClose={() => setModalOpen(false)}
        >
          <div
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-base font-bold text-slate-100">
                <Rocket className="h-4.5 w-4.5 text-accent" />
                新建站点 / 一键发布
              </h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">站点名称</span>
                  <input
                    type="text"
                    value={siteName}
                    onChange={(e) => setSiteName(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">绑定域名</span>
                  <input
                    type="text"
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                  />
                </label>
              </div>

              <div className="flex items-center gap-4">
                <label className="flex cursor-pointer items-center gap-1.5 text-slate-200">
                  <input type="radio" checked={mode === "static"} onChange={() => setMode("static")} />
                  静态站点
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 text-slate-200">
                  <input type="radio" checked={mode === "proxy"} onChange={() => setMode("proxy")} />
                  反向代理
                </label>
              </div>

              {mode === "static" ? (
                <>
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-400">远端根目录</span>
                    <input
                      type="text"
                      value={rootPath}
                      onChange={(e) => setRootPath(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-400">本地构建命令（可选，如 pnpm build）</span>
                    <input
                      type="text"
                      value={localBuildCmd}
                      onChange={(e) => setLocalBuildCmd(e.target.value)}
                      placeholder="留空则跳过构建"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-400">本地产物目录（可选，上传至远端根目录）</span>
                    <input
                      type="text"
                      value={localDistDir}
                      onChange={(e) => setLocalDistDir(e.target.value)}
                      placeholder="例如 D:\project\dist"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                    />
                  </label>
                </>
              ) : (
                <label className="block space-y-1">
                  <span className="text-xs text-slate-400">反向代理目标地址</span>
                  <input
                    type="text"
                    value={proxyTarget}
                    onChange={(e) => setProxyTarget(e.target.value)}
                    placeholder="http://127.0.0.1:3000"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                  />
                </label>
              )}

              <label className="flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={reloadAfter}
                  onChange={(e) => setReloadAfter(e.target.checked)}
                  className="accent-accent"
                />
                <span>写入配置后自动执行 nginx -t 并热重载</span>
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-sm text-slate-300 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deploying}
                onClick={() => void requestDeploy()}
                className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                {deploying ? "发布中..." : "发布站点"}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.request}
          assessment={pendingRisk.assessment}
          onCancel={() => setPendingRisk(null)}
          onConfirm={(phrase) => void confirmDeploy(phrase)}
        />
      )}
    </div>
  );
}
