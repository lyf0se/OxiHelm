import { useCallback, useEffect, useState } from "react";
import {
  Box,
  Copy,
  Layers,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  DockerContainerAction,
  DockerContainerLogsResult,
  DockerContainerSummary,
  DockerImageSummary,
  DockerOverview,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

type DockerTab = "containers" | "images";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatPorts(c: DockerContainerSummary): string {
  if (!c.ports.length) return "—";
  return c.ports
    .map((p) =>
      p.publicPort ? `${p.publicPort}→${p.privatePort}/${p.protocol}` : `${p.privatePort}/${p.protocol}`,
    )
    .slice(0, 3)
    .join(", ");
}

function formatDate(ts: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

interface DockerPanelProps {
  onNotify: (msg: string) => void;
}

/**
 * 本地 Docker 容器与镜像管理面板（基于纯 Rust `bollard` 直连守护进程）。
 */
export function DockerPanel({ onNotify }: DockerPanelProps) {
  const [activeTab, setActiveTab] = useState<DockerTab>("containers");
  const [overview, setOverview] = useState<DockerOverview | null>(null);
  const [containers, setContainers] = useState<DockerContainerSummary[]>([]);
  const [images, setImages] = useState<DockerImageSummary[]>([]);
  const [includeAll, setIncludeAll] = useState(true);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 日志面板状态
  const [logTarget, setLogTarget] = useState<DockerContainerSummary | null>(null);
  const [logTail, setLogTail] = useState(200);
  const [logTimestamps, setLogTimestamps] = useState(true);
  const [logData, setLogData] = useState<DockerContainerLogsResult | null>(null);
  const [logLoading, setLogLoading] = useState(false);

  // 风控确认状态（容器启停/重启/删除 或 删除镜像）
  const [pendingAction, setPendingAction] = useState<{
    kind: "container";
    container: DockerContainerSummary;
    action: DockerContainerAction;
    force: boolean;
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | {
    kind: "image";
    image: DockerImageSummary;
    imageTag: string;
    force: boolean;
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const ov = await oxiBridge.dockerOverview();
      setOverview(ov);
      if (!ov.available) {
        setContainers([]);
        setImages([]);
        return;
      }
      if (activeTab === "containers") {
        const list = await oxiBridge.dockerListContainers(includeAll, query);
        setContainers(list);
      } else {
        const list = await oxiBridge.dockerListImages(query);
        setImages(list);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeTab, includeAll, query]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const loadLogs = useCallback(
    async (container: DockerContainerSummary, tailVal = logTail, tsVal = logTimestamps) => {
      setLogTarget(container);
      setLogLoading(true);
      setError(null);
      try {
        const res = await oxiBridge.dockerContainerLogs({
          containerId: container.id,
          tail: tailVal,
          timestamps: tsVal,
        });
        setLogData(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLogLoading(false);
      }
    },
    [logTail, logTimestamps],
  );

  const requestContainerAction = async (
    container: DockerContainerSummary,
    action: DockerContainerAction,
  ) => {
    const force = action === "remove";
    const verb =
      action === "start"
        ? `docker start ${container.name}`
        : action === "stop"
          ? `docker stop ${container.name}`
          : action === "restart"
            ? `docker restart ${container.name}`
            : `docker rm -f ${container.name}`;
    const request: RiskAssessInput = {
      domain: "shell",
      command: verb,
      env: "dev",
      targetName: container.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(request);
    setPendingAction({ kind: "container", container, action, force, request, assessment });
  };

  const requestRemoveImage = async (image: DockerImageSummary) => {
    const imageTag = image.repoTags[0] || image.shortId;
    const request: RiskAssessInput = {
      domain: "shell",
      command: `docker rmi ${imageTag}`,
      env: "dev",
      targetName: imageTag,
    };
    const assessment = await oxiBridge.assessCommandRisk(request);
    setPendingAction({ kind: "image", image, imageTag, force: false, request, assessment });
  };

  const confirmPendingAction = async (confirmPhrase?: string) => {
    if (!pendingAction) return;
    const current = pendingAction;
    setPendingAction(null);
    setError(null);
    try {
      if (current.kind === "container") {
        const msg = await oxiBridge.dockerContainerAction({
          containerId: current.container.id,
          containerName: current.container.name,
          action: current.action,
          force: current.force,
          confirmed: true,
          confirmPhrase: confirmPhrase ?? null,
        });
        onNotify(msg);
      } else {
        const msg = await oxiBridge.dockerRemoveImage({
          imageId: current.image.id,
          imageTag: current.imageTag,
          force: current.force,
          confirmed: true,
          confirmPhrase: confirmPhrase ?? null,
        });
        onNotify(msg);
      }
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const copyLogs = async () => {
    if (!logData) return;
    try {
      await navigator.clipboard.writeText(logData.lines.join("\n"));
      onNotify("已复制容器日志");
    } catch {
      onNotify("复制失败，请手动选中复制");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
      {/* 引擎状态与概览栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-[#11141A] px-4 py-2.5 text-xs">
        {overview?.available ? (
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              Docker {overview.serverVersion}
            </span>
            <span className="text-slate-400">
              {overview.osInfo} · {overview.arch}
            </span>
            <span className="text-slate-300">
              运行中 <strong className="text-emerald-300">{overview.containersRunning}</strong> /
              已停止 <strong className="text-slate-400">{overview.containersStopped}</strong>
            </span>
            <span className="text-slate-300">
              本地镜像 <strong className="text-[#E06C3A]">{overview.imagesCount}</strong>
            </span>
            <span className="hidden truncate font-mono text-[11px] text-slate-500 xl:inline">
              {overview.endpoint}
            </span>
          </div>
        ) : (
          <span className="text-amber-300">
            {overview?.message || "正在探测本地 Docker 引擎..."}
          </span>
        )}

        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={loading}
          className="flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          {overview?.available ? "刷新" : "重新检测"}
        </button>
      </div>

      {/* 工具栏与子标签 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C] px-4 py-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setActiveTab("containers")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
              activeTab === "containers"
                ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            }`}
          >
            <Box className="h-3.5 w-3.5" />
            容器管理
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("images")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
              activeTab === "images"
                ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            本地镜像
          </button>
        </div>

        <div className="flex items-center gap-2.5 text-xs">
          {activeTab === "containers" && (
            <label className="flex cursor-pointer items-center gap-1.5 text-slate-400">
              <input
                type="checkbox"
                checked={includeAll}
                onChange={(e) => setIncludeAll(e.target.checked)}
              />
              包含已停止容器
            </label>
          )}
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={activeTab === "containers" ? "过滤容器名 / 镜像..." : "过滤镜像标签 / ID..."}
            className="w-52 rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
          />
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      {/* 主表格区 */}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {!overview?.available ? (
          <div className="mx-auto mt-10 max-w-md rounded-2xl border border-dashed border-slate-800 bg-[#161920]/70 p-8 text-center">
            <Box className="mx-auto mb-3 h-10 w-10 text-amber-400/80" />
            <h3 className="text-sm font-semibold text-slate-100">本地 Docker 引擎暂未启动</h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              启动 Docker Desktop 或本地 <code className="font-mono">dockerd</code> 服务后，点击右上角「重新检测」即可零配置管理容器、镜像与日志。
            </p>
          </div>
        ) : activeTab === "containers" ? (
          <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#161920]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 bg-[#13161C] text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">容器名称</th>
                  <th className="px-4 py-2.5 font-medium">镜像</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 font-medium">端口映射</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {containers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-slate-500">
                      {loading ? "正在加载容器列表..." : "暂无匹配的 Docker 容器"}
                    </td>
                  </tr>
                ) : (
                  containers.map((c) => {
                    const running = c.state === "running";
                    return (
                      <tr key={c.id} className="hover:bg-slate-800/40">
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2 w-2 rounded-full ${
                                running ? "bg-emerald-400" : "bg-slate-500"
                              }`}
                            />
                            <span className="font-semibold text-slate-100">{c.name}</span>
                            <span className="font-mono text-[10px] text-slate-500">{c.shortId}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 font-mono text-slate-300">{c.image}</td>
                        <td className="px-4 py-2.5 text-slate-300">{c.status}</td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-slate-400">
                          {formatPorts(c)}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void loadLogs(c)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                            >
                              <ScrollText className="h-3 w-3" />
                              日志
                            </button>
                            {running ? (
                              <button
                                type="button"
                                onClick={() => void requestContainerAction(c, "stop")}
                                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20"
                              >
                                <Square className="h-3 w-3" />
                                停止
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void requestContainerAction(c, "start")}
                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/20"
                              >
                                <Play className="h-3 w-3" />
                                启动
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void requestContainerAction(c, "restart")}
                              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-300 hover:bg-sky-500/20"
                            >
                              <RotateCw className="h-3 w-3" />
                              重启
                            </button>
                            <button
                              type="button"
                              onClick={() => void requestContainerAction(c, "remove")}
                              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/20"
                            >
                              <Trash2 className="h-3 w-3" />
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#161920]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 bg-[#13161C] text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">镜像标签</th>
                  <th className="px-4 py-2.5 font-medium">短 ID</th>
                  <th className="px-4 py-2.5 font-medium">体积</th>
                  <th className="px-4 py-2.5 font-medium">创建时间</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {images.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-slate-500">
                      {loading ? "正在加载本地镜像..." : "暂无匹配的本地镜像"}
                    </td>
                  </tr>
                ) : (
                  images.map((img) => (
                    <tr key={img.id} className="hover:bg-slate-800/40">
                      <td className="px-4 py-2.5 font-mono text-slate-100">
                        {img.repoTags.join(", ")}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-400">{img.shortId}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-300">
                        {formatBytes(img.sizeBytes)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-400">{formatDate(img.createdTs)}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => void requestRemoveImage(img)}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-300 hover:bg-red-500/20"
                        >
                          <Trash2 className="h-3 w-3" />
                          删除镜像
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 底部只读日志面板 */}
      {logTarget && (
        <div className="flex h-64 shrink-0 flex-col border-t border-slate-800 bg-[#0B0D11]">
          <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-[#13161C] px-4 py-1.5 text-xs">
            <div className="flex items-center gap-3">
              <span className="font-semibold text-slate-100">
                日志：{logTarget.name}
              </span>
              {logData && (
                <span className="text-[11px] text-slate-400">
                  {logData.lines.length} 行 · {logData.elapsedMs} ms
                  {logData.truncated ? "（已达 512KB 安全上限截断）" : ""}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <select
                value={logTail}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setLogTail(next);
                  void loadLogs(logTarget, next, logTimestamps);
                }}
                className="rounded border border-slate-700 bg-[#0F1115] px-2 py-0.5 text-[11px] text-slate-200"
              >
                <option value={100}>末尾 100 行</option>
                <option value={200}>末尾 200 行</option>
                <option value={500}>末尾 500 行</option>
              </select>
              <label className="flex items-center gap-1 text-[11px] text-slate-400">
                <input
                  type="checkbox"
                  checked={logTimestamps}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setLogTimestamps(next);
                    void loadLogs(logTarget, logTail, next);
                  }}
                />
                时间戳
              </label>
              <button
                type="button"
                onClick={() => void loadLogs(logTarget)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                title="刷新日志"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${logLoading ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                onClick={() => void copyLogs()}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                title="复制日志"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setLogTarget(null);
                  setLogData(null);
                }}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                title="关闭日志面板"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-slate-200">
            {logLoading
              ? "正在拉取容器日志..."
              : logData && logData.lines.length > 0
                ? logData.lines.join("\n")
                : "（暂无日志输出）"}
          </pre>
        </div>
      )}

      {pendingAction && (
        <RiskConfirmModal
          request={pendingAction.request}
          assessment={pendingAction.assessment}
          onCancel={() => setPendingAction(null)}
          onConfirm={(phrase) => void confirmPendingAction(phrase)}
        />
      )}
    </div>
  );
}
