import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FolderTree,
  Layers,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Server,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  ConnectionSummary,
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

/**
 * 格式化并去重容器端口映射（避免 IPv4/IPv6 双栈重复展示），最多保留 3 条并统计剩余数量。
 */
function formatPortList(c: DockerContainerSummary): { items: string[]; extra: number } {
  const unique = Array.from(
    new Set(
      c.ports.map((p) =>
        p.publicPort
          ? `${p.publicPort}→${p.privatePort}/${p.protocol}`
          : `${p.privatePort}/${p.protocol}`,
      ),
    ),
  );
  return { items: unique.slice(0, 3), extra: Math.max(0, unique.length - 3) };
}

function formatDate(ts: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

interface DockerPanelProps {
  sshConnections?: ConnectionSummary[];
  onNotify: (msg: string) => void;
}

/**
 * 本地与远端 SSH Docker 容器与镜像管理面板（本机基于纯 Rust `bollard`，远端复用 `russh` 连接池）。
 */
export function DockerPanel({ sshConnections = [], onNotify }: DockerPanelProps) {
  const [targetConnId, setTargetConnId] = useState<string>("");
  const [activeTab, setActiveTab] = useState<DockerTab>("containers");
  const [groupByCompose, setGroupByCompose] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [overview, setOverview] = useState<DockerOverview | null>(null);
  const [containers, setContainers] = useState<DockerContainerSummary[]>([]);
  const [images, setImages] = useState<DockerImageSummary[]>([]);
  const [includeAll, setIncludeAll] = useState(true);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Inspect 详情弹窗状态
  const [inspectModal, setInspectModal] = useState<{
    name: string;
    loading: boolean;
    json: string;
  } | null>(null);

  // 若选中的 SSH 主机被删除，自动回退本机 Docker
  const targetServer = useMemo(
    () => (targetConnId ? sshConnections.find((c) => c.id === targetConnId) ?? null : null),
    [targetConnId, sshConnections],
  );
  const effectiveConnId = targetServer?.id ?? null;

  useEffect(() => {
    if (targetConnId && !targetServer) {
      setTargetConnId("");
    }
  }, [targetConnId, targetServer]);

  // 日志面板状态
  const [logTarget, setLogTarget] = useState<DockerContainerSummary | null>(null);
  const [logTail, setLogTail] = useState(200);
  const [logTimestamps, setLogTimestamps] = useState(true);
  const [logData, setLogData] = useState<DockerContainerLogsResult | null>(null);
  const [logLoading, setLogLoading] = useState(false);

  // 风控确认状态
  const [pendingAction, setPendingAction] = useState<
    | {
        kind: "container";
        container: DockerContainerSummary;
        action: DockerContainerAction;
        force: boolean;
        request: RiskAssessInput;
        assessment: RiskAssessment;
      }
    | {
        kind: "image";
        image: DockerImageSummary;
        imageTag: string;
        force: boolean;
        request: RiskAssessInput;
        assessment: RiskAssessment;
      }
    | null
  >(null);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const ov = effectiveConnId
        ? await oxiBridge.dockerOverview(effectiveConnId)
        : await oxiBridge.dockerOverview();
      setOverview(ov);
      if (!ov.available) {
        setContainers([]);
        setImages([]);
        return;
      }
      if (activeTab === "containers") {
        const list = effectiveConnId
          ? await oxiBridge.dockerListContainers(includeAll, query, effectiveConnId)
          : await oxiBridge.dockerListContainers(includeAll, query);
        setContainers(list);
      } else {
        const list = effectiveConnId
          ? await oxiBridge.dockerListImages(query, effectiveConnId)
          : await oxiBridge.dockerListImages(query);
        setImages(list);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeTab, effectiveConnId, includeAll, query]);

  useEffect(() => {
    setOverview(null);
    setContainers([]);
    setImages([]);
    setLogTarget(null);
    setLogData(null);
    setInspectModal(null);
  }, [effectiveConnId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const loadLogs = useCallback(
    async (container: DockerContainerSummary, tailVal = logTail, tsVal = logTimestamps) => {
      setLogTarget(container);
      setLogLoading(true);
      setError(null);
      try {
        const payload = {
          containerId: container.id,
          tail: tailVal,
          timestamps: tsVal,
        };
        const res = effectiveConnId
          ? await oxiBridge.dockerContainerLogs(payload, effectiveConnId)
          : await oxiBridge.dockerContainerLogs(payload);
        setLogData(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLogLoading(false);
      }
    },
    [effectiveConnId, logTail, logTimestamps],
  );

  const openInspect = useCallback(
    async (container: DockerContainerSummary) => {
      setInspectModal({ name: container.name, loading: true, json: "" });
      setError(null);
      try {
        const raw = effectiveConnId
          ? await oxiBridge.dockerInspectContainer(container.id, effectiveConnId)
          : await oxiBridge.dockerInspectContainer(container.id);
        setInspectModal({ name: container.name, loading: false, json: raw });
      } catch (err) {
        setInspectModal(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [effectiveConnId],
  );

  const composeGroups = useMemo(() => {
    const map = new Map<string, DockerContainerSummary[]>();
    for (const c of containers) {
      const key = c.composeProject?.trim() || "独立容器";
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => {
      if (a === "独立容器") return 1;
      if (b === "独立容器") return -1;
      return a.localeCompare(b);
    });
  }, [containers]);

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
      env: targetServer?.env ?? "dev",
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
      env: targetServer?.env ?? "dev",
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
        const payload = {
          containerId: current.container.id,
          containerName: current.container.name,
          action: current.action,
          force: current.force,
          confirmed: true,
          confirmPhrase: confirmPhrase ?? null,
        };
        const msg = effectiveConnId
          ? await oxiBridge.dockerContainerAction(payload, effectiveConnId)
          : await oxiBridge.dockerContainerAction(payload);
        onNotify(msg);
      } else {
        const payload = {
          imageId: current.image.id,
          imageTag: current.imageTag,
          force: current.force,
          confirmed: true,
          confirmPhrase: confirmPhrase ?? null,
        };
        const msg = effectiveConnId
          ? await oxiBridge.dockerRemoveImage(payload, effectiveConnId)
          : await oxiBridge.dockerRemoveImage(payload);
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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 引擎目标选择与概览栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-elevated/35 px-4 py-2.5 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          {sshConnections.length > 0 && (
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs">
              <Server className="h-3.5 w-3.5 shrink-0 text-accent" />
              <select
                aria-label="Docker 目标引擎"
                value={targetConnId}
                onChange={(e) => setTargetConnId(e.target.value)}
                className="bg-transparent font-medium text-slate-100 outline-none"
              >
                <option value="">本机 Docker</option>
                {sshConnections.map((c) => (
                  <option key={c.id} value={c.id}>
                    SSH · {c.name} ({c.host})
                  </option>
                ))}
              </select>
              {targetServer?.env === "prod" && (
                <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-bold text-red-400">
                  PROD
                </span>
              )}
            </div>
          )}

          {overview?.available ? (
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-2 whitespace-nowrap font-semibold text-slate-100">
                <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                Docker {overview.serverVersion}
              </span>
              <span className="whitespace-nowrap text-slate-500">
                {overview.osInfo} · {overview.arch}
              </span>
              <span className="whitespace-nowrap text-slate-300">
                运行中{" "}
                <strong className="text-emerald-600 dark:text-emerald-400">
                  {overview.containersRunning}
                </strong>{" "}
                / 已停止 <strong className="text-slate-400">{overview.containersStopped}</strong>
              </span>
              <span className="whitespace-nowrap text-slate-300">
                {targetServer ? "远端镜像" : "本地镜像"}{" "}
                <strong className="text-slate-100">{overview.imagesCount}</strong>
              </span>
            </div>
          ) : (
            <span className="text-amber-600 dark:text-amber-400">
              {overview?.message || "正在探测 Docker 引擎..."}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-200 transition hover:bg-elevated disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 shrink-0 ${loading ? "animate-spin" : ""}`} />
          {overview?.available ? "刷新" : "重新检测"}
        </button>
      </div>

      {/* 工具栏与子分段控制器 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
        <div className="inline-flex items-center gap-1 rounded-lg bg-elevated p-0.5 text-sm">
          <button
            type="button"
            onClick={() => setActiveTab("containers")}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1 font-medium transition ${
              activeTab === "containers"
                ? "bg-panel text-accent shadow-xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            <Box className="h-4 w-4 shrink-0" />
            容器管理
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("images")}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1 font-medium transition ${
              activeTab === "images"
                ? "bg-panel text-accent shadow-xs"
                : "text-slate-400 hover:text-slate-100"
            }`}
          >
            <Layers className="h-4 w-4 shrink-0" />
            {targetServer ? "远端镜像" : "本地镜像"}
          </button>
        </div>

        <div className="flex items-center gap-3 text-sm">
          {activeTab === "containers" && (
            <>
              <button
                type="button"
                onClick={() => setGroupByCompose((v) => !v)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  groupByCompose
                    ? "border-accent-border bg-accent-soft text-accent"
                    : "border-slate-700 bg-panel text-slate-400 hover:text-slate-100"
                }`}
              >
                <FolderTree className="h-3.5 w-3.5 shrink-0" />
                按 Compose 分组
              </button>
              <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-slate-400">
                <input
                  type="checkbox"
                  checked={includeAll}
                  onChange={(e) => setIncludeAll(e.target.checked)}
                  className="accent-accent"
                />
                包含已停止容器
              </label>
            </>
          )}
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={activeTab === "containers" ? "过滤容器名 / 镜像 / 项目..." : "过滤镜像标签 / ID..."}
            className="w-60 rounded-lg border border-slate-700 bg-elevated/40 px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-accent focus:bg-panel"
          />
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* 主表格区 */}
      <div className="min-h-0 flex-1 overflow-auto bg-canvas/45 p-4">
        {!overview?.available ? (
          <div className="oxi-hero-glow mx-auto mt-10 max-w-md rounded-2xl border border-dashed border-slate-800 bg-surface p-8 text-center">
            <Box className="mx-auto mb-3 h-10 w-10 text-amber-400" />
            <h3 className="text-sm font-bold text-slate-100">
              {targetServer ? `远端主机 ${targetServer.name} Docker 不可用` : "本地 Docker 引擎暂未启动"}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              {targetServer
                ? overview?.message || "请确认远端已安装 Docker 且当前 SSH 账号具备访问 docker.sock 的权限。"
                : "启动 Docker Desktop 或本地 dockerd 服务后，点击右上角「重新检测」即可零配置管理容器、镜像与日志。"}
            </p>
          </div>
        ) : activeTab === "containers" ? (
          groupByCompose && containers.length > 0 ? (
            <div className="space-y-3">
              {composeGroups.map(([projectName, groupItems]) => {
                const collapsed = Boolean(collapsedGroups[projectName]);
                const runningInGroup = groupItems.filter((c) => c.state === "running").length;
                return (
                  <div
                    key={projectName}
                    className="overflow-hidden rounded-xl border border-slate-800 bg-surface"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [projectName]: !prev[projectName],
                        }))
                      }
                      className="flex w-full items-center justify-between border-b border-slate-800 bg-elevated/60 px-4 py-2 text-left text-xs transition hover:bg-elevated"
                    >
                      <div className="flex items-center gap-2 font-semibold text-slate-100">
                        {collapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                        )}
                        <FolderTree className="h-3.5 w-3.5 text-accent" />
                        <span>{projectName}</span>
                      </div>
                      <span className="font-mono text-slate-400">
                        运行 {runningInGroup} / 共 {groupItems.length}
                      </span>
                    </button>
                    {!collapsed && (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[820px] text-left text-sm">
                          <tbody className="divide-y divide-slate-800/70">
                            {groupItems.map((c) => {
                              const running = c.state === "running";
                              const portInfo = formatPortList(c);
                              return (
                                <tr key={c.id} className="transition hover:bg-accent-soft/25">
                                  <td className="max-w-[260px] px-4 py-3">
                                    <div className="flex items-center gap-2.5">
                                      <span
                                        className={`h-2 w-2 shrink-0 rounded-full ${
                                          running ? "bg-emerald-500" : "bg-slate-400"
                                        }`}
                                      />
                                      <div className="min-w-0">
                                        <div className="truncate font-semibold text-slate-100" title={c.name}>
                                          {c.name}
                                        </div>
                                        <div className="truncate font-mono text-xs text-slate-500">
                                          {c.shortId}
                                        </div>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="max-w-[220px] px-4 py-3">
                                    <div className="truncate font-mono text-xs text-slate-300" title={c.image}>
                                      {c.image}
                                    </div>
                                  </td>
                                  <td className="whitespace-nowrap px-4 py-3">
                                    <span
                                      className={
                                        running
                                          ? "inline-flex items-center rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400"
                                          : "inline-flex items-center rounded-full bg-elevated px-2.5 py-0.5 text-xs text-slate-500"
                                      }
                                    >
                                      {c.status}
                                    </span>
                                  </td>
                                  <td className="px-4 py-3">
                                    {portInfo.items.length === 0 ? (
                                      <span className="text-slate-500">—</span>
                                    ) : (
                                      <div className="flex flex-wrap items-center gap-1">
                                        {portInfo.items.map((port) => (
                                          <span
                                            key={port}
                                            className="inline-block whitespace-nowrap rounded-md border border-slate-800/80 bg-elevated/80 px-1.5 py-0.5 font-mono text-xs text-slate-300"
                                          >
                                            {port}
                                          </span>
                                        ))}
                                        {portInfo.extra > 0 && (
                                          <span className="whitespace-nowrap text-xs text-slate-500">
                                            +{portInfo.extra}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td className="whitespace-nowrap px-4 py-3 text-right">
                                    <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => void openInspect(c)}
                                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                                      >
                                        <Code2 className="h-3.5 w-3.5 shrink-0" />
                                        详情
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void loadLogs(c)}
                                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                                      >
                                        <ScrollText className="h-3.5 w-3.5 shrink-0" />
                                        日志
                                      </button>
                                      {running ? (
                                        <button
                                          type="button"
                                          onClick={() => void requestContainerAction(c, "stop")}
                                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-500/35 bg-amber-500/8 px-2.5 py-1 text-xs font-medium text-amber-600 transition hover:bg-amber-500/15 dark:text-amber-400"
                                        >
                                          <Square className="h-3.5 w-3.5 shrink-0" />
                                          停止
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => void requestContainerAction(c, "start")}
                                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-emerald-500/35 bg-emerald-500/8 px-2.5 py-1 text-xs font-medium text-emerald-600 transition hover:bg-emerald-500/15 dark:text-emerald-400"
                                        >
                                          <Play className="h-3.5 w-3.5 shrink-0" />
                                          启动
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => void requestContainerAction(c, "restart")}
                                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                                      >
                                        <RotateCw className="h-3.5 w-3.5 shrink-0" />
                                        重启
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void requestContainerAction(c, "remove")}
                                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/8 px-2.5 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-500/15 dark:text-rose-400"
                                      >
                                        <Trash2 className="h-3.5 w-3.5 shrink-0" />
                                        删除
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-800 bg-surface">
              <table className="w-full min-w-[820px] text-left text-sm">
                <thead className="border-b border-slate-800 bg-elevated/60 text-xs text-slate-500">
                  <tr>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">容器名称</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">镜像</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">状态</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">端口映射</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {containers.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-10 text-center text-sm text-slate-500">
                        {loading ? "正在加载容器列表..." : "暂无匹配的 Docker 容器"}
                      </td>
                    </tr>
                  ) : (
                    containers.map((c) => {
                      const running = c.state === "running";
                      const portInfo = formatPortList(c);
                      return (
                        <tr key={c.id} className="transition hover:bg-accent-soft/25">
                          <td className="max-w-[260px] px-4 py-3">
                            <div className="flex items-center gap-2.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${
                                  running ? "bg-emerald-500" : "bg-slate-400"
                                }`}
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className="truncate font-semibold text-slate-100"
                                    title={c.name}
                                  >
                                    {c.name}
                                  </span>
                                  {c.composeProject && (
                                    <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                      {c.composeProject}
                                    </span>
                                  )}
                                </div>
                                <div className="truncate font-mono text-xs text-slate-500">
                                  {c.shortId}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="max-w-[230px] px-4 py-3">
                            <div
                              className="truncate font-mono text-xs text-slate-300"
                              title={c.image}
                            >
                              {c.image}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3">
                            <span
                              className={
                                running
                                  ? "inline-flex items-center rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400"
                                  : "inline-flex items-center rounded-full bg-elevated px-2.5 py-0.5 text-xs text-slate-500"
                              }
                            >
                              {c.status}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            {portInfo.items.length === 0 ? (
                              <span className="text-slate-500">—</span>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1">
                                {portInfo.items.map((port) => (
                                  <span
                                    key={port}
                                    className="inline-block whitespace-nowrap rounded-md border border-slate-800/80 bg-elevated/80 px-1.5 py-0.5 font-mono text-xs text-slate-300"
                                  >
                                    {port}
                                  </span>
                                ))}
                                {portInfo.extra > 0 && (
                                  <span className="whitespace-nowrap text-xs text-slate-500">
                                    +{portInfo.extra}
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => void openInspect(c)}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                              >
                                <Code2 className="h-3.5 w-3.5 shrink-0" />
                                详情
                              </button>
                              <button
                                type="button"
                                onClick={() => void loadLogs(c)}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                              >
                                <ScrollText className="h-3.5 w-3.5 shrink-0" />
                                日志
                              </button>
                              {running ? (
                                <button
                                  type="button"
                                  onClick={() => void requestContainerAction(c, "stop")}
                                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-500/35 bg-amber-500/8 px-2.5 py-1 text-xs font-medium text-amber-600 transition hover:bg-amber-500/15 dark:text-amber-400"
                                >
                                  <Square className="h-3.5 w-3.5 shrink-0" />
                                  停止
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void requestContainerAction(c, "start")}
                                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-emerald-500/35 bg-emerald-500/8 px-2.5 py-1 text-xs font-medium text-emerald-600 transition hover:bg-emerald-500/15 dark:text-emerald-400"
                                >
                                  <Play className="h-3.5 w-3.5 shrink-0" />
                                  启动
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void requestContainerAction(c, "restart")}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-700/80 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-elevated"
                              >
                                <RotateCw className="h-3.5 w-3.5 shrink-0" />
                                重启
                              </button>
                              <button
                                type="button"
                                onClick={() => void requestContainerAction(c, "remove")}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/8 px-2.5 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-500/15 dark:text-rose-400"
                              >
                                <Trash2 className="h-3.5 w-3.5 shrink-0" />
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
          )
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-800 bg-surface">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="border-b border-slate-800 bg-elevated/60 text-xs text-slate-500">
                <tr>
                  <th className="whitespace-nowrap px-4 py-2.5 font-medium">镜像标签</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-medium">短 ID</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-medium">体积</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-medium">创建时间</th>
                  <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {images.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-sm text-slate-500">
                      {loading ? "正在加载本地镜像..." : "暂无匹配的本地镜像"}
                    </td>
                  </tr>
                ) : (
                  images.map((img) => {
                    const tagsLabel = img.repoTags.join(", ");
                    return (
                      <tr key={img.id} className="transition hover:bg-accent-soft/25">
                        <td className="max-w-[320px] px-4 py-3">
                          <div
                            className="truncate font-mono text-xs font-medium text-slate-100"
                            title={tagsLabel}
                          >
                            {tagsLabel}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-500">
                          {img.shortId}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-300">
                          {formatBytes(img.sizeBytes)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-400">
                          {formatDate(img.createdTs)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => void requestRemoveImage(img)}
                            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/8 px-2.5 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-500/15 dark:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5 shrink-0" />
                            删除镜像
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 底部暗色日志抽屉 */}
      {logTarget && (
        <div className="flex h-64 shrink-0 flex-col border-t border-slate-800 bg-[#0B0F0D] text-emerald-100">
          <div className="flex shrink-0 items-center justify-between border-b border-white/10 bg-[#121815] px-4 py-1.5 text-xs">
            <div className="flex items-center gap-3">
              <span className="font-semibold text-white">日志：{logTarget.name}</span>
              {logData && (
                <span className="text-[11px] text-white/50">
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
                className="rounded border border-white/15 bg-black/40 px-2 py-0.5 text-[11px] text-white"
              >
                <option value={100}>末尾 100 行</option>
                <option value={200}>末尾 200 行</option>
                <option value={500}>末尾 500 行</option>
              </select>
              <label className="flex items-center gap-1 text-[11px] text-white/70">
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
                className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
                title="刷新日志"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${logLoading ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                onClick={() => void copyLogs()}
                className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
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
                className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
                title="关闭日志面板"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-emerald-100/90">
            {logLoading
              ? "正在拉取容器日志..."
              : logData && logData.lines.length > 0
                ? logData.lines.join("\n")
                : "（暂无日志输出）"}
          </pre>
        </div>
      )}

      {inspectModal && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClose={() => setInspectModal(null)}
        >
          <div className="flex h-[78vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Code2 className="h-4 w-4 text-accent" />
                <span>容器详情（Inspect）：{inspectModal.name}</span>
              </div>
              <div className="flex items-center gap-2">
                {!inspectModal.loading && inspectModal.json && (
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(inspectModal.json)
                        .then(() => onNotify("已复制容器 Inspect JSON"))
                        .catch(() => onNotify("复制失败，请手动选中复制"));
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制 JSON
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭容器详情"
                  onClick={() => setInspectModal(null)}
                  className="rounded-full bg-elevated p-1 text-slate-400 hover:text-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto bg-code p-4 font-mono text-xs leading-relaxed text-slate-200">
              {inspectModal.loading ? "正在读取容器元数据..." : inspectModal.json}
            </pre>
          </div>
        </ModalBackdrop>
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
