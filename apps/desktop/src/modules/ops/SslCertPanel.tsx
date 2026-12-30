import { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  IssueSslCertInput,
  RiskAssessInput,
  RiskAssessment,
  SslCertInfo,
} from "../../types/oxihelm";

interface SslCertPanelProps {
  connection: ConnectionSummary | null;
  active: boolean;
  sshConnections?: ConnectionSummary[];
  onActivateConnection?: (id: string) => void;
  onNotify: (msg: string) => void;
}

function statusBadge(status: string) {
  if (status === "valid") {
    return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400";
  }
  if (status === "expiring") {
    return "bg-amber-500/15 text-amber-600 dark:text-amber-400";
  }
  return "bg-rose-500/15 text-rose-500";
}

/**
 * 运维 → SSL 证书面板：支持免 SSH 的公网域名证书检测 + 远端服务器证书列表/申请/续期。
 */
export function SslCertPanel({
  connection,
  active,
  sshConnections = [],
  onActivateConnection,
  onNotify,
}: SslCertPanelProps) {
  // 公网域名检测
  const [probeDomain, setProbeDomain] = useState("github.com");
  const [probing, setProbing] = useState(false);
  const [probeCert, setProbeCert] = useState<SslCertInfo | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // 远端证书
  const [remoteCerts, setRemoteCerts] = useState<SslCertInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  // 申请证书弹窗
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueDomain, setIssueDomain] = useState("");
  const [issueEmail, setIssueEmail] = useState("");
  const [issueWebroot, setIssueWebroot] = useState("");
  const [pendingRisk, setPendingRisk] = useState<{
    input: IssueSslCertInput;
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);

  const handleProbe = async () => {
    const d = probeDomain.trim();
    if (!d) {
      setProbeError("请输入要检测的域名");
      return;
    }
    setProbing(true);
    setProbeError(null);
    try {
      const info = await oxiBridge.opsInspectDomainSsl(d, 443);
      setProbeCert(info);
    } catch (err) {
      setProbeCert(null);
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const refreshRemote = useCallback(async () => {
    if (!connection || !active) return;
    setLoading(true);
    setRemoteError(null);
    try {
      const list = await oxiBridge.opsListRemoteCerts(connection.id);
      setRemoteCerts(list);
    } catch (err) {
      setRemoteCerts([]);
      setRemoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection, active]);

  useEffect(() => {
    if (connection && active) {
      void refreshRemote();
    } else {
      setRemoteCerts([]);
      setRemoteError(null);
    }
  }, [connection, active, refreshRemote]);

  const requestCertAction = async (renewOnly: boolean) => {
    if (!connection) return;
    const input: IssueSslCertInput = {
      connectionId: connection.id,
      domain: renewOnly ? "" : issueDomain.trim(),
      email: issueEmail.trim() || null,
      webroot: issueWebroot.trim() || null,
      renewOnly,
      confirmed: false,
      confirmPhrase: null,
    };
    const req: RiskAssessInput = {
      domain: "shell",
      command: renewOnly ? "certbot renew --non-interactive" : `certbot certonly -d ${input.domain}`,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({ input, request: req, assessment });
  };

  const confirmCertAction = async (confirmPhrase?: string) => {
    if (!pendingRisk) return;
    const payload: IssueSslCertInput = {
      ...pendingRisk.input,
      confirmed: true,
      confirmPhrase: confirmPhrase ?? null,
    };
    setPendingRisk(null);
    setRemoteError(null);
    try {
      const res = await oxiBridge.opsIssueOrRenewCert(payload);
      setIssueOpen(false);
      onNotify(res.message);
      await refreshRemote();
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-canvas/45 p-7">
      <div className="mx-auto max-w-5xl space-y-5">
        <div>
          <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
            <ShieldCheck className="h-6 w-6 text-accent" />
            SSL 证书
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            实时检测公网 HTTPS 证书有效期与 SAN 域名；在右上角选择目标 SSH 服务器可查看远端证书并申请或续期。
          </p>
        </div>

        {/* 公网域名 HTTPS 实时检测卡 */}
        <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
          <div className="text-base font-bold text-slate-100">公网域名 HTTPS 证书检测</div>
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={probeDomain}
              onChange={(e) => setProbeDomain(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void handleProbe()}
              placeholder="输入域名，例如 github.com"
              className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-panel px-3.5 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={probing}
              onClick={() => void handleProbe()}
              className="rounded-xl bg-accent px-5 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              {probing ? "检测中..." : "检测证书"}
            </button>
          </div>
          {probeError && (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-sm text-red-500"
            >
              <span className="min-w-0 flex-1 break-words">{probeError}</span>
              <button
                type="button"
                aria-label="关闭检测错误提示"
                onClick={() => setProbeError(null)}
                className="shrink-0 rounded-md p-0.5 text-red-500/80 transition hover:bg-red-500/15 hover:text-red-500"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}
          {probeCert && (
            <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-800 bg-panel p-4 text-sm sm:grid-cols-2">
              <div className="flex items-center gap-2">
                <span className="font-mono font-bold text-slate-100">{probeCert.domain}</span>
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${statusBadge(probeCert.status)}`}>
                  {probeCert.message}
                </span>
              </div>
              <div className="text-slate-300">
                <span className="text-slate-500">到期时间：</span>
                <span className="font-mono">{probeCert.notAfter}</span>
              </div>
              <div className="text-slate-300 sm:col-span-2">
                <span className="text-slate-500">颁发机构：</span>
                <span className="font-mono text-xs">{probeCert.issuer || "未知"}</span>
              </div>
              {probeCert.sanDomains.length > 0 && (
                <div className="text-slate-300 sm:col-span-2">
                  <span className="text-slate-500">SAN 域名：</span>
                  <span className="font-mono text-xs">{probeCert.sanDomains.join("、")}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 远端服务器证书管理 */}
        {!connection || !active ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-800 bg-surface px-6 py-14 text-center">
            <ShieldCheck className="h-8 w-8 text-slate-400" />
            <div className="text-base font-bold text-slate-100">远端服务器证书</div>
            <p className="text-sm text-slate-500">
              在右上角或下方选择目标 SSH 服务器，查看证书有效期、申请和续期
            </p>
            {sshConnections.length > 0 && onActivateConnection && (
              <div className="mt-1 flex flex-wrap justify-center gap-2">
                {sshConnections.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => onActivateConnection(c.id)}
                    className="rounded-xl border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-accent hover:text-accent"
                  >
                    {c.name} ({c.host})
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-base font-bold text-slate-100">
                远端证书 · {connection.name}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void refreshRemote()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-200 hover:bg-elevated"
                >
                  <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
                  刷新
                </button>
                <button
                  type="button"
                  onClick={() => void requestCertAction(true)}
                  className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-200 hover:bg-elevated"
                >
                  一键续期
                </button>
                <button
                  type="button"
                  onClick={() => setIssueOpen(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3.5 py-1.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <Plus className="h-4 w-4" />
                  申请证书
                </button>
              </div>
            </div>

            {remoteError && (
              <div
                role="alert"
                className="flex items-start justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-sm text-red-500"
              >
                <span className="min-w-0 flex-1 break-words">{remoteError}</span>
                <button
                  type="button"
                  aria-label="关闭远端错误提示"
                  onClick={() => setRemoteError(null)}
                  className="shrink-0 rounded-md p-0.5 text-red-500/80 transition hover:bg-red-500/15 hover:text-red-500"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {loading ? (
              <div className="py-10 text-center text-sm text-slate-500">正在扫描远端证书...</div>
            ) : remoteCerts.length === 0 ? (
              <div className="py-10 text-center text-sm text-slate-500">
                未在 /etc/letsencrypt/live 或 /etc/nginx/ssl 找到证书文件
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="border-y border-slate-800 bg-elevated/60 text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-medium">域名</th>
                    <th className="px-3 py-2 font-medium">过期时间</th>
                    <th className="px-3 py-2 font-medium">剩余天数</th>
                    <th className="px-3 py-2 font-medium">路径</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {remoteCerts.map((c) => (
                    <tr key={`${c.domain}-${c.certPath ?? ""}`} className="hover:bg-elevated/40">
                      <td className="px-3 py-2.5 font-mono font-semibold text-slate-100">{c.domain}</td>
                      <td className="px-3 py-2.5 font-mono text-xs text-slate-300">{c.notAfter || "—"}</td>
                      <td className="px-3 py-2.5">
                        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${statusBadge(c.status)}`}>
                          {c.daysRemaining} 天
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-xs text-slate-400">{c.certPath ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {/* 申请 SSL 证书弹窗 */}
      {issueOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          onClose={() => setIssueOpen(false)}
        >
          <div
            className="w-full max-w-md space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">申请 Let&apos;s Encrypt 证书</h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setIssueOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-sm">
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">域名</span>
                <input
                  type="text"
                  value={issueDomain}
                  onChange={(e) => setIssueDomain(e.target.value)}
                  placeholder="demo.example.com"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">通知邮箱（可选）</span>
                <input
                  type="text"
                  value={issueEmail}
                  onChange={(e) => setIssueEmail(e.target.value)}
                  placeholder="admin@example.com"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Webroot 目录（留空使用 --nginx 模式）</span>
                <input
                  type="text"
                  value={issueWebroot}
                  onChange={(e) => setIssueWebroot(e.target.value)}
                  placeholder="/var/www/demo"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIssueOpen(false)}
                className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-sm text-slate-300"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void requestCertAction(false)}
                className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg"
              >
                提交申请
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
          onConfirm={(phrase) => void confirmCertAction(phrase)}
        />
      )}
    </div>
  );
}
