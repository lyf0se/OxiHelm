import { useCallback, useEffect, useRef, useState } from "react";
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
  HardDrive,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Server,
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
import type {
  ConnectionSummary,
  HostMetricsSnapshot,
  RiskAssessInput,
  RiskAssessment,
  SftpFileEntry,
} from "../types/oxihelm";

interface OpsWorkbenchProps {
  connection: ConnectionSummary | null;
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
      lineHeight: 1.25,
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
 * 运维中枢：基于纯 Rust russh 的多标签 PTY 终端、SFTP 文件浏览器与无代理主机监控。
 */
export function OpsWorkbench({ connection, onNotify }: OpsWorkbenchProps) {
  const [opsMode, setOpsMode] = useState<"ssh" | "docker">("ssh");
  const [viewMode, setViewMode] = useState<"terminal" | "sftp" | "split">("split");
  const [testing, setTesting] = useState(false);
  const [openingTab, setOpeningTab] = useState(false);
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
    <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-panel px-4 py-1.5">
      <div className="flex items-center gap-1.5 text-xs">
        <button
          type="button"
          onClick={() => setOpsMode("ssh")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            opsMode === "ssh"
              ? "bg-accent/15 text-accent"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <TerminalIcon className="h-3.5 w-3.5" />
          SSH 终端 &amp; SFTP
        </button>
        <button
          type="button"
          onClick={() => setOpsMode("docker")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            opsMode === "docker"
              ? "bg-accent/15 text-accent"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <Box className="h-3.5 w-3.5" />
          Docker 本地引擎
        </button>
      </div>
      <span className="text-[11px] text-slate-500">
        {opsMode === "docker" ? "纯 Rust bollard 直连本地 Docker" : "纯 Rust russh SSH / SFTP"}
      </span>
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

  if (!connection || connection.kind !== "ssh") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="max-w-md rounded-2xl border border-dashed border-slate-800 bg-surface/60 p-8 text-center">
            <Server className="mx-auto mb-3 h-10 w-10 text-accent/80" />
            <h3 className="text-base font-semibold text-slate-100">请选择或新建一台 SSH 服务器</h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              基于纯 Rust <strong>russh</strong> 引擎，支持密码与 PEM 私钥认证、多标签{" "}
              <strong>xterm.js</strong> 实时终端、并排 SFTP 文件编辑以及无代理资源监控。
            </p>
            <button
              type="button"
              onClick={() => setOpsMode("docker")}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-white hover:bg-accent-hover"
            >
              <Box className="h-3.5 w-3.5" />
              打开本地 Docker 容器中心
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {modeSwitchBar}
      {/* 顶部工具栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-2">
        <div className="flex items-center gap-2.5">
          <span
            className="h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: connection.color || "#2563EB" }}
          />
          <span className="text-sm font-semibold text-slate-100">{connection.name}</span>
          <span className="font-mono text-[11px] text-slate-400">
            {connection.username || "root"}@{connection.host}:{connection.port || 22}
          </span>
          {lastFingerprint && (
            <span
              className="hidden max-w-44 truncate rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 xl:inline"
              title={`主机 SHA-256 指纹：${lastFingerprint}`}
            >
              {lastFingerprint}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-700 bg-canvas p-0.5 text-[11px]">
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
                className={`rounded-md px-2.5 py-1 transition ${
                  viewMode === id
                    ? "bg-accent text-white"
                    : "text-slate-400 hover:text-slate-200"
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
            className="flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5" />
            {testing ? "探测中..." : "测试连接"}
          </button>

          <button
            type="button"
            disabled={openingTab}
            onClick={() => void handleOpenTerminal()}
            className="flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {openingTab ? "建连中..." : "新建终端"}
          </button>
        </div>
      </div>

      {/* 无代理主机指标条 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-1.5 text-[11px] text-slate-400">
        {metrics ? (
          <div className="flex flex-wrap items-center gap-4 font-mono">
            <span className="flex items-center gap-1 text-emerald-300">
              <Activity className="h-3 w-3" />
              {metrics.hostname} ({metrics.kernel})
            </span>
            <span>负载：{metrics.loadAvg} ({metrics.cpuCores}C)</span>
            <span>
              内存：{metrics.memUsedMb}/{metrics.memTotalMb} MB
            </span>
            <span className="flex items-center gap-1">
              <HardDrive className="h-3 w-3" />
              磁盘：{metrics.diskSummary}
            </span>
            <span className="hidden text-slate-500 lg:inline">{metrics.uptime}</span>
          </div>
        ) : (
          <span>提示：点击「测试连接」或右侧刷新，通过单条只读脚本无代理采集服务器资源指标</span>
        )}
        <button
          type="button"
          disabled={loadingMetrics}
          onClick={() => void handleLoadMetrics()}
          className="flex items-center gap-1 text-slate-400 hover:text-slate-100 disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${loadingMetrics ? "animate-spin" : ""}`} />
          采集指标
        </button>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* 主体：终端 / SFTP / 并排分屏 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {(viewMode === "terminal" || viewMode === "split") && (
          <div
            className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-code ${
              viewMode === "split" ? "border-r border-slate-800" : ""
            }`}
          >
            {/* 终端标签栏 */}
            {tabs.length > 0 && (
              <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-panel px-2 py-1">
                {tabs.map((tab) => (
                  <div
                    key={tab.sessionId}
                    onClick={() => setActiveTabId(tab.sessionId)}
                    className={`flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-xs ${
                      activeTabId === tab.sessionId
                        ? "bg-code text-accent ring-1 ring-slate-700"
                        : "text-slate-400 hover:bg-slate-800"
                    }`}
                  >
                    <span className="truncate font-mono">{tab.label}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCloseTab(tab.sessionId);
                      }}
                      className="rounded p-0.5 hover:bg-slate-700 hover:text-slate-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="relative min-h-0 flex-1 p-1.5">
              {tabs.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-slate-500">
                  <span>尚未打开交互式终端标签</span>
                  <button
                    type="button"
                    disabled={openingTab}
                    onClick={() => void handleOpenTerminal()}
                    className="rounded-lg border border-accent/40 bg-accent/10 px-4 py-2 font-medium text-accent hover:bg-accent/20"
                  >
                    立即连接 {connection.host}
                  </button>
                </div>
              ) : (
                tabs.map((tab) => (
                  <SshTerminalPane
                    key={tab.sessionId}
                    sessionId={tab.sessionId}
                    active={activeTabId === tab.sessionId}
                    onClosed={(reason) =>
                      setTabs((prev) =>
                        prev.map((t) =>
                          t.sessionId === tab.sessionId ? { ...t, closedReason: reason } : t,
                        ),
                      )
                    }
                  />
                ))
              )}
            </div>
          </div>
        )}

        {(viewMode === "sftp" || viewMode === "split") && (
          <div
            className={`flex min-w-0 flex-col overflow-hidden bg-panel ${
              viewMode === "split" ? "w-96 shrink-0" : "flex-1"
            }`}
          >
            {/* SFTP 路径与操作栏 */}
            <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 p-2">
              <button
                type="button"
                title="返回上级目录"
                onClick={() => void handleLoadSftp(parentPath(sftpPath || "/"))}
                className="rounded border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <input
                type="text"
                value={sftpPath}
                onChange={(e) => setSftpPath(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleLoadSftp()}
                placeholder="/root"
                className="min-w-0 flex-1 rounded border border-slate-700 bg-canvas px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
              <button
                type="button"
                title="刷新目录"
                disabled={loadingSftp}
                onClick={() => void handleLoadSftp()}
                className="rounded border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800"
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
                className="rounded border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800"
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
                className="rounded border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800"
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
                      className="group flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-slate-800/70"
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
                        <span className="truncate font-mono text-slate-200">{entry.name}</span>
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
                            className="rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
                          >
                            <Download className="h-3 w-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          title="删除（触发风控确认）"
                          onClick={() => void handleDeleteEntry(entry)}
                          className="rounded p-1 text-slate-400 hover:bg-red-500/20 hover:text-red-400"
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

      {/* 在线文本编辑弹窗 */}
      {editingFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
          <div className="flex h-[75vh] w-full max-w-3xl flex-col rounded-2xl border border-slate-700 bg-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="truncate font-mono text-xs font-semibold text-slate-100">
                在线编辑：{editingFile.path}
              </div>
              <button
                type="button"
                onClick={() => setEditingFile(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800"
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
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveEditedFile()}
                  className="flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-slate-700 bg-surface p-5 shadow-2xl">
            <h3 className="text-sm font-semibold text-slate-100">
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
                  className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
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
                className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setTransferModal(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleTransferConfirm()}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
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
