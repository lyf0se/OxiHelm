import { useCallback, useEffect, useState } from "react";
import {
  Boxes,
  ClipboardCopy,
  Cpu,
  Database,
  FileText,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  ConnectionKind,
  ConnectionSummary,
  LocalRuntimeInfo,
  ManagedServiceStatus,
  RiskAssessInput,
  RiskAssessment,
  RuntimeServiceAction,
  RuntimeServiceLogsResult,
  ServiceTemplateItem,
} from "../types/oxihelm";

interface ServicesWorkbenchProps {
  onNotify: (msg: string) => void;
  onConnectionRegistered: (conn: ConnectionSummary) => void;
}

/**
 * 本地软件服务管理与运行环境巡检工作台（Phase 3.1）。
 */
export function ServicesWorkbench({
  onNotify,
  onConnectionRegistered,
}: ServicesWorkbenchProps) {
  const [tab, setTab] = useState<"services" | "templates" | "env">("services");
  const [services, setServices] = useState<ManagedServiceStatus[]>([]);
  const [templates, setTemplates] = useState<ServiceTemplateItem[]>([]);
  const [runtimes, setRuntimes] = useState<LocalRuntimeInfo[]>([]);
  const [loadingEnv, setLoadingEnv] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 新建/编辑服务弹窗状态
  const [formOpen, setFormOpen] = useState(false);
  const [svcName, setSvcName] = useState("");
  const [svcCategory, setSvcCategory] = useState("研发辅助");
  const [svcCommand, setSvcCommand] = useState("");
  const [svcArgsText, setSvcArgsText] = useState("");
  const [svcCwd, setSvcCwd] = useState("");
  const [svcPort, setSvcPort] = useState("");
  const [svcNotes, setSvcNotes] = useState("");

  // 实时日志抽屉状态
  const [logTarget, setLogTarget] = useState<ManagedServiceStatus | null>(null);
  const [logs, setLogs] = useState<RuntimeServiceLogsResult | null>(null);

  // 一键注册连接弹窗状态
  const [regTemplate, setRegTemplate] = useState<ServiceTemplateItem | null>(null);
  const [regName, setRegName] = useState("");
  const [regHost, setRegHost] = useState("127.0.0.1");
  const [regPort, setRegPort] = useState("5432");
  const [regUser, setRegUser] = useState("");
  const [regDb, setRegDb] = useState("");
  const [regPassword, setRegPassword] = useState("");

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  const loadServices = useCallback(async () => {
    try {
      const list = await oxiBridge.runtimeListServices();
      setServices(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadTemplates = useCallback(async () => {
    try {
      const list = await oxiBridge.runtimeServiceTemplates();
      setTemplates(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const scanEnvironments = useCallback(async () => {
    setLoadingEnv(true);
    setError(null);
    try {
      const list = await oxiBridge.runtimeDetectEnvironments();
      setRuntimes(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEnv(false);
    }
  }, []);

  useEffect(() => {
    void loadServices();
    void loadTemplates();
  }, [loadServices, loadTemplates]);

  useEffect(() => {
    if (tab === "env" && runtimes.length === 0) {
      void scanEnvironments();
    }
  }, [tab, runtimes.length, scanEnvironments]);

  const handleOpenLogs = async (svc: ManagedServiceStatus) => {
    setLogTarget(svc);
    try {
      const data = await oxiBridge.runtimeServiceLogs(svc.config.id, 200);
      setLogs(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveService = async () => {
    setError(null);
    try {
      const args = svcArgsText
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const parsedPort = svcPort.trim() ? Number(svcPort.trim()) : null;
      await oxiBridge.runtimeSaveService({
        id: null,
        name: svcName.trim(),
        category: svcCategory.trim() || "自定义服务",
        command: svcCommand.trim(),
        args,
        workingDir: svcCwd.trim() || null,
        port: parsedPort && Number.isFinite(parsedPort) ? parsedPort : null,
        envVars: [],
        notes: svcNotes.trim() || null,
      });
      setFormOpen(false);
      setSvcName("");
      setSvcCommand("");
      setSvcArgsText("");
      setSvcCwd("");
      setSvcPort("");
      setSvcNotes("");
      await loadServices();
      onNotify("已保存托管本地服务配置");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleServiceAction = async (
    svc: ManagedServiceStatus,
    action: RuntimeServiceAction,
  ) => {
    const req: RiskAssessInput = {
      domain: "shell",
      command: `runtime ${action} ${svc.config.name}`,
      env: "dev",
      targetName: svc.config.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          const msg = await oxiBridge.runtimeServiceAction({
            serviceId: svc.config.id,
            action,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          onNotify(msg);
          await loadServices();
          if (logTarget?.config.id === svc.config.id) {
            const data = await oxiBridge.runtimeServiceLogs(svc.config.id, 200);
            setLogs(data);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleDeleteService = async (svc: ManagedServiceStatus) => {
    const req: RiskAssessInput = {
      domain: "shell",
      command: `runtime delete ${svc.config.name}`,
      env: "dev",
      targetName: svc.config.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    setPendingRisk({
      req,
      assessment,
      run: async (phrase) => {
        try {
          const msg = await oxiBridge.runtimeDeleteService({
            serviceId: svc.config.id,
            confirmed: true,
            confirmPhrase: phrase ?? null,
          });
          onNotify(msg);
          if (logTarget?.config.id === svc.config.id) {
            setLogTarget(null);
            setLogs(null);
          }
          await loadServices();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const handleCreateFromTemplate = (tpl: ServiceTemplateItem) => {
    setSvcName(tpl.name.replace(/\s*\(本地进程\)$/, ""));
    setSvcCategory(tpl.category);
    setSvcCommand(tpl.defaultCommand || "");
    setSvcArgsText((tpl.defaultArgs || []).join("\n"));
    setSvcPort(String(tpl.defaultPort || ""));
    setSvcNotes(tpl.description);
    setFormOpen(true);
    setTab("services");
  };

  const handleOpenRegisterModal = (tpl: ServiceTemplateItem) => {
    setRegTemplate(tpl);
    setRegName(`本地 ${tpl.name.replace(/\s*\(Docker\)$/, "")}`);
    setRegHost("127.0.0.1");
    setRegPort(String(tpl.defaultPort));
    setRegUser(tpl.defaultUsername || "");
    setRegDb(tpl.defaultDatabase || "");
    setRegPassword("");
  };

  const handleSubmitRegisterConnection = async () => {
    if (!regTemplate?.connectKind) return;
    setError(null);
    try {
      const conn = await oxiBridge.runtimeRegisterConnection({
        name: regName.trim() || regTemplate.name,
        kind: regTemplate.connectKind as ConnectionKind,
        host: regHost.trim() || "127.0.0.1",
        port: Number(regPort) || regTemplate.defaultPort,
        username: regUser.trim() || null,
        database: regDb.trim() || null,
        password: regPassword || null,
      });
      setRegTemplate(null);
      setRegPassword("");
      onNotify(`已将「${conn.name}」加密注册至开发工作台`);
      onConnectionRegistered(conn);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
      {/* 顶部模式切换栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C] px-4 py-1.5">
        <div className="flex items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => setTab("services")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              tab === "services"
                ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            }`}
          >
            <Boxes className="h-3.5 w-3.5" />
            托管本地服务
          </button>
          <button
            type="button"
            onClick={() => setTab("templates")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              tab === "templates"
                ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            }`}
          >
            <Database className="h-3.5 w-3.5" />
            快捷服务模板
          </button>
          <button
            type="button"
            onClick={() => setTab("env")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              tab === "env"
                ? "bg-[#E06C3A]/15 text-[#E06C3A]"
                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            本机环境巡检
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {tab === "services" && (
            <>
              <button
                type="button"
                onClick={() => setFormOpen(true)}
                className="inline-flex items-center gap-1 rounded-md bg-[#E06C3A] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#ea7d4f]"
              >
                <Plus className="h-3.5 w-3.5" />
                新增托管服务
              </button>
              <button
                type="button"
                onClick={() => void loadServices()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                刷新
              </button>
            </>
          )}
          {tab === "env" && (
            <button
              type="button"
              disabled={loadingEnv}
              onClick={() => void scanEnvironments()}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {loadingEnv ? "扫描中..." : "重新扫描"}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* 内容主体 */}
      <div className="flex-1 overflow-y-auto p-4">
        {tab === "services" && (
          <div className="mx-auto max-w-5xl space-y-4">
            {services.length === 0 ? (
              <div className="flex h-64 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-500">
                <Boxes className="h-9 w-9 text-slate-700" />
                <p>暂未配置本地托管服务</p>
                <p className="text-[11px] text-slate-600">
                  点击右上角「新增托管服务」或前往「快捷服务模板」快速创建本地静默守护进程
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {services.map((svc) => (
                  <div
                    key={svc.config.id}
                    className="rounded-xl border border-slate-800 bg-[#13161C] p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-slate-100">
                            {svc.config.name}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                            {svc.config.category}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                              svc.running
                                ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                                : "border-slate-700 bg-slate-800/70 text-slate-400"
                            }`}
                          >
                            {svc.running ? `运行中 · PID ${svc.pid}` : "已停止"}
                          </span>
                          {svc.config.port && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                svc.portOpen
                                  ? "bg-emerald-500/10 text-emerald-300"
                                  : "bg-slate-800 text-slate-500"
                              }`}
                            >
                              :{svc.config.port} {svc.portOpen ? "可达" : "未监听"}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-slate-400">
                          {svc.config.command} {svc.config.args.join(" ")}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {svc.running ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleServiceAction(svc, "restart")}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                            >
                              <RotateCw className="h-3 w-3" />
                              重启
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleServiceAction(svc, "stop")}
                              className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-500/20"
                            >
                              <Square className="h-3 w-3 fill-current" />
                              停止
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleServiceAction(svc, "start")}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-600/80 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            启动
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleOpenLogs(svc)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                        >
                          <FileText className="h-3 w-3" />
                          日志 ({svc.logLinesCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteService(svc)}
                          className="inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/15"
                        >
                          <Trash2 className="h-3 w-3" />
                          删除
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {logTarget && logs && (
              <div className="rounded-xl border border-slate-800 bg-[#11141A]">
                <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2 text-xs">
                  <span className="font-semibold text-slate-200">
                    实时日志：{logTarget.config.name}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleOpenLogs(logTarget)}
                      className="rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                    >
                      刷新日志
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLogTarget(null);
                        setLogs(null);
                      }}
                      className="rounded p-0.5 text-slate-400 hover:bg-slate-800"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <pre className="max-h-64 overflow-auto bg-[#0B0D11] p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                  {logs.lines.length > 0 ? logs.lines.join("\n") : "<暂无输出日志>"}
                </pre>
              </div>
            )}
          </div>
        )}

        {tab === "templates" && (
          <div className="mx-auto grid max-w-5xl gap-3 md:grid-cols-2">
            {templates.map((tpl) => (
              <div
                key={tpl.id}
                className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#13161C] p-4"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-100">{tpl.name}</h3>
                    <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                      {tpl.category} · :{tpl.defaultPort}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-slate-400">{tpl.description}</p>
                  {tpl.dockerCommand && (
                    <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-[#0B0D11] p-2 font-mono text-[10px] text-slate-300">
                      {tpl.dockerCommand}
                    </pre>
                  )}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {tpl.dockerCommand && (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(tpl.dockerCommand || "");
                        onNotify(`已复制 ${tpl.name} 的 Docker 启动命令`);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                    >
                      <ClipboardCopy className="h-3.5 w-3.5" />
                      复制 Docker 命令
                    </button>
                  )}
                  {tpl.deployMode === "local_process" && (
                    <button
                      type="button"
                      onClick={() => handleCreateFromTemplate(tpl)}
                      className="inline-flex items-center gap-1 rounded-md bg-[#E06C3A] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#ea7d4f]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      创建托管服务
                    </button>
                  )}
                  {tpl.connectKind && (
                    <button
                      type="button"
                      onClick={() => handleOpenRegisterModal(tpl)}
                      className="inline-flex items-center gap-1 rounded-md border border-[#E06C3A]/40 bg-[#E06C3A]/15 px-2.5 py-1 text-xs font-medium text-[#E06C3A] hover:bg-[#E06C3A]/25"
                    >
                      <Database className="h-3.5 w-3.5" />
                      一键注册到开发工作台
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === "env" && (
          <div className="mx-auto max-w-5xl space-y-3">
            <div className="text-xs text-slate-400">
              已静默探测本机常见研发工具链与数据库客户端（Windows 全程 `CREATE_NO_WINDOW` 无闪窗）
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {runtimes.map((rt) => (
                <div
                  key={rt.id}
                  className="rounded-xl border border-slate-800 bg-[#13161C] p-3.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100">{rt.name}</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] ${
                        rt.installed
                          ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                          : "border-slate-700 bg-slate-800 text-slate-500"
                      }`}
                    >
                      {rt.installed ? "已安装" : "未安装"}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-500">{rt.category}</div>
                  <div className="truncate font-mono text-[11px] text-slate-300">{rt.version}</div>
                  {rt.executablePath && (
                    <div
                      className="truncate font-mono text-[10px] text-slate-500"
                      title={rt.executablePath}
                    >
                      {rt.executablePath}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 新增托管服务弹窗 */}
      {formOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#161920] p-5 space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">新增托管本地服务</h3>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <input
                type="text"
                value={svcName}
                onChange={(e) => setSvcName(e.target.value)}
                placeholder="服务名称，如 本地静态服务"
                className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 text-slate-100 outline-none focus:border-[#E06C3A]"
              />
              <input
                type="text"
                value={svcCategory}
                onChange={(e) => setSvcCategory(e.target.value)}
                placeholder="分类，如 Web 服务"
                className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 text-slate-100 outline-none focus:border-[#E06C3A]"
              />
              <input
                type="text"
                value={svcCommand}
                onChange={(e) => setSvcCommand(e.target.value)}
                placeholder="可执行命令，如 python / node"
                className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-[#E06C3A]"
              />
              <input
                type="number"
                value={svcPort}
                onChange={(e) => setSvcPort(e.target.value)}
                placeholder="监听端口（可选）"
                className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
            <textarea
              rows={3}
              value={svcArgsText}
              onChange={(e) => setSvcArgsText(e.target.value)}
              placeholder={"启动参数（每行一个），例如：\n-m\nhttp.server\n8000"}
              className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
            />
            <input
              type="text"
              value={svcCwd}
              onChange={(e) => setSvcCwd(e.target.value)}
              placeholder="工作目录（可选）"
              className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveService()}
                className="rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f]"
              >
                保存服务
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 一键注册连接弹窗 */}
      {regTemplate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-[#161920] p-5 space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">
                注册到开发工作台 · {regTemplate.name}
              </h3>
              <button
                type="button"
                onClick={() => setRegTemplate(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2 text-xs">
              <input
                type="text"
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                placeholder="连接名称"
                className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 text-slate-100 outline-none focus:border-[#E06C3A]"
              />
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={regHost}
                  onChange={(e) => setRegHost(e.target.value)}
                  placeholder="主机"
                  className="col-span-2 rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none"
                />
                <input
                  type="number"
                  value={regPort}
                  onChange={(e) => setRegPort(e.target.value)}
                  placeholder="端口"
                  className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={regUser}
                  onChange={(e) => setRegUser(e.target.value)}
                  placeholder="用户名（可选）"
                  className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none"
                />
                <input
                  type="text"
                  value={regDb}
                  onChange={(e) => setRegDb(e.target.value)}
                  placeholder="默认库名（可选）"
                  className="rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 font-mono text-slate-100 outline-none"
                />
              </div>
              <input
                type="password"
                value={regPassword}
                onChange={(e) => setRegPassword(e.target.value)}
                placeholder="密码（将经 AES-256-GCM 加密写入保险库）"
                className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-1.5 text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRegTemplate(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSubmitRegisterConnection()}
                className="rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f]"
              >
                加密注册并打开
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
            onNotify("已取消服务操作");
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
