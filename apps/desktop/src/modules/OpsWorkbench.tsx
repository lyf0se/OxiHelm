import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Activity,
  ArrowUp,
  Box,
  Download,
  FileText,
  Folder,
  FolderPlus,
  GitFork,
  Globe2,
  HardDrive,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  ShieldCheck,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import {
  THEME_CHANGE_EVENT,
  getTerminalTheme,
  loadSavedTheme,
  type ThemeDefinition,
} from "../lib/theme";
import { DockerPanel } from "./DockerPanel";
import { IntranetTunnelPanel } from "./ops/IntranetTunnelPanel";
import { SiteDeployPanel } from "./ops/SiteDeployPanel";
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

interface OpsWorkbenchProps {
  connections: ConnectionSummary[];
  selectedConnId: string | null;
  onSelectConnection: (id: string) => void;
  onOpenNewConnection: (defaultKind?: ConnectionKind) => void;
  onEditConnection: (conn: ConnectionSummary) => void;
  onDeleteConnection: (conn: ConnectionSummary) => void;
  onNotify: (msg: string) => void;
}

interface TerminalTab {
  sessionId: string;
  label: string;
  fingerprint: string;
  closedReason?: string;
}

/**
 * 单个 xterm.js 终端渲染窗格，订阅 Rust russh 输出事件并回写键盘输入。
 */
function SshTerminalPane({
  sessionId,
  active,
  onClosed,
}: {
  sessionId: string;
  active: boolean;
  onClosed: (reason: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "Cascadia Mono, JetBrains Mono, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.28,
      theme: getTerminalTheme(loadSavedTheme()),
    });
    const onThemeChange = (ev: Event) => {
      const detail = (ev as CustomEvent<ThemeDefinition>).detail;
      if (detail?.xtermTheme) {
        term.options.theme = detail.xtermTheme;
      }
    };
    window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    fitRef.current = fitAddon;
    termRef.current = term;

    const doFit = () => {
      try {
        fitAddon.fit();
        void oxiBridge.sshResizeTerminal(sessionId, term.cols, term.rows);
      } catch {
        // 容器暂不可见时忽略测量异常
      }
    };

    const dataDisposable = term.onData((data) => {
      void oxiBridge.sshWriteTerminal(sessionId, data);
    });

    let unlisten: (() => void) | null = null;
    let disposed = false;
    void oxiBridge
      .subscribeSshOutput(
        sessionId,
        (chunk) => term.write(chunk),
        (reason) => {
          term.writeln(`\r\n\x1b[33m[OxiHelm] ${reason}\x1b[0m`);
          onClosed(reason);
        },
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      });

    const observer = new ResizeObserver(() => doFit());
    observer.observe(el);
    window.setTimeout(doFit, 60);

    return () => {
      disposed = true;
      window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
      observer.disconnect();
      dataDisposable.dispose();
      if (unlisten) unlisten();
      term.dispose();
      fitRef.current = null;
      termRef.current = null;
    };
  }, [sessionId, onClosed]);

  useEffect(() => {
    if (active && fitRef.current && termRef.current) {
      window.setTimeout(() => {
        try {
          fitRef.current?.fit();
          if (termRef.current) {
            void oxiBridge.sshResizeTerminal(
              sessionId,
              termRef.current.cols,
              termRef.current.rows,
            );
            termRef.current.focus();
          }
        } catch {
          // 忽略隐藏状态切换时的测量异常
        }
      }, 30);
    }
  }, [active, sessionId]);

  return <div ref={containerRef} className={`h-full w-full ${active ? "block" : "hidden"}`} />;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function parentPath(path: string): string {
  const clean = path.replace(/\/+$/, "");
  if (!clean || clean === "/") return "/";
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "/" : clean.slice(0, idx);
}

/**
 * 运维中枢：顶部横向绿下划线子导航（服务器 / Docker / 网站部署 / SSL 证书 / 网页监控 / 内网穿透）。
 * 服务器、网站部署与 SSL 证书共享左侧 SSH 连接列表；Docker、网页监控与内网穿透使用全宽画布。
 */
export function OpsWorkbench({
  connections,
  selectedConnId,
  onSelectConnection,
  onOpenNewConnection,
  onEditConnection,
  onDeleteConnection,
  onNotify,
}: OpsWorkbenchProps) {
  const [opsMode, setOpsMode] = useState<
    "ssh" | "docker" | "sites" | "ssl" | "monitor" | "tunnel"
  >("ssh");
  const [viewMode, setViewMode] = useState<"terminal" | "sftp" | "split">("split");
  const [connQuery, setConnQuery] = useState("");
  const [connectedIds, setConnectedIds] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [openingTab, setOpeningTab] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(244);
  const sidebarDragRef = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!sidebarDragRef.current) return;
      setSidebarWidth(
        Math.min(380, Math.max(200, sidebarDragRef.current.w + (e.clientX - sidebarDragRef.current.x))),
      );
    };
    const onUp = () => {
      sidebarDragRef.current = null;
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [lastFingerprint, setLastFingerprint] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<HostMetricsSnapshot | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);

  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  // SFTP 状态
  const [sftpPath, setSftpPath] = useState("");
  const [sftpEntries, setSftpEntries] = useState<SftpFileEntry[]>([]);
  const [loadingSftp, setLoadingSftp] = useState(false);

  // 在线编辑与传输弹窗
  const [editingFile, setEditingFile] = useState<{ path: string; content: string } | null>(null);
  const [transferModal, setTransferModal] = useState<{
    mode: "upload" | "download" | "mkdir";
    localPath: string;
    remotePath: string;
  } | null>(null);

  // 风控确认弹窗
  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  const sshConnections = useMemo(() => {
    const q = connQuery.trim().toLowerCase();
    return connections.filter((c) => {
      if (c.kind !== "ssh") return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.host.toLowerCase().includes(q);
    });
  }, [connections, connQuery]);

  const connection = useMemo(
    () => connections.find((c) => c.id === selectedConnId && c.kind === "ssh") ?? null,
    [connections, selectedConnId],
  );

  const connectedCount = useMemo(
    () => sshConnections.filter((c) => connectedIds[c.id]).length,
    [sshConnections, connectedIds],
  );

  // 切换连接时清空旧显示状态
  useEffect(() => {
    setError(null);
    setMetrics(null);
    setLastFingerprint(null);
    setSftpEntries([]);
    setSftpPath("");
    setEditingFile(null);
    setTabs([]);
    setActiveTabId(null);
  }, [connection?.id]);

  const handleLoadMetrics = useCallback(async () => {
    if (!connection || connection.kind !== "ssh") return;
    setLoadingMetrics(true);
    try {
      const snap = await oxiBridge.sshHostMetrics(connection.id);
      setMetrics(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMetrics(false);
    }
  }, [connection]);

  const handleLoadSftp = useCallback(
    async (pathOverride?: string) => {
      if (!connection || connection.kind !== "ssh") return;
      setLoadingSftp(true);
      setError(null);
      try {
        const res = await oxiBridge.sftpListDir(connection.id, pathOverride ?? sftpPath);
        setSftpPath(res.cwd);
        setSftpEntries(res.entries);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingSftp(false);
      }
    },
    [connection, sftpPath],
  );

  const handleOpenTerminal = async () => {
    if (!connection || connection.kind !== "ssh") return;
    setOpeningTab(true);
    setError(null);
    try {
      const opened = await oxiBridge.sshOpenTerminal(connection.id, 100, 28);
      setLastFingerprint(opened.hostFingerprint);
      setConnectedIds((prev) => ({ ...prev, [connection.id]: true }));
      const label = `${connection.name} #${tabs.length + 1}`;
      setTabs((prev) => [
        ...prev,
        { sessionId: opened.sessionId, label, fingerprint: opened.hostFingerprint },
      ]);
      setActiveTabId(opened.sessionId);
      onNotify(`已打开 SSH 终端会话（指纹 ${opened.hostFingerprint.slice(0, 18)}...）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpeningTab(false);
    }
  };

  const handleCloseTab = async (sid: string) => {
    await oxiBridge.sshCloseTerminal(sid);
    setTabs((prev) => {
      const next = prev.filter((t) => t.sessionId !== sid);
      if (activeTabId === sid) {
        setActiveTabId(next[next.length - 1]?.sessionId ?? null);
      }
      return next;
    });
  };

  const handleTestSsh = async () => {
    if (!connection || connection.kind !== "ssh") return;
    setTesting(true);
    setError(null);
    try {
      const res = await oxiBridge.sshTestConnection(connection.id);
      setLastFingerprint(res.hostFingerprint);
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

  const modeSwitchBar = (
    <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-panel px-4">
      <div className="flex items-center gap-6 overflow-x-auto text-sm">
        {(
          [
            ["ssh", "服务器", TerminalIcon],
            ["docker", "Docker", Box],
            ["sites", "网站部署", Globe2],
            ["ssl", "SSL 证书", ShieldCheck],
            ["monitor", "网页监控", Activity],
            ["tunnel", "内网穿透", GitFork],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setOpsMode(id)}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 py-2.5 font-medium transition ${
              opsMode === id
                ? "border-accent font-semibold text-accent"
                : "border-transparent text-slate-400 hover:text-slate-100"
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
      </div>
    </div>
  );

  if (opsMode === "docker") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <DockerPanel onNotify={onNotify} />
      </div>
    );
  }

  if (opsMode === "monitor") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <WebMonitorPanel onNotify={onNotify} />
      </div>
    );
  }

  if (opsMode === "tunnel") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <IntranetTunnelPanel onNotify={onNotify} />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {modeSwitchBar}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧单一 SSH 服务器列表栏 */}
        <aside style={{ width: sidebarWidth }} className="flex shrink-0 flex-col bg-panel">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
              <input
                type="text"
                value={connQuery}
                onChange={(e) => setConnQuery(e.target.value)}
                placeholder="搜索连接"
                className="w-full rounded-lg border border-slate-800 bg-elevated/60 py-1.5 pl-8 pr-2 text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
              />
            </div>
            <button
              type="button"
              onClick={() => onOpenNewConnection("ssh")}
              className="inline-flex h-7.5 shrink-0 items-center gap-1 rounded-lg border border-accent-border bg-accent-soft px-2.5 text-xs font-semibold text-accent transition hover:brightness-95"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建</span>
            </button>
          </div>

          <div className="flex items-center justify-between px-3 py-2 text-[11px] text-slate-500">
            <span>连接列表 · {sshConnections.length}</span>
            <span>{connectedCount} 已连接</span>
          </div>

          <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3 text-xs">
            {sshConnections.length === 0 ? (
              <div className="mt-4 rounded-xl border border-dashed border-slate-800 bg-elevated/30 px-3 py-6 text-center text-[11px] text-slate-500">
                点击「新建」添加 SSH 主机
              </div>
            ) : (
              sshConnections.map((conn) => {
                const active = conn.id === connection?.id;
                const isConn = Boolean(connectedIds[conn.id]);
                return (
                  <div
                    key={conn.id}
                    onClick={() => onSelectConnection(conn.id)}
                    onDoubleClick={() => {
                      onSelectConnection(conn.id);
                      setConnectedIds((prev) => ({ ...prev, [conn.id]: true }));
                    }}
                    className={`group flex cursor-pointer items-center justify-between rounded-xl border px-2 py-2 transition ${
                      active
                        ? "border-accent-border bg-accent-soft"
                        : "border-transparent hover:bg-elevated/70"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="relative shrink-0">
                        <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-800 bg-panel text-slate-200">
                          <TerminalIcon className="h-3.5 w-3.5" />
                        </span>
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-panel ${
                            isConn ? "bg-accent" : "bg-slate-600"
                          }`}
                        />
                      </span>
                      <div className="min-w-0 flex-1 leading-tight">
                        <div className="flex items-center gap-1">
                          <span className="truncate font-semibold text-slate-100">
                            {conn.name}
                          </span>
                          {conn.env === "prod" && (
                            <span className="shrink-0 rounded bg-red-500/15 px-1 py-0.5 text-[9px] font-bold text-red-400">
                              PROD
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-slate-500">
                          <span
                            className={`rounded px-1 py-0.2 font-mono text-[9px] font-semibold ${
                              isConn
                                ? "bg-blue-500/15 text-blue-400"
                                : "bg-elevated text-slate-500"
                            }`}
                          >
                            SSH
                          </span>
                          <span className="truncate font-mono">
                            {conn.host}:{conn.port || 22}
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
            sidebarDragRef.current = { x: e.clientX, w: sidebarWidth };
            document.body.style.cursor = "col-resize";
          }}
          className="w-px shrink-0 cursor-col-resize bg-slate-800 transition hover:w-1 hover:bg-accent/50"
        />

        {/* 右侧工作区：网站部署 / SSL 证书 / 远程终端 & SFTP */}
        {opsMode === "sites" ? (
          <SiteDeployPanel
            connection={connection}
            active={Boolean(connection && connectedIds[connection.id])}
            onNotify={onNotify}
          />
        ) : opsMode === "ssl" ? (
          <SslCertPanel
            connection={connection}
            active={Boolean(connection && connectedIds[connection.id])}
            onNotify={onNotify}
          />
        ) : !connection ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-accent-border bg-accent-soft text-accent">
              <Server className="h-7 w-7" />
            </div>
            <h3 className="text-lg font-bold text-slate-100">远程终端</h3>
            <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-slate-400">
              选择或新建 SSH 主机，开启多标签终端与并排 SFTP 文件管理
            </p>
            <button
              type="button"
              onClick={() => onOpenNewConnection("ssh")}
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Plus className="h-4 w-4" />
              <span>新建 SSH 主机</span>
            </button>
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
                <span className="font-mono text-[11px] text-slate-500">
                  {connection.username || "root"}@{connection.host}:{connection.port || 22}
                </span>
                {lastFingerprint && (
                  <span
                    className="hidden max-w-44 truncate rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-slate-500 xl:inline"
                    title={`主机 SHA-256 指纹：${lastFingerprint}`}
                  >
                    {lastFingerprint}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <div className="flex overflow-hidden rounded-lg border border-slate-800 bg-elevated/60 p-0.5 text-[11px]">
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
                          ? "bg-accent text-white"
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

                <button
                  type="button"
                  disabled={openingTab}
                  onClick={() => void handleOpenTerminal()}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {openingTab ? "建连中..." : "新建终端"}
                </button>
              </div>
            </div>

            {/* 无代理主机指标条 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/35 px-4 py-1.5 text-[11px] text-slate-400">
              {metrics ? (
                <div className="flex flex-wrap items-center gap-4 font-mono">
                  <span className="inline-flex items-center gap-1 font-semibold text-accent">
                    <Activity className="h-3 w-3" />
                    {metrics.hostname} ({metrics.kernel})
                  </span>
                  <span>
                    负载：{metrics.loadAvg} ({metrics.cpuCores}C)
                  </span>
                  <span>
                    内存：{metrics.memUsedMb}/{metrics.memTotalMb} MB
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <HardDrive className="h-3 w-3" />
                    磁盘：{metrics.diskSummary}
                  </span>
                  <span className="hidden text-slate-500 lg:inline">{metrics.uptime}</span>
                </div>
              ) : (
                <span>点击「测试连接」或右侧「采集指标」，无代理获取服务器负载与磁盘状态</span>
              )}
              <button
                type="button"
                disabled={loadingMetrics}
                onClick={() => void handleLoadMetrics()}
                className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-100 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${loadingMetrics ? "animate-spin" : ""}`} />
                采集指标
              </button>
            </div>

            {error && (
              <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
                {error}
              </div>
            )}

            {/* 主体：终端 / SFTP / 并排分屏 */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              {(viewMode === "terminal" || viewMode === "split") && (
                <div
                  className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-panel ${
                    viewMode === "split" ? "border-r border-slate-800" : ""
                  }`}
                >
                  {/* 终端会话标签栏 */}
                  {tabs.length > 0 && (
                    <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-elevated/40 px-2.5 py-1">
                      {tabs.map((tab) => (
                        <div
                          key={tab.sessionId}
                          onClick={() => setActiveTabId(tab.sessionId)}
                          className={`flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-xs transition ${
                            activeTabId === tab.sessionId
                              ? "border border-accent-border bg-accent-soft font-semibold text-accent"
                              : "text-slate-400 hover:bg-panel"
                          }`}
                        >
                          <span className="truncate font-mono">{tab.label}</span>
                          <button
                            type="button"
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
                    </div>
                  )}

                  {/* 白边包裹的圆角暗色终端盒 */}
                  <div className="min-h-0 flex-1 bg-panel p-2.5">
                    {tabs.length === 0 ? (
                      <div className="oxi-hero-glow flex h-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 text-xs text-slate-500">
                        <span>尚未打开交互式终端标签</span>
                        <button
                          type="button"
                          disabled={openingTab}
                          onClick={() => void handleOpenTerminal()}
                          className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
                        >
                          连接 {connection.host}
                        </button>
                      </div>
                    ) : (
                      <div className="flex h-full flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0B0F0D] shadow-sm">
                        <div className="flex h-8 shrink-0 items-center justify-between border-b border-white/10 bg-[#121815] px-3 font-mono text-[10px]">
                          <div className="flex items-center gap-2 text-emerald-400">
                            <span>&gt;_ TERMINAL</span>
                            <span className="text-white/20">|</span>
                            <span className="text-white/50">
                              实时 PTY 会话 · 切换顶部按钮可并排浏览 SFTP
                            </span>
                          </div>
                        </div>
                        <div className="min-h-0 flex-1 p-1.5">
                          {tabs.map((tab) => (
                            <SshTerminalPane
                              key={tab.sessionId}
                              sessionId={tab.sessionId}
                              active={activeTabId === tab.sessionId}
                              onClosed={(reason) =>
                                setTabs((prev) =>
                                  prev.map((t) =>
                                    t.sessionId === tab.sessionId
                                      ? { ...t, closedReason: reason }
                                      : t,
                                  ),
                                )
                              }
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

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
                      onChange={(e) => setSftpPath(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void handleLoadSftp()}
                      placeholder="/root"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
                    />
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
                      <div className="p-6 text-center text-[11px] text-slate-500">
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
                            <span className="shrink-0 font-mono text-[10px] text-slate-500">
                              {entry.isDir ? "DIR" : formatBytes(entry.size)}
                            </span>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100">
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

      {/* 在线文本编辑弹窗 */}
      {editingFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]">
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
              <span className="text-[11px] text-slate-500">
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
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover"
                >
                  <Save className="h-3.5 w-3.5" />
                  保存到服务器
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 上传 / 下载 / 新建目录弹窗 */}
      {transferModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]">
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
                <label className="mb-1 block text-[11px] text-slate-400">本地文件路径</label>
                <input
                  type="text"
                  value={transferModal.localPath}
                  onChange={(e) =>
                    setTransferModal({ ...transferModal, localPath: e.target.value })
                  }
                  placeholder="例如：D:\data\config.yaml"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
            )}
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">远程路径</label>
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
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover"
              >
                确定执行
              </button>
            </div>
          </div>
        </div>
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
