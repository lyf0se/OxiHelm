import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  Box,
  Copy,
  Download,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitFork,
  Globe2,
  HardDrive,
  Link2,
  Pause,
  Pencil,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { ConnectionBrandIcon } from "../components/SoftwareBrandIcon";
import { Button, EmptyState, SearchInput } from "../components/ui";
import { oxiBridge } from "../lib/bridge";
import { startPanelResizeDrag } from "../lib/resizeDrag";
import { inferDefaultHomeDir } from "../lib/termCwd";
import { DockerPanel } from "./DockerPanel";
import {
  formatBytes,
  formatUptimeZh,
  isSshCompatible,
  parentPath,
  type OpsMode,
  type TerminalTab,
} from "./ops/helpers";
import { IntranetTunnelPanel } from "./ops/IntranetTunnelPanel";
import { SiteDeployPanel } from "./ops/SiteDeployPanel";
import { SshTerminalPane, TERM_SHORTCUTS } from "./ops/SshTerminalPane";
import { SslCertPanel } from "./ops/SslCertPanel";
import { WebMonitorPanel } from "./ops/WebMonitorPanel";
import type {
  ConnectionKind,
  ConnectionSummary,
  HostMetricsSnapshot,
  RiskAssessInput,
  RiskAssessment,
  SftpFileEntry,
} from "../types/oxihelm";

const OPS_KINDS: ConnectionKind[] = ["ssh", "ssh_tunnel", "rdp", "telnet", "serial"];

const OPS_KIND_BADGE: Record<string, string> = {
  ssh: "SSH",
  ssh_tunnel: "隧道",
  rdp: "RDP",
  telnet: "Telnet",
  serial: "串口",
};

interface OpsWorkbenchProps {
  isActive?: boolean;
  connections: ConnectionSummary[];
  selectedConnId: string | null;
  opsOpenRequest?: { connId: string; tick: number } | null;
  onSelectConnection: (id: string) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  onNotify: (msg: string) => void;
}

/**
 * 运维中枢：顶部横向分段子导航（服务器 / Docker / 网站部署 / SSL 证书 / 网页监控 / 内网穿透）。
 * 仅「服务器」子页展示左侧连接列表（并在切至其他子页时隐藏保留终端会话缓冲）；其余 5 个子页全部使用全宽画布。
 */
export function OpsWorkbench({
  isActive = true,
  connections,
  selectedConnId,
  opsOpenRequest,
  onSelectConnection,
  onOpenNewConnection,
  onEditConnection,
  onDeleteConnection,
  onNotify,
}: OpsWorkbenchProps) {
  const [opsMode, setOpsMode] = useState<OpsMode>("ssh");
  const [mountedOpsModes, setMountedOpsModes] = useState<Record<OpsMode, boolean>>({
    ssh: true,
    docker: false,
    sites: false,
    ssl: false,
    monitor: false,
    tunnel: false,
  });
  const [activeOpsConnId, setActiveOpsConnId] = useState<string | null>(() => {
    const matched = connections.find((c) => c.id === selectedConnId && OPS_KINDS.includes(c.kind));
    return matched?.id ?? null;
  });
  const [viewMode, setViewMode] = useState<"terminal" | "sftp" | "split">("split");
  const [connQuery, setConnQuery] = useState("");
  const [connectedIds, setConnectedIds] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [openingTab, setOpeningTab] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(244);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setMountedOpsModes((prev) => (prev[opsMode] ? prev : { ...prev, [opsMode]: true }));
  }, [opsMode]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      // 保险库锁定或组件卸载时主动释放远端 SSH PTY 会话，避免后台残留悬空连接
      for (const tab of tabsRef.current) {
        void oxiBridge.sshCloseTerminal(tab.sessionId).catch(() => {});
      }
    };
  }, []);

  const [error, setError] = useState<string | null>(null);

  // 按连接隔离保存指标、错误、SFTP 目录与多终端标签，切换主机或跨模块绝不销毁会话
  const [metricsByConn, setMetricsByConn] = useState<Record<string, HostMetricsSnapshot | null>>(
    {},
  );
  const [metricsErrorByConn, setMetricsErrorByConn] = useState<Record<string, string | null>>({});
  const [loadingMetricsByConn, setLoadingMetricsByConn] = useState<Record<string, boolean>>({});
  const [autoMetrics, setAutoMetrics] = useState(true);
  const metricsInFlightRef = useRef<Record<string, boolean>>({});
  const metricsFailCountRef = useRef<Record<string, number>>({});

  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const tabsRef = useRef<TerminalTab[]>([]);
  tabsRef.current = tabs;
  const openingConnRef = useRef<Record<string, boolean>>({});
  const lastHandledOpsOpenTickRef = useRef<number>(0);
  const [activeTabByConn, setActiveTabByConn] = useState<Record<string, string | null>>({});

  const [sftpByConn, setSftpByConn] = useState<
    Record<string, { path: string; entries: SftpFileEntry[] }>
  >({});
  const [loadingSftp, setLoadingSftp] = useState(false);
  const [followTermCwd, setFollowTermCwd] = useState(true);
  const cwdSyncTimerRef = useRef<number | null>(null);

  // 在线编辑、传输与重命名/权限弹窗
  const [editingFile, setEditingFile] = useState<{ path: string; content: string } | null>(null);
  const [transferModal, setTransferModal] = useState<{
    mode: "upload" | "download" | "mkdir";
    localPath: string;
    remotePath: string;
  } | null>(null);
  const [entryActionModal, setEntryActionModal] = useState<
    | { mode: "rename"; entry: SftpFileEntry; nextPath: string }
    | { mode: "chmod"; entry: SftpFileEntry; octalMode: string }
    | null
  >(null);

  // 风控确认弹窗
  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  // 当全局选中项切换为运维连接时同步本地指针；切去数据库或 HTTP 连接时保留原运维主机
  useEffect(() => {
    if (!selectedConnId) return;
    const matched = connections.find((c) => c.id === selectedConnId && OPS_KINDS.includes(c.kind));
    if (matched) {
      setActiveOpsConnId(matched.id);
    }
  }, [selectedConnId, connections]);

  // 仅当运维连接被真正删除时清理其缓存与终端标签（副作用放在 updater 外避免严格模式重复触发）
  useEffect(() => {
    const validOpsIds = new Set(
      connections.filter((c) => OPS_KINDS.includes(c.kind)).map((c) => c.id),
    );
    setActiveOpsConnId((prev) => (prev && validOpsIds.has(prev) ? prev : null));
    const removed = tabsRef.current.filter((t) => !validOpsIds.has(t.connectionId));
    if (removed.length > 0) {
      for (const r of removed) {
        void oxiBridge.sshCloseTerminal(r.sessionId).catch(() => {});
      }
      setTabs((prev) => prev.filter((t) => validOpsIds.has(t.connectionId)));
    }
  }, [connections]);

  const sshConnections = useMemo(() => {
    const q = connQuery.trim().toLowerCase();
    return connections.filter((c) => {
      if (!OPS_KINDS.includes(c.kind)) return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.host.toLowerCase().includes(q);
    });
  }, [connections, connQuery]);

  const connection = useMemo(
    () => connections.find((c) => c.id === activeOpsConnId && OPS_KINDS.includes(c.kind)) ?? null,
    [connections, activeOpsConnId],
  );

  const hostTabs = useMemo(
    () => (connection ? tabs.filter((t) => t.connectionId === connection.id) : []),
    [tabs, connection],
  );
  const activeTabId = connection
    ? activeTabByConn[connection.id] ?? hostTabs[0]?.sessionId ?? null
    : null;
  const metrics = connection ? metricsByConn[connection.id] ?? null : null;
  const metricsError = connection ? metricsErrorByConn[connection.id] ?? null : null;
  const loadingMetrics = connection ? Boolean(loadingMetricsByConn[connection.id]) : false;
  const sftpState = connection
    ? sftpByConn[connection.id] ?? { path: "", entries: [] }
    : { path: "", entries: [] };
  const sftpPath = sftpState.path;
  const sftpEntries = sftpState.entries;

  const connectedCount = useMemo(
    () => sshConnections.filter((c) => connectedIds[c.id]).length,
    [sshConnections, connectedIds],
  );

  const sshOnlyConnections = useMemo(
    () => sshConnections.filter((c) => isSshCompatible(c.kind)),
    [sshConnections],
  );

  const activateServerConnection = useCallback(
    (id: string) => {
      if (!id) return;
      setActiveOpsConnId(id);
      onSelectConnection(id);
      setConnectedIds((prev) => ({ ...prev, [id]: true }));
    },
    [onSelectConnection],
  );

  // 切换主机时仅清除临时操作错误与未保存的编辑弹窗状态，保留所有终端会话与指标缓存
  useEffect(() => {
    setError(null);
    setEditingFile(null);
  }, [connection?.id]);

  const fetchMetricsForConn = useCallback(
    async (connId: string, opts?: { resetFailures?: boolean; silent?: boolean }) => {
      if (opts?.resetFailures) {
        metricsFailCountRef.current[connId] = 0;
      }
      if (metricsInFlightRef.current[connId]) return;
      metricsInFlightRef.current[connId] = true;
      setLoadingMetricsByConn((prev) => ({ ...prev, [connId]: true }));
      try {
        const snap = await oxiBridge.sshHostMetrics(connId);
        metricsFailCountRef.current[connId] = 0;
        setMetricsByConn((prev) => ({ ...prev, [connId]: snap }));
        setMetricsErrorByConn((prev) => ({ ...prev, [connId]: null }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        metricsFailCountRef.current[connId] = (metricsFailCountRef.current[connId] ?? 0) + 1;
        setMetricsErrorByConn((prev) => ({ ...prev, [connId]: msg }));
        if (!opts?.silent) {
          setError(msg);
        }
      } finally {
        metricsInFlightRef.current[connId] = false;
        setLoadingMetricsByConn((prev) => ({ ...prev, [connId]: false }));
      }
    },
    [],
  );

  const handleLoadMetrics = useCallback(async () => {
    if (!connection || !isSshCompatible(connection.kind)) return;
    await fetchMetricsForConn(connection.id, { resetFailures: true, silent: true });
  }, [connection, fetchMetricsForConn]);

  // 自动每 5 秒刷新当前可见 SSH 主机的无代理指标（切走页面或窗口不可见时自动暂停）
  useEffect(() => {
    if (!isActive || opsMode !== "ssh" || !autoMetrics || !connection || !isSshCompatible(connection.kind)) {
      return;
    }
    const connId = connection.id;
    void fetchMetricsForConn(connId, { silent: true });
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if ((metricsFailCountRef.current[connId] ?? 0) >= 3) return;
      void fetchMetricsForConn(connId, { silent: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [isActive, opsMode, autoMetrics, connection?.id, connection?.kind, fetchMetricsForConn]);

  const setCurrentSftpPath = useCallback(
    (nextPath: string) => {
      if (!connection) return;
      const connId = connection.id;
      setSftpByConn((prev) => ({
        ...prev,
        [connId]: {
          path: nextPath,
          entries: prev[connId]?.entries ?? [],
        },
      }));
    },
    [connection],
  );

  const handleLoadSftp = useCallback(
    async (pathOverride?: string, connIdOverride?: string) => {
      const targetConn = connIdOverride
        ? connections.find((c) => c.id === connIdOverride)
        : connection;
      if (!targetConn || !isSshCompatible(targetConn.kind)) return;
      const connId = targetConn.id;
      const targetPath = pathOverride ?? sftpByConn[connId]?.path ?? "";
      setLoadingSftp(true);
      setError(null);
      try {
        const res = await oxiBridge.sftpListDir(connId, targetPath);
        setSftpByConn((prev) => ({
          ...prev,
          [connId]: { path: res.cwd, entries: res.entries },
        }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingSftp(false);
      }
    },
    [connection, connections, sftpByConn],
  );

  const handleTerminalCwdDetected = useCallback(
    (connId: string, cwd: string) => {
      if (!followTermCwd) return;
      if (!connection || connection.id !== connId) return;
      if (viewMode === "terminal") return;
      const currentPath = sftpByConn[connId]?.path ?? "";
      if (currentPath === cwd) return;
      if (cwdSyncTimerRef.current !== null) {
        window.clearTimeout(cwdSyncTimerRef.current);
      }
      cwdSyncTimerRef.current = window.setTimeout(() => {
        cwdSyncTimerRef.current = null;
        void handleLoadSftp(cwd, connId);
      }, 260);
    },
    [followTermCwd, connection, viewMode, sftpByConn, handleLoadSftp],
  );

  useEffect(() => {
    return () => {
      if (cwdSyncTimerRef.current !== null) {
        window.clearTimeout(cwdSyncTimerRef.current);
        cwdSyncTimerRef.current = null;
      }
    };
  }, []);

  const handleOpenTerminalForConn = useCallback(
    async (targetConn: ConnectionSummary, opts?: { onlyIfEmpty?: boolean }) => {
      if (!isSshCompatible(targetConn.kind)) return;
      const connId = targetConn.id;
      const connName = targetConn.name;
      if (openingConnRef.current[connId]) return;
      if (opts?.onlyIfEmpty) {
        const existing = tabsRef.current.find((t) => t.connectionId === connId);
        if (existing) {
          setActiveTabByConn((prev) => ({ ...prev, [connId]: prev[connId] ?? existing.sessionId }));
          return;
        }
      }
      openingConnRef.current[connId] = true;
      setOpeningTab(true);
      setError(null);
      try {
        const opened = await oxiBridge.sshOpenTerminal(connId, 100, 28);
        setConnectedIds((prev) => ({ ...prev, [connId]: true }));
        setTabs((prev) => {
          const prefix = `${connName} #`;
          let maxNum = 0;
          for (const t of prev) {
            if (t.connectionId !== connId || !t.label.startsWith(prefix)) continue;
            const n = Number(t.label.slice(prefix.length));
            if (Number.isFinite(n) && n > maxNum) {
              maxNum = n;
            }
          }
          const label = `${prefix}${maxNum + 1}`;
          return [...prev, { sessionId: opened.sessionId, connectionId: connId, label }];
        });
        setActiveTabByConn((prev) => ({ ...prev, [connId]: opened.sessionId }));
        void fetchMetricsForConn(connId, { resetFailures: true, silent: true });
        onNotify("已打开 SSH 终端会话");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        openingConnRef.current[connId] = false;
        setOpeningTab(false);
      }
    },
    [fetchMetricsForConn, onNotify],
  );

  const handleOpenTerminal = useCallback(async () => {
    if (!connection) return;
    await handleOpenTerminalForConn(connection);
  }, [connection, handleOpenTerminalForConn]);

  // 响应从首页双击 SSH 主机跳转进入：自动选中该主机并默认打开 #1 终端
  useEffect(() => {
    if (!opsOpenRequest || opsOpenRequest.tick === lastHandledOpsOpenTickRef.current) return;
    const targetConn = connections.find(
      (c) => c.id === opsOpenRequest.connId && OPS_KINDS.includes(c.kind),
    );
    if (!targetConn) return;
    lastHandledOpsOpenTickRef.current = opsOpenRequest.tick;
    setActiveOpsConnId(targetConn.id);
    setOpsMode("ssh");
    if (isSshCompatible(targetConn.kind)) {
      setConnectedIds((prev) => ({ ...prev, [targetConn.id]: true }));
      void handleOpenTerminalForConn(targetConn, { onlyIfEmpty: true });
    }
  }, [opsOpenRequest, connections, handleOpenTerminalForConn]);

  const handleCloseTab = async (sid: string) => {
    await oxiBridge.sshCloseTerminal(sid);
    const closedTab = tabs.find((t) => t.sessionId === sid);
    setTabs((prev) => {
      const next = prev.filter((t) => t.sessionId !== sid);
      if (closedTab) {
        const connTabsPrev = prev.filter((t) => t.connectionId === closedTab.connectionId);
        const connTabsNext = next.filter((t) => t.connectionId === closedTab.connectionId);
        const closedIdx = connTabsPrev.findIndex((t) => t.sessionId === sid);
        setActiveTabByConn((activePrev) => {
          if (activePrev[closedTab.connectionId] !== sid) return activePrev;
          const fallbackIdx =
            closedIdx >= 0
              ? Math.min(closedIdx, connTabsNext.length - 1)
              : connTabsNext.length - 1;
          return {
            ...activePrev,
            [closedTab.connectionId]: connTabsNext[fallbackIdx]?.sessionId ?? null,
          };
        });
      }
      return next;
    });
  };

  const handleTestSsh = async () => {
    if (!connection || !isSshCompatible(connection.kind)) return;
    setTesting(true);
    setError(null);
    try {
      const res = await oxiBridge.sshTestConnection(connection.id);
      setConnectedIds((prev) => ({ ...prev, [connection.id]: true }));
      onNotify(`${res.message}（${res.elapsedMs} ms）`);
      await Promise.all([handleLoadMetrics(), handleLoadSftp(".")]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleOpenFile = async (entry: SftpFileEntry) => {
    if (!connection) return;
    if (entry.isDir) {
      await handleLoadSftp(entry.path);
      return;
    }
    setError(null);
    try {
      const content = await oxiBridge.sftpReadTextFile(connection.id, entry.path);
      setEditingFile({ path: entry.path, content });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveEditedFile = async () => {
    if (!connection || !editingFile) return;
    const pseudoCmd = `echo write > ${editingFile.path}`;
    const req: RiskAssessInput = {
      domain: "shell",
      command: pseudoCmd,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          await oxiBridge.sftpWriteTextFile({
            connectionId: connection.id,
            remotePath: editingFile.path,
            content: editingFile.content,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          setEditingFile(null);
          onNotify(`已保存远程文件 ${editingFile.path}`);
          await handleLoadSftp();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleDeleteEntry = async (entry: SftpFileEntry) => {
    if (!connection) return;
    const pseudoCmd = entry.isDir ? `rm -r ${entry.path}` : `rm ${entry.path}`;
    const req: RiskAssessInput = {
      domain: "shell",
      command: pseudoCmd,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          await oxiBridge.sftpDelete({
            connectionId: connection.id,
            remotePath: entry.path,
            isDir: entry.isDir,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          onNotify(`已删除远程目标 ${entry.name}`);
          await handleLoadSftp();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleTransferConfirm = async () => {
    if (!connection || !transferModal) return;
    setError(null);
    try {
      if (transferModal.mode === "mkdir") {
        await oxiBridge.sftpMkdir(connection.id, transferModal.remotePath);
        onNotify(`已创建目录 ${transferModal.remotePath}`);
      } else if (transferModal.mode === "upload") {
        const size = await oxiBridge.sftpUploadFile(
          connection.id,
          transferModal.localPath,
          transferModal.remotePath,
        );
        onNotify(`上传成功（${formatBytes(size)}）`);
      } else {
        const size = await oxiBridge.sftpDownloadFile(
          connection.id,
          transferModal.remotePath,
          transferModal.localPath,
        );
        onNotify(`下载成功（${formatBytes(size)}）`);
      }
      setTransferModal(null);
      await handleLoadSftp();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickTransferLocalPath = async () => {
    if (!transferModal || transferModal.mode === "mkdir") return;
    try {
      if (transferModal.mode === "upload") {
        const picked = await oxiBridge.pickOpenFile({ title: "选择要上传的本地文件" });
        if (!picked) return;
        const baseName = picked.split(/[\\/]/).filter(Boolean).pop() ?? "";
        setTransferModal((prev) => {
          if (!prev) return prev;
          const nextRemote =
            baseName && prev.remotePath.endsWith("/")
              ? `${prev.remotePath}${baseName}`
              : prev.remotePath;
          return { ...prev, localPath: picked, remotePath: nextRemote };
        });
      } else {
        const remoteName = transferModal.remotePath.split("/").filter(Boolean).pop() || "download";
        const picked = await oxiBridge.pickSaveFile({
          title: "选择本地保存位置",
          defaultName: remoteName,
        });
        if (!picked) return;
        setTransferModal((prev) => (prev ? { ...prev, localPath: picked } : prev));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEntryActionSubmit = async () => {
    if (!connection || !entryActionModal) return;
    setError(null);
    if (entryActionModal.mode === "rename") {
      const nextPath = entryActionModal.nextPath.trim();
      if (!nextPath || nextPath === entryActionModal.entry.path) {
        setEntryActionModal(null);
        return;
      }
      const req: RiskAssessInput = {
        domain: "shell",
        command: `mv ${entryActionModal.entry.path} ${nextPath}`,
        env: connection.env,
        targetName: connection.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      const oldPath = entryActionModal.entry.path;
      setEntryActionModal(null);
      setPendingRisk({
        req,
        assessment,
        run: async (phrase) => {
          try {
            await oxiBridge.sftpRename({
              connectionId: connection.id,
              oldPath,
              newPath: nextPath,
              confirmed: true,
              confirmPhrase: phrase ?? null,
            });
            onNotify(`已重命名为 ${nextPath}`);
            await handleLoadSftp();
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        },
      });
    } else {
      const cleaned = entryActionModal.octalMode.trim().replace(/^0o?/i, "");
      if (!/^[0-7]{3,4}$/.test(cleaned)) {
        setError("请输入 3~4 位八进制权限值，例如 644 或 755");
        return;
      }
      const modeVal = Number.parseInt(cleaned, 8);
      const targetPath = entryActionModal.entry.path;
      const req: RiskAssessInput = {
        domain: "shell",
        command: `chmod ${cleaned} ${targetPath}`,
        env: connection.env,
        targetName: connection.name,
      };
      const assessment = await oxiBridge.assessCommandRisk(req);
      setEntryActionModal(null);
      setPendingRisk({
        req,
        assessment,
        run: async (phrase) => {
          try {
            await oxiBridge.sftpChmod({
              connectionId: connection.id,
              remotePath: targetPath,
              mode: modeVal,
              confirmed: true,
              confirmPhrase: phrase ?? null,
            });
            onNotify(`已修改权限为 ${cleaned}`);
            await handleLoadSftp();
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        },
      });
    }
  };

  const modeSwitchBar = (
    <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4">
      <div className="flex h-full items-center gap-1 overflow-x-auto">
        {(
          [
            ["ssh", "服务器", TerminalIcon],
            ["docker", "Docker", Box],
            ["sites", "网站部署", Globe2],
            ["ssl", "SSL 证书", ShieldCheck],
            ["monitor", "网页监控", Activity],
            ["tunnel", "内网穿透", GitFork],
          ] as const
        ).map(([id, label, Icon]) => {
          const active = opsMode === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setOpsMode(id)}
              className={`relative inline-flex h-full shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 text-ui-sm transition-colors duration-150 ${
                active
                  ? "font-semibold text-accent"
                  : "font-medium text-slate-400 hover:text-slate-100"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-2 bottom-0 h-[2px] rounded-t-full bg-accent"
                />
              )}
            </button>
          );
        })}
      </div>

      {opsMode === "ssh" && connection && (
        <span className="hidden items-center gap-1.5 rounded-full border border-slate-800 bg-panel px-2.5 py-1 font-mono text-xs text-slate-400 xl:inline-flex">
          <span
            className={`h-2 w-2 rounded-full ${
              connectedIds[connection.id] ? "bg-emerald-500" : "bg-slate-400"
            }`}
          />
          {connection.name}
        </span>
      )}

      {(opsMode === "sites" || opsMode === "ssl") && sshOnlyConnections.length > 0 && (
        <select
          aria-label="选择目标服务器"
          value={connection && connectedIds[connection.id] ? connection.id : ""}
          onChange={(e) => activateServerConnection(e.target.value)}
          className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 outline-none focus:border-accent"
        >
          <option value="">选择目标服务器...</option>
          {sshOnlyConnections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.host})
            </option>
          ))}
        </select>
      )}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {modeSwitchBar}

      {/* 仅「服务器」子页展示左侧连接列表与终端工作区；切至其他子页时隐藏但保持挂载以保留 SSH 终端历史 */}
      <div
        hidden={opsMode !== "ssh"}
        className={opsMode === "ssh" ? "flex min-h-0 flex-1 overflow-hidden" : "hidden"}
      >
        {/* 左侧中性冷瓷 SSH 服务器列表栏 */}
        <aside
          ref={sidebarAsideRef}
          style={{ width: sidebarWidth }}
          className="flex shrink-0 flex-col bg-canvas/35"
        >
          <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2.5">
            <SearchInput
              value={connQuery}
              onChange={setConnQuery}
              placeholder="搜索连接"
              containerClassName="min-w-0 flex-1"
            />
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => onOpenNewConnection("ssh")}
            >
              新建
            </Button>
          </div>

          <div className="flex items-center justify-between px-3 py-1.5 text-2xs font-medium text-slate-400">
            <span className="tabular-nums">连接列表 · {sshConnections.length}</span>
            <span className="tabular-nums">{connectedCount} 已连接</span>
          </div>

          <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3 text-xs">
            {sshConnections.length === 0 ? (
              <div className="mt-4 rounded-xl border border-slate-800/80 bg-panel/60 px-3 py-6 text-center text-xs text-slate-400">
                点击「新建」添加 SSH 主机
              </div>
            ) : (
              sshConnections.map((conn) => {
                const active = conn.id === connection?.id;
                const isConn = Boolean(connectedIds[conn.id]);
                return (
                  <div
                    key={conn.id}
                    onClick={() => {
                      setActiveOpsConnId(conn.id);
                      onSelectConnection(conn.id);
                    }}
                    onDoubleClick={() => {
                      setActiveOpsConnId(conn.id);
                      onSelectConnection(conn.id);
                      setConnectedIds((prev) => ({ ...prev, [conn.id]: true }));
                      if (isSshCompatible(conn.kind)) {
                        void handleOpenTerminalForConn(conn, { onlyIfEmpty: true });
                      }
                    }}
                    className={`group relative flex cursor-pointer items-center justify-between overflow-hidden rounded-xl border bg-panel py-2.5 pl-3 pr-2 transition ${
                      active
                        ? "border-accent-border bg-accent-soft/45 shadow-2xs"
                        : "border-slate-800/75 hover:border-slate-700"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full"
                      style={{ backgroundColor: conn.color || (isConn ? "#10B981" : "#7C3AED") }}
                    />
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="relative shrink-0">
                        <ConnectionBrandIcon kind={conn.kind} size="sm" accentColor={conn.color} />
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-panel ${
                            isConn ? "bg-emerald-500" : "bg-slate-400"
                          }`}
                        />
                      </span>
                      <div className="min-w-0 flex-1 leading-tight">
                        <div className="flex items-center gap-1">
                          <span className="truncate font-semibold text-slate-100">
                            {conn.name}
                          </span>
                          {conn.env === "prod" && (
                            <span className="shrink-0 rounded bg-red-500/15 px-1.5 py-0.5 text-2xs font-bold text-red-400">
                              PROD
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 truncate text-xs text-slate-500">
                          <span
                            className={`rounded px-1 py-0.2 font-mono text-2xs font-semibold ${
                              isConn
                                ? "bg-blue-500/15 text-blue-400"
                                : "bg-elevated text-slate-500"
                            }`}
                          >
                            {OPS_KIND_BADGE[conn.kind] ?? conn.kind.toUpperCase()}
                          </span>
                          <span className="truncate font-mono">
                            {conn.kind === "serial"
                              ? `${conn.host}${conn.database ? ` · ${conn.database}` : ""}`
                              : `${conn.host}:${conn.port || 22}`}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditConnection(conn);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                        title="编辑连接"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteConnection(conn);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                        title="删除连接"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* 可拖拽侧栏分割线 */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整 SSH 列表宽度"
          title="拖动调整宽度"
          onMouseDown={(e) => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = startPanelResizeDrag({
              event: e,
              axis: "x",
              startSize: sidebarWidth,
              min: 200,
              max: 380,
              targetEl: sidebarAsideRef.current,
              onCommit: setSidebarWidth,
            });
          }}
          className="relative w-px shrink-0 cursor-col-resize bg-slate-800 before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-y-0 after:-left-px after:z-10 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
        />

        {/* 右侧工作区：远程终端 & SFTP / 非 SSH 摘要卡 / 空态 */}
        {!connection ? (
          <div className="oxi-velvet-stage flex flex-1 flex-col items-center justify-center overflow-y-auto p-8">
            <EmptyState
              icon={<Server className="h-6 w-6 text-accent" />}
              title="远程终端"
              description="选择或新建 SSH 主机，开启多标签终端、实时系统监控与并排 SFTP 文件管理"
              action={
                <Button
                  variant="primary"
                  size="md"
                  icon={<Plus className="h-4 w-4" />}
                  onClick={() => onOpenNewConnection("ssh")}
                >
                  新建 SSH 主机
                </Button>
              }
            >
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                {(
                  [
                    { mode: "docker", title: "Docker 容器", icon: Box },
                    { mode: "sites", title: "网站与反代", icon: Globe2 },
                    { mode: "monitor", title: "网页监控", icon: Activity },
                  ] as const
                ).map(({ mode, title, icon: SubIcon }) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setOpsMode(mode)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-slate-800/90 bg-panel/85 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors duration-150 hover:border-accent-border hover:bg-accent-soft/45 hover:text-slate-100"
                  >
                    <SubIcon className="h-3.5 w-3.5 text-accent" />
                    <span>{title}</span>
                  </button>
                ))}
              </div>
            </EmptyState>
          </div>
        ) : !isSshCompatible(connection.kind) ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8">
            <div className="w-full max-w-md space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-sm">
              <div className="flex items-center gap-3">
                <ConnectionBrandIcon kind={connection.kind} size="md" accentColor={connection.color} />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-base font-bold text-slate-100">
                      {connection.name}
                    </h3>
                    <span className="rounded bg-elevated px-2 py-0.5 font-mono text-2xs font-semibold text-slate-300">
                      {OPS_KIND_BADGE[connection.kind] ?? connection.kind.toUpperCase()}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-xs text-slate-500">
                    {connection.kind === "serial"
                      ? `${connection.host} · ${connection.database || "115200"} bps`
                      : `${connection.username ? `${connection.username}@` : ""}${connection.host}:${connection.port}`}
                  </div>
                </div>
              </div>

              {connection.notes && (
                <div className="rounded-xl border border-slate-800/80 bg-panel px-3.5 py-2.5 text-xs text-slate-400">
                  {connection.notes}
                </div>
              )}

              <div className="rounded-xl border border-slate-800/80 bg-elevated/45 px-3.5 py-2.5 text-xs text-slate-400">
                当前凭证已通过 AES-256-GCM 加密保存在本地保险库；{OPS_KIND_BADGE[connection.kind]} 原生交互会话规划中。
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={async () => {
                    const addr =
                      connection.kind === "serial"
                        ? `${connection.host} (${connection.database || "115200"} bps)`
                        : `${connection.host}:${connection.port}`;
                    await navigator.clipboard?.writeText(addr);
                    onNotify(`已复制连接地址：${addr}`);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制连接地址</span>
                </button>
                <button
                  type="button"
                  onClick={() => onEditConnection(connection)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-elevated"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  <span>编辑连接</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* 顶部会话与视图切换工具栏 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: connection.color || "#7C3AED" }}
                />
                <span className="truncate text-sm font-bold text-slate-100">
                  {connection.name}
                </span>
                <span className="font-mono text-xs text-slate-500">
                  {connection.username || "root"}@{connection.host}:{connection.port || 22}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex overflow-hidden rounded-lg border border-slate-800 bg-elevated/60 p-0.5 text-xs">
                  {(
                    [
                      ["terminal", "终端"],
                      ["sftp", "SFTP 文件"],
                      ["split", "并排分屏"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setViewMode(id)}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        viewMode === id
                          ? "bg-accent text-accent-fg"
                          : "text-slate-400 hover:text-slate-100"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  disabled={testing}
                  onClick={() => void handleTestSsh()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
                >
                  <PlugZap className="h-3.5 w-3.5" />
                  {testing ? "探测中..." : "测试连接"}
                </button>
              </div>
            </div>

            {/* 无代理主机指标条（每 5 秒自动采集刷新，固定高度单行紧凑排版防抖动） */}
            <div className="flex h-8 shrink-0 flex-nowrap items-center justify-between gap-3 overflow-hidden border-b border-slate-800 bg-elevated/35 px-4 text-xs text-slate-400">
              {metrics ? (
                <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-3.5 overflow-hidden whitespace-nowrap font-mono">
                  <span className="inline-flex max-w-44 shrink-0 items-center gap-1 truncate font-semibold text-accent">
                    <Activity className="h-3 w-3 shrink-0" />
                    <span className="truncate">
                      {metrics.hostname} ({metrics.kernel})
                    </span>
                  </span>
                  <span className="shrink-0">
                    负载：{metrics.loadAvg} ({metrics.cpuCores}C)
                  </span>
                  <span className="shrink-0">
                    内存：{metrics.memUsedMb}/{metrics.memTotalMb} MB
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <HardDrive className="h-3 w-3 shrink-0" />
                    磁盘：{metrics.diskSummary}
                  </span>
                  <span
                    className="hidden shrink-0 text-slate-500 xl:inline"
                    title={`服务器连续运行时间：${metrics.uptime}`}
                  >
                    {formatUptimeZh(metrics.uptime)}
                  </span>
                </div>
              ) : metricsError ? (
                <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-hidden whitespace-nowrap text-amber-400">
                  <span className="truncate">指标采集失败：{metricsError}</span>
                  <button
                    type="button"
                    onClick={() => void handleLoadMetrics()}
                    className="shrink-0 rounded border border-amber-500/40 bg-panel px-1.5 py-0.5 text-2xs font-medium hover:bg-elevated"
                  >
                    重试
                  </button>
                </div>
              ) : (
                <span className="min-w-0 flex-1 truncate">
                  {autoMetrics
                    ? "正在自动采集服务器负载与磁盘指标（每 5 秒刷新）..."
                    : "已暂停自动采集服务器指标"}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-slate-500">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      autoMetrics
                        ? loadingMetrics
                          ? "animate-pulse bg-sky-500"
                          : "bg-emerald-500"
                        : "bg-slate-500"
                    }`}
                  />
                  <span>{autoMetrics ? "每 5s 自动刷新" : "已暂停自动刷新"}</span>
                </span>
                <button
                  type="button"
                  aria-label="切换自动刷新指标"
                  onClick={() => {
                    setAutoMetrics((prev) => {
                      const next = !prev;
                      if (next && connection) {
                        metricsFailCountRef.current[connection.id] = 0;
                      }
                      return next;
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100"
                >
                  {autoMetrics ? (
                    <>
                      <Pause className="h-2.5 w-2.5" />
                      暂停
                    </>
                  ) : (
                    <>
                      <Play className="h-2.5 w-2.5" />
                      恢复
                    </>
                  )}
                </button>
              </div>
            </div>

            {error && (
              <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
                {error}
              </div>
            )}

            {/* 主体：终端 / SFTP / 并排分屏（切到全屏 SFTP 时保持终端 DOM 挂载不销毁会话） */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                hidden={viewMode === "sftp"}
                className={
                  viewMode === "sftp"
                    ? "hidden"
                    : `flex min-w-0 flex-1 flex-col overflow-hidden bg-panel ${
                        viewMode === "split" ? "border-r border-slate-800" : ""
                      }`
                }
              >
                {/* 终端会话标签栏：仅打开终端后显示，并在标签列表右侧放置简洁 + 按钮 */}
                {hostTabs.length > 0 && (
                  <div
                    role="region"
                    aria-label="终端标签栏"
                    className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-800 bg-elevated/40 px-2.5 py-1.5"
                  >
                    {hostTabs.map((tab) => (
                      <div
                        key={tab.sessionId}
                        onClick={() =>
                          setActiveTabByConn((prev) => ({
                            ...prev,
                            [tab.connectionId]: tab.sessionId,
                          }))
                        }
                        className={`flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-xs transition ${
                          activeTabId === tab.sessionId
                            ? "border border-accent-border bg-accent-soft font-semibold text-accent"
                            : "text-slate-400 hover:bg-panel"
                        }`}
                      >
                        <span className="truncate font-mono">{tab.label}</span>
                        <button
                          type="button"
                          aria-label={`关闭 ${tab.label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCloseTab(tab.sessionId);
                          }}
                          className="rounded p-0.5 hover:bg-slate-800"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      disabled={openingTab}
                      aria-label="新建终端"
                      title={`新建终端 (${TERM_SHORTCUTS.newTab})`}
                      onClick={() => void handleOpenTerminal()}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-dashed border-slate-700 bg-panel text-slate-300 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent disabled:opacity-50"
                    >
                      {openingTab ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                )}

                {/* 持久终端渲染容器：所有主机的终端实例保持挂载以完整保留输出历史 */}
                <div className="min-h-0 flex-1 bg-panel p-2.5">
                  {hostTabs.length === 0 && (
                    <div className="oxi-hero-glow flex h-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 text-xs text-slate-500">
                      <span>双击左侧主机或点击下方按钮打开交互式终端</span>
                      <button
                        type="button"
                        disabled={openingTab}
                        onClick={() => void handleOpenTerminal()}
                        className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                      >
                        连接 {connection.host}
                      </button>
                    </div>
                  )}
                  <div
                    hidden={hostTabs.length === 0}
                    className={
                      hostTabs.length === 0
                        ? "hidden"
                        : "flex h-full flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0B0F0D] shadow-sm"
                    }
                  >
                    <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#121815] px-3 font-mono text-xs">
                      <div className="flex min-w-0 items-center gap-2 text-emerald-400">
                        <span className="shrink-0">&gt;_ TERMINAL</span>
                        <span className="text-white/25">|</span>
                        <span className="truncate text-white/70">实时 PTY 会话</span>
                      </div>
                      <span className="hidden shrink-0 text-white/70 lg:inline">
                        复制 {TERM_SHORTCUTS.copy} · 粘贴 {TERM_SHORTCUTS.paste} · 新建{" "}
                        {TERM_SHORTCUTS.newTab} · 右键菜单
                      </span>
                    </div>
                    <div className="min-h-0 flex-1 p-1.5">
                      {tabs.map((tab) => {
                        const tabConn = connections.find((c) => c.id === tab.connectionId);
                        return (
                          <SshTerminalPane
                            key={tab.sessionId}
                            sessionId={tab.sessionId}
                            active={
                              isActive &&
                              opsMode === "ssh" &&
                              viewMode !== "sftp" &&
                              tab.connectionId === connection.id &&
                              activeTabId === tab.sessionId
                            }
                            homeDir={inferDefaultHomeDir(tabConn?.username)}
                            onCwdDetected={(cwd) =>
                              handleTerminalCwdDetected(tab.connectionId, cwd)
                            }
                            onClosed={(reason) =>
                              setTabs((prev) =>
                                prev.map((t) =>
                                  t.sessionId === tab.sessionId
                                    ? { ...t, closedReason: reason }
                                    : t,
                                ),
                              )
                            }
                            onNotify={onNotify}
                            onNewTerminal={() => void handleOpenTerminal()}
                          />
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              {(viewMode === "sftp" || viewMode === "split") && (
                <div
                  className={`flex min-w-0 flex-col overflow-hidden bg-panel ${
                    viewMode === "split" ? "w-88 shrink-0" : "flex-1"
                  }`}
                >
                  {/* SFTP 路径与操作栏 */}
                  <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2">
                    <button
                      type="button"
                      title="返回上级目录"
                      onClick={() => void handleLoadSftp(parentPath(sftpPath || "/"))}
                      className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-300 hover:bg-elevated"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="text"
                      value={sftpPath}
                      onChange={(e) => setCurrentSftpPath(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void handleLoadSftp()}
                      placeholder="/root"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
                    />
                    <button
                      type="button"
                      title={followTermCwd ? "已开启：跟随终端目录切换" : "已暂停：点击跟随终端目录切换"}
                      onClick={() => setFollowTermCwd((v) => !v)}
                      className={`rounded-lg border p-1.5 transition ${
                        followTermCwd
                          ? "border-accent-border bg-accent-soft text-accent"
                          : "border-slate-700 bg-panel text-slate-400 hover:bg-elevated"
                      }`}
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="刷新目录"
                      disabled={loadingSftp}
                      onClick={() => void handleLoadSftp()}
                      className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-300 hover:bg-elevated"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingSftp ? "animate-spin" : ""}`} />
                    </button>
                    <button
                      type="button"
                      title="新建目录"
                      onClick={() =>
                        setTransferModal({
                          mode: "mkdir",
                          localPath: "",
                          remotePath: `${(sftpPath || "/root").replace(/\/+$/, "")}/new_folder`,
                        })
                      }
                      className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-300 hover:bg-elevated"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="上传本地文件"
                      onClick={() =>
                        setTransferModal({
                          mode: "upload",
                          localPath: "",
                          remotePath: `${(sftpPath || "/root").replace(/\/+$/, "")}/`,
                        })
                      }
                      className="rounded-lg border border-slate-700 bg-panel p-1.5 text-slate-300 hover:bg-elevated"
                    >
                      <Upload className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* SFTP 文件列表 */}
                  <div className="flex-1 overflow-y-auto p-2 text-xs">
                    {sftpEntries.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        点击刷新按钮或「测试连接」加载远端 SFTP 文件目录
                      </div>
                    ) : (
                      <div className="space-y-0.5">
                        {sftpEntries.map((entry) => (
                          <div
                            key={entry.path}
                            onDoubleClick={() => void handleOpenFile(entry)}
                            className="group flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-elevated/80"
                          >
                            <button
                              type="button"
                              onClick={() => void handleOpenFile(entry)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              {entry.isDir ? (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              ) : (
                                <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                              )}
                              <span className="truncate font-mono text-slate-100">
                                {entry.name}
                              </span>
                            </button>
                            <span className="shrink-0 font-mono text-xs text-slate-500">
                              {entry.isDir ? "DIR" : formatBytes(entry.size)}
                            </span>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100">
                              <button
                                type="button"
                                title="重命名 / 移动"
                                onClick={() =>
                                  setEntryActionModal({
                                    mode: "rename",
                                    entry,
                                    nextPath: entry.path,
                                  })
                                }
                                className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title={`修改权限（当前 ${entry.permissions}）`}
                                onClick={() => {
                                  const m = entry.permissions.match(/\((\d{3,4})\)/);
                                  setEntryActionModal({
                                    mode: "chmod",
                                    entry,
                                    octalMode: m?.[1] ?? (entry.isDir ? "755" : "644"),
                                  });
                                }}
                                className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                              >
                                <ShieldCheck className="h-3 w-3" />
                              </button>
                              {!entry.isDir && (
                                <button
                                  type="button"
                                  title="下载到本地"
                                  onClick={() =>
                                    setTransferModal({
                                      mode: "download",
                                      remotePath: entry.path,
                                      localPath: "",
                                    })
                                  }
                                  className="rounded p-1 text-slate-400 hover:bg-panel hover:text-slate-100"
                                >
                                  <Download className="h-3 w-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                title="删除（触发风控确认）"
                                onClick={() => void handleDeleteEntry(entry)}
                                className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {(opsMode === "docker" || mountedOpsModes.docker) && (
        <div
          hidden={opsMode !== "docker"}
          className={opsMode === "docker" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <DockerPanel sshConnections={sshOnlyConnections} onNotify={onNotify} />
        </div>
      )}
      {(opsMode === "sites" || mountedOpsModes.sites) && (
        <div
          hidden={opsMode !== "sites"}
          className={opsMode === "sites" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <SiteDeployPanel
            connection={connection}
            active={Boolean(connection && connectedIds[connection.id])}
            sshConnections={sshOnlyConnections}
            onActivateConnection={activateServerConnection}
            onNotify={onNotify}
          />
        </div>
      )}
      {(opsMode === "ssl" || mountedOpsModes.ssl) && (
        <div
          hidden={opsMode !== "ssl"}
          className={opsMode === "ssl" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <SslCertPanel
            connection={connection}
            active={Boolean(connection && connectedIds[connection.id])}
            sshConnections={sshOnlyConnections}
            onActivateConnection={activateServerConnection}
            onNotify={onNotify}
          />
        </div>
      )}
      {(opsMode === "monitor" || mountedOpsModes.monitor) && (
        <div
          hidden={opsMode !== "monitor"}
          className={opsMode === "monitor" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <WebMonitorPanel onNotify={onNotify} />
        </div>
      )}
      {(opsMode === "tunnel" || mountedOpsModes.tunnel) && (
        <div
          hidden={opsMode !== "tunnel"}
          className={opsMode === "tunnel" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <IntranetTunnelPanel active={opsMode === "tunnel"} onNotify={onNotify} />
        </div>
      )}

      {/* 在线文本编辑弹窗 */}
      {editingFile && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClose={() => setEditingFile(null)}
        >
          <div className="flex h-[75vh] w-full max-w-3xl flex-col rounded-2xl border border-slate-800 bg-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="truncate font-mono text-xs font-semibold text-slate-100">
                在线编辑：{editingFile.path}
              </div>
              <button
                type="button"
                onClick={() => setEditingFile(null)}
                className="rounded-full bg-elevated p-1 text-slate-400 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              value={editingFile.content}
              onChange={(e) => setEditingFile({ ...editingFile, content: e.target.value })}
              className="min-h-0 flex-1 resize-none bg-code p-4 font-mono text-xs leading-relaxed text-slate-100 outline-none"
            />
            <div className="flex items-center justify-between border-t border-slate-800 px-4 py-3">
              <span className="text-2xs text-slate-500">
                保存远程文件将经过 Rust 本地风控弹窗二次确认
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setEditingFile(null)}
                  className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveEditedFile()}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <Save className="h-3.5 w-3.5" />
                  保存到服务器
                </button>
              </div>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* 上传 / 下载 / 新建目录弹窗 */}
      {transferModal && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClose={() => setTransferModal(null)}
        >
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl">
            <h3 className="text-sm font-bold text-slate-100">
              {transferModal.mode === "mkdir"
                ? "新建远程目录"
                : transferModal.mode === "upload"
                  ? "上传本地文件到服务器"
                  : "下载远程文件到本地"}
            </h3>
            {transferModal.mode !== "mkdir" && (
              <div>
                <label className="mb-1 block text-2xs text-slate-400">本地文件路径</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={transferModal.localPath}
                    onChange={(e) =>
                      setTransferModal({ ...transferModal, localPath: e.target.value })
                    }
                    placeholder="例如：D:\data\config.yaml"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickTransferLocalPath()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-elevated px-2.5 py-2 text-xs text-slate-200 hover:bg-panel"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    浏览
                  </button>
                </div>
              </div>
            )}
            <div>
              <label className="mb-1 block text-2xs text-slate-400">远程路径</label>
              <input
                type="text"
                value={transferModal.remotePath}
                onChange={(e) =>
                  setTransferModal({ ...transferModal, remotePath: e.target.value })
                }
                placeholder="/root/example.txt"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setTransferModal(null)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleTransferConfirm()}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                确定执行
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* SFTP 重命名 / 修改权限弹窗 */}
      {entryActionModal && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClose={() => setEntryActionModal(null)}
        >
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl">
            <h3 className="text-sm font-bold text-slate-100">
              {entryActionModal.mode === "rename"
                ? `重命名 / 移动：${entryActionModal.entry.name}`
                : `修改权限（chmod）：${entryActionModal.entry.name}`}
            </h3>
            {entryActionModal.mode === "rename" ? (
              <div>
                <label className="mb-1 block text-2xs text-slate-400">新远程路径</label>
                <input
                  type="text"
                  value={entryActionModal.nextPath}
                  onChange={(e) =>
                    setEntryActionModal({ ...entryActionModal, nextPath: e.target.value })
                  }
                  onKeyDown={(e) => e.key === "Enter" && void handleEntryActionSubmit()}
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="text-xs text-slate-400">
                  当前权限：<code className="font-mono text-slate-200">{entryActionModal.entry.permissions}</code>
                </div>
                <div>
                  <label className="mb-1 block text-2xs text-slate-400">八进制权限值</label>
                  <input
                    type="text"
                    value={entryActionModal.octalMode}
                    onChange={(e) =>
                      setEntryActionModal({ ...entryActionModal, octalMode: e.target.value })
                    }
                    onKeyDown={(e) => e.key === "Enter" && void handleEntryActionSubmit()}
                    placeholder="例如：755 或 644"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ["644", "普通文件 644"],
                      ["755", "可执行/目录 755"],
                      ["600", "私钥/仅属主 600"],
                      ["775", "组协作 775"],
                    ] as const
                  ).map(([code, label]) => (
                    <button
                      key={code}
                      type="button"
                      onClick={() =>
                        setEntryActionModal({ ...entryActionModal, octalMode: code })
                      }
                      className={`rounded-lg border px-2 py-1 text-2xs transition ${
                        entryActionModal.octalMode === code
                          ? "border-accent-border bg-accent-soft font-medium text-accent"
                          : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEntryActionModal(null)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleEntryActionSubmit()}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                提交变更
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消拦截操作");
          }}
          onConfirm={(phrase) => {
            const action = pendingRisk.run;
            setPendingRisk(null);
            void action(phrase);
          }}
        />
      )}
    </div>
  );
}
