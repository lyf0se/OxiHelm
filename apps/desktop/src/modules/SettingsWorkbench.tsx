import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  CloudDownload,
  Copy,
  Database,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  History,
  Info,
  KeyRound,
  Lock,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { OxiHelmLogo } from "../components/OxiHelmLogo";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import { isRedundantReleaseName, parseReleaseNotesForApp } from "../lib/releaseNotes";
import {
  ACCENT_PRESETS,
  getAccentDisplayName,
  loadDbPreferences,
  saveDbPreferences,
  type AccentSpec,
  type DbPreferences,
  type NavLayout,
  type SqlKeywordCase,
  type ThemeAppearanceMode,
  type ThemeId,
} from "../lib/theme";
import type {
  AiConfigView,
  AiProviderKind,
  AppUpdateCheckResult,
  AppUpdateDownloadResult,
  AppUpdateProgress,
  AuditLogEntry,
  DesktopSettings,
  McpClientConfigInfo,
  RiskAssessInput,
  RiskAssessment,
  VaultImportMode,
  VaultStatus,
} from "../types/oxihelm";

export type SettingsSection =
  | "appearance"
  | "general"
  | "database"
  | "ai"
  | "security"
  | "backup"
  | "mcp"
  | "update"
  | "about";

interface SettingsWorkbenchProps {
  vault: VaultStatus;
  appVersion?: string;
  onNotify: (msg: string) => void;
  onAiConfigUpdated?: (cfg: AiConfigView) => void;
  onVaultRestored?: () => void;
  autoLockMinutes?: number;
  onChangeAutoLockMinutes?: (minutes: number) => void;
  themeId?: ThemeId;
  onChangeTheme?: (id: ThemeId) => void;
  appearanceMode?: ThemeAppearanceMode;
  onChangeAppearanceMode?: (mode: ThemeAppearanceMode) => void;
  accentSpec?: AccentSpec;
  onChangeAccent?: (spec: AccentSpec) => void;
  navLayout?: NavLayout;
  onChangeNavLayout?: (layout: NavLayout) => void;
  onRestartTour?: () => void;
  sectionRequest?: { section: SettingsSection; tick: number } | null;
}

const SECTION_ITEMS: {
  id: SettingsSection;
  label: string;
  icon: typeof Palette;
  keywords: string;
}[] = [
  { id: "appearance", label: "外观主题", icon: Palette, keywords: "外观 主题 浅色 深色 跟随系统 强调色 配色 布局 侧边 顶部" },
  { id: "general", label: "常规与托盘", icon: SlidersHorizontal, keywords: "常规 托盘 新手引导 引导 快捷键" },
  {
    id: "database",
    label: "数据库",
    icon: Database,
    keywords: "数据库 表注释 字段类型 二次确认 redis 自动执行 sql 编辑器 字号 行号 高亮当前行 自动换行 自动补全 格式化 关键字大小写 缩进",
  },
  { id: "ai", label: "AI 助手", icon: Sparkles, keywords: "ai deepseek openai qwen ollama key 模型 base url" },
  { id: "security", label: "安全与保险库", icon: Lock, keywords: "密码 主密码 自动锁定 审计 日志 安全" },
  { id: "backup", label: "加密备份与恢复", icon: Archive, keywords: "备份 恢复 oxhvault 导入 导出 e2ee" },
  { id: "mcp", label: "内置 MCP Server", icon: Terminal, keywords: "mcp claude cursor stdio 工具 配置" },
  { id: "update", label: "更新管理", icon: CloudDownload, keywords: "更新 检查更新 版本 升级 release 下载 安装包" },
  { id: "about", label: "关于我们", icon: Info, keywords: "关于 开源 apache 版本 数据目录 便携 零遥测" },
];

const PROVIDER_PRESETS: {
  kind: AiProviderKind;
  label: string;
  baseUrl: string;
  model: string;
  needsKey: boolean;
}[] = [
  {
    kind: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    needsKey: true,
  },
  {
    kind: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    needsKey: true,
  },
  {
    kind: "qwen",
    label: "通义千问",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    needsKey: true,
  },
  {
    kind: "ollama",
    label: "Ollama（本地离线）",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    needsKey: false,
  },
  {
    kind: "custom",
    label: "自定义",
    baseUrl: "",
    model: "",
    needsKey: true,
  },
];

function SettingsToggle({
  checked,
  disabled = false,
  ariaLabel,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
        checked ? "bg-accent" : "bg-slate-600/35"
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  );
}

/**
 * 系统设置工作台：左侧垂直导航 + 右侧聚焦白卡表单与跨分组搜索。
 */
export function SettingsWorkbench({
  vault,
  appVersion = "0.1.4",
  onNotify,
  onAiConfigUpdated,
  onVaultRestored,
  autoLockMinutes = 15,
  onChangeAutoLockMinutes,
  themeId: _themeId = "clean-light",
  onChangeTheme: _onChangeTheme,
  appearanceMode = "light",
  onChangeAppearanceMode,
  accentSpec = { id: "emerald" },
  onChangeAccent,
  navLayout = "top",
  onChangeNavLayout,
  onRestartTour,
  sectionRequest,
}: SettingsWorkbenchProps) {
  const [activeSection, setActiveSection] = useState<SettingsSection>("appearance");
  const [searchQuery, setSearchQuery] = useState("");
  const [dbPrefs, setDbPrefs] = useState<DbPreferences>(() => loadDbPreferences());
  const dbPrefsRef = useRef<DbPreferences>(dbPrefs);
  dbPrefsRef.current = dbPrefs;
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettings>({
    trayEnabled: true,
    closeToTray: true,
    autoStart: false,
  });
  const [desktopSaving, setDesktopSaving] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);

  // 应用更新检查与应用内下载安装状态（严格由用户手动点击触发，遵循零遥测原则）
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<AppUpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateCancelling, setUpdateCancelling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<AppUpdateProgress | null>(null);
  const [updateDownloaded, setUpdateDownloaded] = useState<AppUpdateDownloadResult | null>(null);
  const [updateDownloadError, setUpdateDownloadError] = useState<string | null>(null);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [releaseNotesExpanded, setReleaseNotesExpanded] = useState(false);
  const normalizedAppVersion = appVersion.replace(/^v/i, "");

  const resetUpdateDownloadState = () => {
    setUpdateDownloading(false);
    setUpdateCancelling(false);
    setUpdateProgress(null);
    setUpdateDownloaded(null);
    setUpdateDownloadError(null);
    setUpdateInstalling(false);
    setReleaseNotesExpanded(false);
  };

  const formatBytesMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    setUpdateResult(null);
    resetUpdateDownloadState();
    try {
      const res = await oxiBridge.checkAppUpdate();
      setUpdateResult(res);
      if (res.hasUpdate) {
        onNotify(`发现新版本 v${res.latestVersion}`);
      } else {
        onNotify("当前已是最新版本");
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleDownloadUpdate = async () => {
    if (!updateResult?.installerUrl) return;
    setUpdateDownloading(true);
    setUpdateCancelling(false);
    setUpdateDownloadError(null);
    setUpdateDownloaded(null);
    setUpdateProgress({
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: 0,
      percent: 0,
      message: "正在连接下载源...",
      savedPath: null,
      sha256Verified: false,
    });
    try {
      const res = await oxiBridge.downloadAppUpdate(
        {
          installerUrl: updateResult.installerUrl,
          fileName: updateResult.installerName ?? null,
          checksumsUrl: updateResult.checksumsUrl ?? null,
        },
        (progress) => setUpdateProgress(progress),
      );
      setUpdateDownloaded(res);
      setUpdateProgress(null);
      onNotify(res.sha256Verified ? "更新包已下载并通过 SHA-256 校验" : "更新包下载完成");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("已取消")) {
        setUpdateProgress(null);
        onNotify("已取消下载更新");
      } else {
        setUpdateProgress(null);
        setUpdateDownloadError(msg);
      }
    } finally {
      setUpdateDownloading(false);
      setUpdateCancelling(false);
    }
  };

  const handleCancelUpdateDownload = async () => {
    setUpdateCancelling(true);
    try {
      await oxiBridge.cancelAppUpdateDownload();
    } catch (err) {
      setUpdateCancelling(false);
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateDownloaded?.savedPath) return;
    setUpdateInstalling(true);
    setUpdateDownloadError(null);
    try {
      const msg = await oxiBridge.installAppUpdate(updateDownloaded.savedPath);
      onNotify(msg);
    } catch (err) {
      setUpdateDownloadError(err instanceof Error ? err.message : String(err));
      setUpdateInstalling(false);
    }
  };

  const handleOpenExternal = async (url: string, label: string) => {
    try {
      await oxiBridge.openExternalUrl(url);
      onNotify(`已在浏览器打开${label}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void oxiBridge
      .getDesktopSettings()
      .then((cfg) => setDesktopSettings(cfg))
      .catch(() => {});
  }, []);

  const updateDesktopSetting = async (patch: Partial<DesktopSettings>, successMsg: string) => {
    const prev = desktopSettings;
    const next: DesktopSettings = { ...prev, ...patch };
    setDesktopSettings(next);
    setDesktopError(null);
    setDesktopSaving(true);
    try {
      const saved = await oxiBridge.saveDesktopSettings(next);
      setDesktopSettings(saved);
      onNotify(successMsg);
    } catch (err) {
      setDesktopSettings(prev);
      setDesktopError(err instanceof Error ? err.message : String(err));
    } finally {
      setDesktopSaving(false);
    }
  };

  useEffect(() => {
    if (sectionRequest) {
      setActiveSection(sectionRequest.section);
      setSearchQuery("");
    }
  }, [sectionRequest]);

  const updateDbPrefs = (patch: Partial<DbPreferences>) => {
    const next = { ...dbPrefsRef.current, ...patch };
    dbPrefsRef.current = next;
    // 先更新本地状态，再在渲染期之外广播偏好事件，避免触发跨组件 render-phase setState 告警
    setDbPrefs(next);
    saveDbPreferences(next);
  };

  // AI 配置状态
  const [provider, setProvider] = useState<AiProviderKind>("deepseek");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com/v1");
  const [model, setModel] = useState("deepseek-chat");
  const [temperature, setTemperature] = useState(0.2);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [maskedKey, setMaskedKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // E2EE .oxhvault 备份与恢复状态
  const [exportPassword, setExportPassword] = useState("");
  const [exporting, setExporting] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [importBundle, setImportBundle] = useState("");
  const [importPassword, setImportPassword] = useState("");
  const [importMode, setImportMode] = useState<VaultImportMode>("merge");
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [pendingRisk, setPendingRisk] = useState<{
    request: RiskAssessInput;
    assessment: RiskAssessment;
  } | null>(null);

  // 内置本地 MCP Server 接入信息
  const [mcpInfo, setMcpInfo] = useState<McpClientConfigInfo | null>(null);

  // 主密码修改状态
  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmNewPwd, setConfirmNewPwd] = useState("");
  const [changingPwd, setChangingPwd] = useState(false);
  const [pwdNotice, setPwdNotice] = useState<string | null>(null);
  const [pwdError, setPwdError] = useState<string | null>(null);

  // 本地安全审计日志状态
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  const loadAuditLogs = async () => {
    setLoadingAudit(true);
    try {
      const logs = await oxiBridge.auditListLogs(30);
      setAuditLogs(logs);
    } catch {
      // 解锁状态切换期间静默忽略
    } finally {
      setLoadingAudit(false);
    }
  };

  useEffect(() => {
    void oxiBridge.aiGetConfig().then((cfg) => {
      setProvider(cfg.provider);
      setBaseUrl(cfg.baseUrl);
      setModel(cfg.model);
      setTemperature(cfg.temperature);
      setHasKey(cfg.hasApiKey);
      setMaskedKey(cfg.apiKeyMasked ?? null);
    });
    void oxiBridge
      .mcpClientConfig()
      .then((info) => setMcpInfo(info))
      .catch(() => {});
    void loadAuditLogs();
  }, []);

  const handleSelectPreset = (kind: AiProviderKind) => {
    setProvider(kind);
    const preset = PROVIDER_PRESETS.find((p) => p.kind === kind);
    if (preset && kind !== "custom") {
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
    }
    setStatusMsg(null);
    setError(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      const updated = await oxiBridge.aiSaveConfig({
        provider,
        baseUrl,
        model,
        temperature: Number(temperature),
        apiKey:
          apiKeyInput.trim().length > 0
            ? apiKeyInput.trim()
            : provider === "ollama"
              ? ""
              : null,
      });
      setHasKey(updated.hasApiKey);
      setMaskedKey(updated.apiKeyMasked ?? null);
      setApiKeyInput("");
      setStatusMsg("配置已加密保存至本地零知识保险库");
      onNotify("AI 配置已加密保存");
      onAiConfigUpdated?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setError(null);
    setStatusMsg(null);
    try {
      const msg = await oxiBridge.aiTestConfig();
      setStatusMsg(msg);
      onNotify(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleExportVault = async () => {
    setBackupError(null);
    setBackupNotice(null);
    if (exportPassword.length < 8) {
      setBackupError("备份加密口令长度不能少于 8 位");
      return;
    }
    setExporting(true);
    try {
      const exported = await oxiBridge.vaultExportBundle(exportPassword);
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const blob = new Blob([exported.bundleJson], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        a.href = url;
        a.download = `oxihelm-backup-${stamp}.oxhvault`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }
      const summary = `已生成 .oxhvault 加密备份（连接 ${exported.connectionsCount}、HTTP 请求 ${exported.httpRequestsCount}、2FA ${exported.totpCount}、AI 配置：${exported.hasAiConfig ? "含" : "无"}）`;
      setBackupNotice(summary);
      setExportPassword("");
      onNotify("加密备份已导出");
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleSelectBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportBundle(text);
    setBackupError(null);
    setBackupNotice(`已加载备份文件：${file.name}`);
  };

  const handleRequestImport = async () => {
    setBackupError(null);
    setBackupNotice(null);
    if (!importBundle.trim()) {
      setBackupError("请先选择或粘贴 .oxhvault 备份内容");
      return;
    }
    if (!importPassword) {
      setBackupError("请输入导出时设置的备份加密口令");
      return;
    }
    const request: RiskAssessInput = {
      domain: "shell",
      command: importMode === "replace" ? "vault import replace" : "vault import merge",
      env: "dev",
      targetName: "REPLACE_VAULT",
    };
    const assessment = await oxiBridge.assessCommandRisk(request);
    setPendingRisk({ request, assessment });
  };

  const handleConfirmImport = async (confirmPhrase?: string) => {
    setPendingRisk(null);
    setImporting(true);
    setBackupError(null);
    setBackupNotice(null);
    try {
      const res = await oxiBridge.vaultImportBundle({
        bundleJson: importBundle,
        backupPassword: importPassword,
        mode: importMode,
        confirmed: true,
        confirmPhrase: confirmPhrase ?? null,
      });
      const msg = `恢复成功（${res.mode === "replace" ? "覆盖恢复" : "合并导入"}：连接 ${res.connectionsImported}、HTTP 请求 ${res.httpRequestsImported}、2FA ${res.totpImported}、AI 配置：${res.aiConfigImported ? "已导入" : "未包含"}）`;
      setBackupNotice(msg);
      setImportPassword("");
      onNotify(msg);
      onVaultRestored?.();
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const handleCopyMcpConfig = async () => {
    if (!mcpInfo) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(mcpInfo.configJson);
      }
      onNotify("MCP Server 配置已复制到剪贴板");
    } catch {
      onNotify("已选中 MCP 配置，请手动复制");
    }
  };

  const handleChangeMasterPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    setPwdNotice(null);
    if (newPwd.length < 6) {
      setPwdError("新主密码长度不能少于 6 位");
      return;
    }
    if (newPwd !== confirmNewPwd) {
      setPwdError("两次输入的新主密码不一致");
      return;
    }
    if (newPwd === oldPwd) {
      setPwdError("新主密码不能与原主密码相同");
      return;
    }
    setChangingPwd(true);
    try {
      await oxiBridge.vaultChangePassword({ oldPassword: oldPwd, newPassword: newPwd });
      setOldPwd("");
      setNewPwd("");
      setConfirmNewPwd("");
      setPwdNotice("主密码已原子轮换并完成全表重加密");
      onNotify("主密码已修改并完成全表重加密");
      void loadAuditLogs();
    } catch (err) {
      setPwdError(err instanceof Error ? err.message : String(err));
    } finally {
      setChangingPwd(false);
    }
  };

  const q = searchQuery.trim().toLowerCase();
  const isSearching = q.length > 0;
  const shouldShow = (id: SettingsSection) => {
    if (!isSearching) return activeSection === id;
    const item = SECTION_ITEMS.find((s) => s.id === id);
    return Boolean(
      item && (item.label.toLowerCase().includes(q) || item.keywords.includes(q)),
    );
  };

  const activeMeta = SECTION_ITEMS.find((s) => s.id === activeSection) ?? SECTION_ITEMS[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部标题 + 搜索 + 单一柔和凹槽分页栏（告别按钮墙与冗余前缀） */}
      <div className="shrink-0 space-y-3 border-b border-slate-800 bg-panel px-6 pt-5 pb-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-100">
              {isSearching ? `搜索设置：${searchQuery}` : activeMeta.label}
            </h1>
            <p className="mt-0.5 text-xs text-slate-500">
              个性化界面外观、数据库连接行为、本地加密安全与更新策略
            </p>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索设置项..."
              className="w-60 rounded-xl border border-slate-800 bg-canvas/70 py-2 pl-9 pr-3 text-sm text-slate-100 outline-none transition focus:border-accent focus:bg-panel"
            />
          </div>
        </div>

        <nav
          aria-label="设置分组"
          className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl border border-slate-800/80 bg-canvas/85 p-1"
        >
          {SECTION_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = !isSearching && activeSection === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setActiveSection(id);
                }}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition ${
                  active
                    ? "bg-panel font-semibold text-accent shadow-xs ring-1 ring-slate-800/60"
                    : "font-medium text-slate-500 hover:bg-panel/50 hover:text-slate-100"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* 居中宽幅配置画布 */}
      <div className="flex-1 overflow-y-auto bg-canvas/45 p-7">
        <div className="mx-auto max-w-4xl space-y-5">

          {/* 1. 外观主题（几何分栏缩略图 + 带名强调色芯片网格 + 布局切换） */}
          {shouldShow("appearance") && (
            <div className="space-y-6 rounded-2xl border border-slate-800 bg-surface p-6">
              {/* 主题模式原创几何建筑分栏缩略图（无 macOS 红黄绿三点） */}
              <div className="space-y-3">
                <div className="text-sm font-bold text-slate-100">主题</div>
                <div className="grid grid-cols-3 gap-4">
                  {(
                    [
                      { id: "light", label: "亮色", icon: Sun },
                      { id: "dark", label: "暗色", icon: Moon },
                      { id: "system", label: "跟随系统", icon: Monitor },
                    ] as const
                  ).map((opt) => {
                    const active = appearanceMode === opt.id;
                    const ModeIcon = opt.icon;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => onChangeAppearanceMode?.(opt.id)}
                        className={`relative flex flex-col overflow-hidden rounded-xl border-2 text-left transition ${
                          active
                            ? "border-accent shadow-xs"
                            : "border-slate-800 hover:border-slate-700"
                        }`}
                      >
                        <div className="relative h-24 w-full overflow-hidden border-b border-slate-800/80">
                          {opt.id === "light" && (
                            <div className="flex h-full bg-[#F5F7FA]">
                              <div className="flex w-7 shrink-0 flex-col items-center gap-1.5 border-r border-[#E2E8F0] bg-[#EEF2F6] py-2.5">
                                <div className="h-2.5 w-2.5 rounded-sm bg-[#0D9488]" />
                                <div className="h-1 w-3 rounded bg-[#0D9488]/60" />
                                <div className="h-1 w-3 rounded bg-[#94A3B8]/55" />
                                <div className="h-1 w-3 rounded bg-[#94A3B8]/40" />
                              </div>
                              <div className="flex flex-1 flex-col gap-2 p-2.5">
                                <div className="h-2.5 w-2/5 rounded bg-[#CBD5E1]" />
                                <div className="grid flex-1 grid-cols-3 gap-1.5">
                                  <div className="rounded-md border border-[#E5E9F0] bg-white" />
                                  <div className="col-span-2 rounded-md border border-[#E5E9F0] bg-white p-1.5">
                                    <div className="h-1.5 w-1/2 rounded bg-[#0D9488]/70" />
                                    <div className="mt-1.5 h-1 w-4/5 rounded bg-[#E5E9F0]" />
                                  </div>
                                </div>
                              </div>
                            </div>
                          )}
                          {opt.id === "dark" && (
                            <div className="flex h-full bg-[#0B101B]">
                              <div className="flex w-7 shrink-0 flex-col items-center gap-1.5 border-r border-white/10 bg-[#0C121E] py-2.5">
                                <div className="h-2.5 w-2.5 rounded-sm bg-[#14B8A6]" />
                                <div className="h-1 w-3 rounded bg-[#14B8A6]/60" />
                                <div className="h-1 w-3 rounded bg-white/25" />
                                <div className="h-1 w-3 rounded bg-white/15" />
                              </div>
                              <div className="flex flex-1 flex-col gap-2 p-2.5">
                                <div className="h-2.5 w-2/5 rounded bg-[#334155]" />
                                <div className="grid flex-1 grid-cols-3 gap-1.5">
                                  <div className="rounded-md border border-[#1E293B] bg-[#162032]" />
                                  <div className="col-span-2 rounded-md border border-[#1E293B] bg-[#162032] p-1.5">
                                    <div className="h-1.5 w-1/2 rounded bg-[#14B8A6]/80" />
                                    <div className="mt-1.5 h-1 w-4/5 rounded bg-[#1E293B]" />
                                  </div>
                                </div>
                              </div>
                            </div>
                          )}
                          {opt.id === "system" && (
                            <div className="relative h-full w-full">
                              <div className="absolute inset-0 flex bg-[#F5F7FA]">
                                <div className="w-7 shrink-0 border-r border-[#E2E8F0] bg-[#EEF2F6]" />
                                <div className="flex flex-1 flex-col gap-2 p-2.5">
                                  <div className="h-2.5 w-2/5 rounded bg-[#CBD5E1]" />
                                  <div className="flex-1 rounded-md border border-[#E5E9F0] bg-white" />
                                </div>
                              </div>
                              <div
                                className="absolute inset-0 flex bg-[#0B101B]"
                                style={{ clipPath: "polygon(58% 0, 100% 0, 100% 100%, 40% 100%)" }}
                              >
                                <div className="flex flex-1 flex-col gap-2 p-2.5 pl-14">
                                  <div className="h-2.5 w-1/2 rounded bg-[#334155]" />
                                  <div className="flex-1 rounded-md border border-[#1E293B] bg-[#162032]" />
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center justify-between px-3 py-2.5 text-sm font-medium text-slate-100">
                          <span className="inline-flex items-center gap-2">
                            <ModeIcon className="h-4 w-4 text-slate-400" />
                            <span>{opt.label}</span>
                          </span>
                          {active && (
                            <span className="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-accent text-accent-fg">
                              <Check className="h-3 w-3" />
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 12 种强调色芯片网格（带中文色名） */}
              <div className="space-y-3 border-t border-slate-800/80 pt-5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold text-slate-100">配色主题</span>
                  <span className="text-xs text-slate-500">{getAccentDisplayName(accentSpec)}</span>
                </div>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
                  {ACCENT_PRESETS.map((preset) => {
                    const selected = accentSpec.id === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-label={preset.name}
                        title={preset.name}
                        aria-pressed={selected}
                        onClick={() => onChangeAccent?.({ id: preset.id })}
                        className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                          selected
                            ? "border-accent bg-accent-soft font-semibold text-accent"
                            : "border-slate-800 bg-panel text-slate-300 hover:border-slate-700 hover:text-slate-100"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 rounded-full ring-1 ring-black/10"
                          style={{ backgroundColor: preset.hex }}
                        />
                        <span className="truncate">{preset.name}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-panel px-3.5 py-2 text-xs text-slate-500">
                  <span>用于按钮、导航高亮条与焦点边框的主强调色</span>
                  <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-300 hover:text-slate-100">
                    <span
                      className="h-4 w-4 rounded-full border border-slate-600"
                      style={{
                        background:
                          "conic-gradient(#ef4444, #eab308, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)",
                      }}
                    />
                    <span>自定义色值</span>
                    <input
                      type="color"
                      aria-label="自定义配色"
                      value={accentSpec.customHex ?? "#0D9488"}
                      onChange={(e) =>
                        onChangeAccent?.({ id: "custom", customHex: e.target.value })
                      }
                      className="sr-only"
                    />
                  </label>
                </div>
              </div>

              {/* 界面布局：侧边导航（默认深曜石导航坞） / 顶部导航（悬浮药丸栏） */}
              <div className="space-y-3 border-t border-slate-800/80 pt-5">
                <div className="text-sm font-bold text-slate-100">界面布局</div>
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <button
                    type="button"
                    aria-pressed={navLayout === "sidebar"}
                    onClick={() => onChangeNavLayout?.("sidebar")}
                    className={`flex items-center justify-between gap-3 rounded-xl border-2 p-4 text-left transition ${
                      navLayout === "sidebar"
                        ? "border-accent bg-elevated/35"
                        : "border-slate-800 bg-panel hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-3.5">
                      <div className="flex h-12 w-16 shrink-0 overflow-hidden rounded-lg border border-slate-700 bg-elevated">
                        <div className="flex w-4 flex-col items-center gap-1 border-r border-slate-700/80 bg-[#EEF2F6] py-1.5">
                          <span className="h-1.5 w-2 rounded-xs bg-[#0D9488]" />
                          <span className="h-1 w-2 rounded-xs bg-[#94A3B8]/50" />
                        </div>
                        <div className="flex flex-1 flex-col gap-1 p-1.5">
                          <div className="h-1.5 w-2/3 rounded bg-slate-500/35" />
                          <div className="flex-1 rounded-sm bg-panel" />
                        </div>
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-slate-100">侧边导航</div>
                        <div className="mt-0.5 text-xs text-slate-500">
                          自适应冷雾精工导航坞（默认推荐）
                        </div>
                      </div>
                    </div>
                    {navLayout === "sidebar" && (
                      <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg">
                        <Check className="h-3 w-3" />
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    aria-pressed={navLayout === "top"}
                    onClick={() => onChangeNavLayout?.("top")}
                    className={`flex items-center justify-between gap-3 rounded-xl border-2 p-4 text-left transition ${
                      navLayout === "top"
                        ? "border-accent bg-elevated/35"
                        : "border-slate-800 bg-panel hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-3.5">
                      <div className="flex h-12 w-16 shrink-0 flex-col overflow-hidden rounded-lg border border-slate-700 bg-elevated">
                        <div className="flex h-3.5 items-center justify-center bg-panel px-1">
                          <div className="h-1.5 w-8 rounded-full bg-accent/60" />
                        </div>
                        <div className="flex-1 p-1.5">
                          <div className="h-full rounded-sm bg-panel" />
                        </div>
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-slate-100">顶部导航</div>
                        <div className="mt-0.5 text-xs text-slate-500">
                          居中悬浮药丸栏，释放横向宽度
                        </div>
                      </div>
                    </div>
                    {navLayout === "top" && (
                      <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg">
                        <Check className="h-3 w-3" />
                      </span>
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 1.2 常规与托盘 */}
          {shouldShow("general") && (
            <div className="space-y-4">
              <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-6">
                <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-800 bg-panel px-4 py-3.5">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">启用系统托盘</div>
                    <p className="mt-0.5 text-[13px] text-slate-400">
                      在菜单栏 / 任务栏显示图标，关闭窗口后可随时唤回。
                    </p>
                  </div>
                  <SettingsToggle
                    ariaLabel="启用系统托盘"
                    checked={desktopSettings.trayEnabled}
                    disabled={desktopSaving}
                    onToggle={() =>
                      void updateDesktopSetting(
                        { trayEnabled: !desktopSettings.trayEnabled },
                        !desktopSettings.trayEnabled ? "已启用系统托盘" : "已隐藏系统托盘",
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-800 bg-panel px-4 py-3.5">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">关闭时最小化到托盘</div>
                    <p className="mt-0.5 text-[13px] text-slate-400">
                      点击窗口关闭按钮时隐藏到托盘而非退出应用。
                    </p>
                  </div>
                  <SettingsToggle
                    ariaLabel="关闭时最小化到托盘"
                    checked={desktopSettings.closeToTray}
                    disabled={desktopSaving || !desktopSettings.trayEnabled}
                    onToggle={() =>
                      void updateDesktopSetting(
                        { closeToTray: !desktopSettings.closeToTray },
                        !desktopSettings.closeToTray
                          ? "已开启关闭时最小化到托盘"
                          : "已设为关闭窗口时直接退出",
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-800 bg-panel px-4 py-3.5">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">开机自启动</div>
                    <p className="mt-0.5 text-[13px] text-slate-400">
                      登录操作系统后自动启动 OxiHelm。
                    </p>
                  </div>
                  <SettingsToggle
                    ariaLabel="开机自启动"
                    checked={desktopSettings.autoStart}
                    disabled={desktopSaving}
                    onToggle={() =>
                      void updateDesktopSetting(
                        { autoStart: !desktopSettings.autoStart },
                        !desktopSettings.autoStart ? "已启用开机自启动" : "已关闭开机自启动",
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-800 bg-panel px-4 py-3.5">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">新手引导</div>
                    <p className="mt-0.5 text-[13px] text-slate-400">
                      分步演示如何新建连接、切换工作区与使用 AI 助手。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRestartTour?.()}
                    className="shrink-0 rounded-lg border border-slate-700 bg-elevated/60 px-3.5 py-1.5 text-sm font-medium text-slate-100 transition hover:bg-elevated"
                  >
                    重新开始引导
                  </button>
                </div>

                {desktopError && (
                  <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-400">
                    {desktopError}
                  </div>
                )}

                <p className="px-1 pt-1 text-xs leading-relaxed text-slate-500">
                  左键单击托盘图标恢复窗口，右键打开快捷菜单。最小化到托盘后应用仍在后台运行，可从托盘重新打开。
                </p>
              </div>

              <div className="rounded-2xl border border-slate-800 bg-surface p-6">
                <div className="mb-3 text-sm font-semibold text-slate-100">常用快捷键</div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-sm">
                  {[
                    { k: "Ctrl + K", desc: "全局搜索跳转" },
                    { k: "Ctrl + Enter", desc: "执行 SQL 片段" },
                    { k: "Esc", desc: "关闭弹窗引导" },
                  ].map((sc) => (
                    <div
                      key={sc.k}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-elevated/35 px-3.5 py-2.5"
                    >
                      <span className="text-slate-400">{sc.desc}</span>
                      <kbd className="rounded border border-slate-700 bg-panel px-2 py-0.5 font-mono text-xs text-slate-200">
                        {sc.k}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 1.3 数据库（五大分组设置） */}
          {shouldShow("database") && (
            <div className="space-y-6 rounded-2xl border border-slate-800 bg-surface p-6">
              {/* 表与查询结果 */}
              <div className="space-y-2.5">
                <div className="text-sm font-bold text-slate-100">表与查询结果</div>
                <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">显示表注释</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        在左侧表名旁显示注释，支持按注释搜索，悬停可查看完整内容。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="显示表注释"
                      checked={dbPrefs.showTableComments}
                      onToggle={() =>
                        updateDbPrefs({ showTableComments: !dbPrefs.showTableComments })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">显示字段类型</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        在结果表头显示字段类型，关闭后仍可悬停查看。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="显示字段类型"
                      checked={dbPrefs.showColumnTypes}
                      onToggle={() =>
                        updateDbPrefs({ showColumnTypes: !dbPrefs.showColumnTypes })
                      }
                    />
                  </div>
                </div>
              </div>

              {/* AI SQL 二次确认 */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-slate-100">AI SQL 二次确认</span>
                  <span className="text-xs text-slate-500">开启后，执行前弹窗确认</span>
                </div>
                <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">查询</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        SELECT、SHOW、DESC 等只读语句
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="查询前确认"
                      checked={dbPrefs.aiSqlConfirmSelect}
                      onToggle={() =>
                        updateDbPrefs({ aiSqlConfirmSelect: !dbPrefs.aiSqlConfirmSelect })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">新增</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">INSERT INTO 插入新记录</p>
                    </div>
                    <SettingsToggle
                      ariaLabel="新增前确认"
                      checked={dbPrefs.aiSqlConfirmInsert}
                      onToggle={() =>
                        updateDbPrefs({ aiSqlConfirmInsert: !dbPrefs.aiSqlConfirmInsert })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">修改</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">UPDATE 更新已有记录</p>
                    </div>
                    <SettingsToggle
                      ariaLabel="修改前确认"
                      checked={dbPrefs.aiSqlConfirmUpdate}
                      onToggle={() =>
                        updateDbPrefs({ aiSqlConfirmUpdate: !dbPrefs.aiSqlConfirmUpdate })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">删除</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">DELETE FROM 删除记录</p>
                    </div>
                    <SettingsToggle
                      ariaLabel="删除前确认"
                      checked={dbPrefs.aiSqlConfirmDelete}
                      onToggle={() =>
                        updateDbPrefs({ aiSqlConfirmDelete: !dbPrefs.aiSqlConfirmDelete })
                      }
                    />
                  </div>
                </div>
                <p className="px-1 text-xs leading-relaxed text-slate-500">
                  查询设置适用于自然语言、SQL 卡片、助手自主查询和只读重试。查询结果摘要可能发送给 AI 服务。写入设置仅适用于手动点击执行，关闭后将直接写入数据库。结构变更、多条语句和无法识别的操作仍需确认。
                </p>
              </div>

              {/* Redis 自动执行 */}
              <div className="space-y-2.5">
                <div className="text-sm font-bold text-slate-100">Redis 自动执行</div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-panel">
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">Redis 只读命令</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        允许助手直接执行 GET、TTL 等读取命令，结果可能发送给 AI 服务。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="Redis 只读命令"
                      checked={dbPrefs.redisAutoReadOnly}
                      onToggle={() =>
                        updateDbPrefs({ redisAutoReadOnly: !dbPrefs.redisAutoReadOnly })
                      }
                    />
                  </div>
                </div>
              </div>

              {/* SQL 编辑器 */}
              <div className="space-y-2.5">
                <div className="text-sm font-bold text-slate-100">SQL 编辑器</div>
                <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">编辑器字号</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        与编辑器内的缩放同步，默认 13 px。
                      </p>
                    </div>
                    <select
                      aria-label="编辑器字号"
                      value={dbPrefs.fontSize}
                      onChange={(e) => updateDbPrefs({ fontSize: Number(e.target.value) })}
                      className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
                    >
                      {[12, 13, 14, 15, 16].map((sz) => (
                        <option key={sz} value={sz}>
                          {sz} px
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">显示行号</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        在编辑器左侧显示行号，方便定位报错。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="显示行号"
                      checked={dbPrefs.showLineNumbers}
                      onToggle={() =>
                        updateDbPrefs({ showLineNumbers: !dbPrefs.showLineNumbers })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">高亮当前行</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        用浅色背景标记光标所在行。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="高亮当前行"
                      checked={dbPrefs.highlightCurrentLine}
                      onToggle={() =>
                        updateDbPrefs({ highlightCurrentLine: !dbPrefs.highlightCurrentLine })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">自动换行</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        长语句随编辑区宽度折行，不改变 SQL 内容。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="自动换行"
                      checked={dbPrefs.wordWrap}
                      onToggle={() => updateDbPrefs({ wordWrap: !dbPrefs.wordWrap })}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">自动补全</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        输入时提示表名、字段和关键字。关闭后仍可手动触发。
                      </p>
                    </div>
                    <SettingsToggle
                      ariaLabel="自动补全"
                      checked={dbPrefs.autoComplete}
                      onToggle={() => updateDbPrefs({ autoComplete: !dbPrefs.autoComplete })}
                    />
                  </div>
                </div>
              </div>

              {/* SQL 格式化 */}
              <div className="space-y-2.5">
                <div className="text-sm font-bold text-slate-100">SQL 格式化</div>
                <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">关键字大小写</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        点击「格式化」时应用，保留表名和字段名的大小写。
                      </p>
                    </div>
                    <select
                      aria-label="关键字大小写"
                      value={dbPrefs.formatKeywordCase}
                      onChange={(e) =>
                        updateDbPrefs({ formatKeywordCase: e.target.value as SqlKeywordCase })
                      }
                      className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
                    >
                      <option value="upper">大写 SELECT</option>
                      <option value="lower">小写 select</option>
                      <option value="preserve">保持原样</option>
                    </select>
                  </div>
                  <div className="flex items-center justify-between gap-4 px-5 py-4">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">缩进宽度</div>
                      <p className="mt-0.5 text-[13px] text-slate-400">
                        用于编辑器缩进和 SQL 格式化。
                      </p>
                    </div>
                    <select
                      aria-label="缩进宽度"
                      value={dbPrefs.indentSpaces}
                      onChange={(e) =>
                        updateDbPrefs({ indentSpaces: Number(e.target.value) === 4 ? 4 : 2 })
                      }
                      className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
                    >
                      <option value={2}>2 个空格</option>
                      <option value={4}>4 个空格</option>
                    </select>
                  </div>
                  <div className="px-5 py-4">
                    <div className="mb-2 text-xs text-slate-500">格式化预览</div>
                    <pre
                      style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.65 }}
                      className="overflow-x-auto bg-transparent font-mono text-slate-100"
                    >
                      {(() => {
                        const pad = " ".repeat(dbPrefs.indentSpaces);
                        const kw = (word: string) =>
                          dbPrefs.formatKeywordCase === "upper"
                            ? word.toUpperCase()
                            : dbPrefs.formatKeywordCase === "lower"
                              ? word.toLowerCase()
                              : word;
                        return `${kw("Select")}\n${pad}id,\n${pad}name\n${kw("From")}\n${pad}users\n${kw("Where")}\n${pad}active = 1`;
                      })()}
                    </pre>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 2. AI 助手配置 */}
          {shouldShow("ai") && (
            <div className="space-y-5 rounded-2xl border border-slate-800 bg-surface p-6">
              <div>
                <h2 className="text-sm font-bold text-slate-100">
                  BYOK AI 助手配置（自带 Key · 零中转隐私）
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  直连 OpenAI 兼容接口或本地 Ollama；API Key 经 AES-256-GCM 加密保存在本机
                </p>
              </div>

              {/* 服务商分段控制器 */}
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-slate-200">服务商</div>
                <div className="flex flex-wrap gap-1 rounded-xl bg-elevated p-1">
                  {PROVIDER_PRESETS.map((preset) => (
                    <button
                      key={preset.kind}
                      type="button"
                      onClick={() => handleSelectPreset(preset.kind)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                        provider === preset.kind
                          ? "bg-panel font-semibold text-slate-100 shadow-xs"
                          : "text-slate-400 hover:text-slate-100"
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <form onSubmit={handleSave} className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      Base URL *
                    </label>
                    <input
                      type="text"
                      required
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://api.deepseek.com/v1"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">
                      模型 *
                    </label>
                    <input
                      type="text"
                      required
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="deepseek-chat"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 flex items-center justify-between text-xs font-medium text-slate-300">
                    <span className="flex items-center gap-1">
                      <KeyRound className="h-3.5 w-3.5 text-accent" />
                      API Key（{provider === "ollama" ? "本地免填" : "加密存储"}）
                    </span>
                    {hasKey && maskedKey && (
                      <span className="font-mono text-[10px] text-accent">
                        已加密：{maskedKey}
                      </span>
                    )}
                  </label>
                  <div className="relative">
                    <input
                      type={showApiKey ? "text" : "password"}
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        provider === "ollama"
                          ? "本地 Ollama 无需填写"
                          : hasKey
                            ? "留空则保留当前已加密 Key 不变"
                            : "选填，仅保存在本机，不会上传（本地模型可留空）"
                      }
                      className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-3 pr-9 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
                      onClick={() => setShowApiKey((v) => !v)}
                      className="absolute right-2.5 top-2 rounded p-0.5 text-slate-500 hover:text-slate-200"
                    >
                      {showApiKey ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {error && (
                  <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                    {error}
                  </div>
                )}
                {statusMsg && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-soft px-3 py-2 text-xs text-accent">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    {statusMsg}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? "加密保存中..." : "保存配置"}
                  </button>
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTest()}
                    className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                  >
                    {testing ? "测试连接中..." : "测试已保存配置"}
                  </button>
                </div>

                <p className="text-[11px] text-slate-500">
                  安全提示：所有 AI 生成的 SQL、SSH 命令与变更请求仍须经本地风控弹窗人工确认后执行。
                </p>
              </form>
            </div>
          )}

          {/* 3. 安全与保险库 */}
          {shouldShow("security") && (
            <div className="space-y-5">
              <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-bold text-slate-100">主密码管理与闲置自动锁定</h2>
                    <p className="mt-1 text-xs text-slate-500">
                      修改主密码时在 SQLite 事务内原子重加密全部凭证与密钥；超时自动擦除内存密钥
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-slate-300">
                    <span>闲置自动锁定</span>
                    <select
                      aria-label="闲置自动锁定"
                      value={autoLockMinutes}
                      onChange={(e) => onChangeAutoLockMinutes?.(Number(e.target.value))}
                      className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
                    >
                      <option value={0}>关闭自动锁定</option>
                      <option value={5}>5 分钟</option>
                      <option value={15}>15 分钟</option>
                      <option value={30}>30 分钟</option>
                    </select>
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleChangeMasterPassword(e)}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-3"
                >
                  <input
                    type="password"
                    required
                    value={oldPwd}
                    onChange={(e) => setOldPwd(e.target.value)}
                    placeholder="输入当前主密码"
                    className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <input
                    type="password"
                    required
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                    placeholder="输入新主密码（至少 6 位）"
                    className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <input
                    type="password"
                    required
                    value={confirmNewPwd}
                    onChange={(e) => setConfirmNewPwd(e.target.value)}
                    placeholder="再次输入新主密码"
                    className="rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
                    <button
                      type="submit"
                      disabled={changingPwd}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {changingPwd ? "事务重加密中..." : "修改主密码"}
                    </button>
                    {pwdError && <span className="text-xs text-red-400">{pwdError}</span>}
                    {pwdNotice && <span className="text-xs text-accent">{pwdNotice}</span>}
                  </div>
                </form>
              </div>

              <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <History className="h-4.5 w-4.5 text-accent" />
                    <div>
                      <h2 className="text-sm font-bold text-slate-100">本地安全审计日志</h2>
                      <p className="text-xs text-slate-500">
                        自动记录最近 500 条 L1/L2 放行与拦截事件（已脱敏敏感字段）
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={loadingAudit}
                    onClick={() => void loadAuditLogs()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingAudit ? "animate-spin" : ""}`} />
                    刷新审计日志
                  </button>
                </div>

                {auditLogs.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-800 bg-elevated/35 px-4 py-6 text-center text-xs text-slate-500">
                    暂无 L1/L2 风控审计记录
                  </div>
                ) : (
                  <div className="max-h-72 overflow-auto rounded-xl border border-slate-800">
                    <table className="w-full text-left text-[11px]">
                      <thead className="sticky top-0 bg-elevated/80 text-slate-500">
                        <tr>
                          <th className="px-3 py-2 font-medium">时间</th>
                          <th className="px-3 py-2 font-medium">等级 / 结果</th>
                          <th className="px-3 py-2 font-medium">领域 / 目标</th>
                          <th className="px-3 py-2 font-medium">脱敏摘要</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70 text-slate-200">
                        {auditLogs.map((log) => (
                          <tr key={log.id} className="hover:bg-accent-soft/25">
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-500">
                              {new Date(log.timestamp).toLocaleString()}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2">
                              <span
                                className={`mr-1.5 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                  log.riskLevel === "l2_destructive"
                                    ? "border-red-500/35 bg-red-500/10 text-red-400"
                                    : "border-amber-500/35 bg-amber-500/10 text-amber-400"
                                }`}
                              >
                                {log.riskLevel === "l2_destructive" ? "L2 高危" : "L1 变更"}
                              </span>
                              <span className={log.allowed ? "text-accent" : "text-red-400"}>
                                {log.allowed ? "放行" : "拦截"}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono">
                              <span className="uppercase text-slate-500">{log.domain}</span> ·{" "}
                              {log.target}
                            </td>
                            <td className="px-3 py-2 font-mono" title={log.message}>
                              {log.commandPreview}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 4. 加密备份与恢复 */}
          {shouldShow("backup") && (
            <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6">
              <div>
                <h2 className="text-sm font-bold text-slate-100">
                  E2EE 加密保险库备份与恢复（.oxhvault）
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  使用独立口令经 Argon2id + AES-256-GCM 端到端加密导出与跨设备安全恢复
                </p>
              </div>

              <div className="space-y-3 rounded-xl border border-slate-800 bg-elevated/40 p-4">
                <div className="text-xs font-semibold text-slate-200">导出加密备份文件</div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="password"
                    value={exportPassword}
                    onChange={(e) => setExportPassword(e.target.value)}
                    placeholder="设置独立备份加密口令（至少 8 位）"
                    className="flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={exporting}
                    onClick={() => void handleExportVault()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {exporting ? "加密打包中..." : "导出加密备份"}
                  </button>
                </div>
              </div>

              <div className="space-y-3 rounded-xl border border-slate-800 bg-elevated/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-200">从 .oxhvault 文件恢复</div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setImportMode("merge")}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        importMode === "merge"
                          ? "border-amber-500/45 bg-amber-500/15 text-amber-400"
                          : "border-slate-700 bg-panel text-slate-400"
                      }`}
                    >
                      合并导入 (Merge)
                    </button>
                    <button
                      type="button"
                      onClick={() => setImportMode("replace")}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        importMode === "replace"
                          ? "border-red-500/45 bg-red-500/15 text-red-400"
                          : "border-slate-700 bg-panel text-slate-400"
                      }`}
                    >
                      覆盖恢复 (Replace)
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".oxhvault,.json"
                    onChange={(e) => void handleSelectBackupFile(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated"
                  >
                    选择 .oxhvault 文件
                  </button>
                  <span className="text-[11px] text-slate-500">或直接粘贴密文信封 JSON 到下方</span>
                </div>

                <textarea
                  rows={4}
                  value={importBundle}
                  onChange={(e) => setImportBundle(e.target.value)}
                  placeholder='{"format":"oxihelm-vault-backup","version":1,...}'
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-[11px] text-slate-100 outline-none focus:border-accent"
                />

                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="password"
                    value={importPassword}
                    onChange={(e) => setImportPassword(e.target.value)}
                    placeholder="输入备份解密口令"
                    className="flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => void handleRequestImport()}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                      importMode === "replace"
                        ? "bg-red-600 hover:bg-red-500"
                        : "bg-accent hover:bg-accent-hover"
                    }`}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {importing ? "校验恢复中..." : "导入并恢复备份"}
                  </button>
                </div>
              </div>

              {backupError && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                  {backupError}
                </div>
              )}
              {backupNotice && (
                <div className="flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-soft px-3 py-2 text-xs text-accent">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{backupNotice}</span>
                </div>
              )}
            </div>
          )}

          {/* 5. 内置 MCP Server */}
          {shouldShow("mcp") && (
            <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-100">
                    内置本地 MCP Server（对接 Claude / Cursor / Antigravity）
                  </h2>
                  <p className="mt-1 text-xs text-slate-500">
                    通过 stdio 协议直连本机内核，默认只读安全模式（除非显式附加{" "}
                    <code className="font-mono">--allow-write</code>）
                  </p>
                </div>
                {mcpInfo && (
                  <button
                    type="button"
                    onClick={() => void handleCopyMcpConfig()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制 MCP 配置
                  </button>
                )}
              </div>

              {mcpInfo ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                    <span className="rounded border border-slate-800 bg-elevated px-2 py-0.5 font-mono text-slate-200">
                      二进制：{mcpInfo.binaryName}
                    </span>
                    <span className="rounded-full border border-accent-border bg-accent-soft px-2.5 py-0.5 font-semibold text-accent">
                      {mcpInfo.defaultReadOnly ? "默认只读安全模式" : "读写模式"}
                    </span>
                    <span>已注册 {mcpInfo.tools.length} 个工具 · 3 个只读资源</span>
                  </div>

                  <pre className="overflow-auto rounded-xl border border-slate-800 bg-code p-4 font-mono text-[11px] leading-relaxed text-slate-100">
                    {mcpInfo.configJson}
                  </pre>

                  <div className="flex flex-wrap gap-1.5">
                    {mcpInfo.tools.map((tool) => (
                      <span
                        key={tool.name}
                        title={tool.description}
                        className={`rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                          tool.readOnly
                            ? "border-accent-border bg-accent-soft text-accent"
                            : "border-amber-500/30 bg-amber-500/10 text-amber-400"
                        }`}
                      >
                        {tool.name}
                      </span>
                    ))}
                  </div>
                </>
              ) : (
                <div className="text-xs text-slate-500">正在读取 MCP Server 配置...</div>
              )}
            </div>
          )}

          {/* 6. 更新管理 */}
          {shouldShow("update") && (
            <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-panel px-5 py-4">
                <div className="flex items-center gap-3.5">
                  <OxiHelmLogo className="h-11 w-11 shrink-0" />
                  <div>
                    <div className="text-sm font-bold text-slate-100">OxiHelm</div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      当前版本：v{normalizedAppVersion}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => void handleCheckUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-55"
                >
                  {checkingUpdate && <RefreshCw className="h-3.5 w-3.5 animate-spin" />}
                  {checkingUpdate ? "检查中..." : "检查更新"}
                </button>
              </div>

              <p className="text-xs text-slate-500">
                点击「检查更新」将检测 GitHub Releases 最新桌面端发布版本，支持应用内流式下载、SHA-256 完整性校验并一键启动安装。
              </p>

              {updateError && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-400">
                  <span>{updateError}</span>
                  <button
                    type="button"
                    onClick={() =>
                      void handleOpenExternal(
                        "https://github.com/lyf0se/OxiHelm/releases",
                        "GitHub Releases",
                      )
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-red-500/40 bg-panel px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-elevated"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    前往 GitHub Releases
                  </button>
                </div>
              )}

              {updateResult &&
                updateResult.hasUpdate &&
                (() => {
                  const parsedNotes = parseReleaseNotesForApp(
                    updateResult.releaseNotes || "",
                    updateResult.latestVersion,
                  );
                  const showReleaseName =
                    Boolean(updateResult.releaseName) &&
                    !isRedundantReleaseName(updateResult.releaseName, updateResult.latestVersion);
                  const canExpandNotes = parsedNotes.bodyMarkdown.length > 260;

                  return (
                    <div className="overflow-hidden rounded-xl border border-slate-800 bg-panel">
                      {/* 卡片头部：版本徽章、升级路径与提炼副标题 */}
                      <div className="border-b border-slate-800/80 bg-elevated/35 px-5 py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1 rounded-full bg-accent px-2.5 py-0.5 text-xs font-semibold text-accent-fg">
                              <Sparkles className="h-3 w-3" />
                              发现新版本 v{updateResult.latestVersion}
                            </span>
                            <span className="rounded-md border border-slate-800 bg-panel px-2 py-0.5 font-mono text-[11px] text-slate-400">
                              v{normalizedAppVersion} → v{updateResult.latestVersion}
                            </span>
                            {showReleaseName && (
                              <span className="text-xs font-medium text-slate-200">
                                {updateResult.releaseName}
                              </span>
                            )}
                          </div>
                          {updateResult.publishedAt && (
                            <span className="text-xs text-slate-500">
                              发布于 {updateResult.publishedAt.slice(0, 10)}
                            </span>
                          )}
                        </div>
                        {parsedNotes.tagline && (
                          <p className="mt-2.5 text-[13px] font-medium leading-relaxed text-slate-200">
                            {parsedNotes.tagline}
                          </p>
                        )}
                      </div>

                      {/* 卡片正文区：精简清洗后的更新日志 */}
                      {parsedNotes.bodyMarkdown && (
                        <div className="px-5 py-4">
                          <div
                            className={`text-[13px] leading-relaxed text-slate-300 ${
                              releaseNotesExpanded ? "" : "max-h-60 overflow-y-auto pr-1"
                            }`}
                          >
                            <MarkdownRenderer
                              content={parsedNotes.bodyMarkdown}
                              onCopyCode={(code) => {
                                void navigator.clipboard?.writeText(code);
                                onNotify("已复制代码");
                              }}
                            />
                          </div>
                          {canExpandNotes && (
                            <div className="mt-2 flex justify-end">
                              <button
                                type="button"
                                onClick={() => setReleaseNotesExpanded((prev) => !prev)}
                                className="text-xs font-medium text-accent transition hover:underline"
                              >
                                {releaseNotesExpanded ? "收起更新日志" : "展开全部更新日志"}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 卡片底部操作栏：四态下载校验与安装控制 */}
                      <div className="space-y-3 border-t border-slate-800/80 bg-surface/60 px-5 py-3.5">
                        {updateDownloadError && !updateDownloading && (
                          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-400">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{updateDownloadError}</span>
                          </div>
                        )}

                        {updateResult.installerUrl ? (
                          updateDownloading ? (
                            <div className="space-y-2 rounded-lg border border-slate-800 bg-panel p-3.5">
                              <div className="h-2 w-full overflow-hidden rounded-full bg-elevated">
                                <div
                                  className={`h-full rounded-full bg-sky-500 transition-all duration-150 ${
                                    updateProgress?.phase !== "verifying" &&
                                    updateProgress?.percent == null
                                      ? "animate-pulse"
                                      : ""
                                  }`}
                                  style={{
                                    width: `${
                                      updateProgress?.phase === "verifying"
                                        ? 100
                                        : (updateProgress?.percent ?? 18)
                                    }%`,
                                  }}
                                />
                              </div>
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="text-slate-300">
                                  {updateProgress?.phase === "verifying"
                                    ? "正在校验 SHA-256 完整性..."
                                    : updateProgress && updateProgress.downloadedBytes > 0
                                      ? `${formatBytesMb(updateProgress.downloadedBytes)}${
                                          updateProgress.totalBytes
                                            ? ` / ${formatBytesMb(updateProgress.totalBytes)}`
                                            : ""
                                        } · ${(updateProgress.speedBytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`
                                      : (updateProgress?.message ?? "正在连接下载源...")}
                                </span>
                                <button
                                  type="button"
                                  disabled={
                                    updateCancelling || updateProgress?.phase === "verifying"
                                  }
                                  onClick={() => void handleCancelUpdateDownload()}
                                  className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-400 transition hover:bg-red-500/20 disabled:opacity-50"
                                >
                                  <X className="h-3 w-3" />
                                  {updateCancelling ? "正在取消..." : "取消下载"}
                                </button>
                              </div>
                            </div>
                          ) : updateDownloaded ? (
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs">
                                <div className="flex flex-wrap items-center gap-2 text-emerald-400">
                                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 font-semibold">
                                    <ShieldCheck className="h-3.5 w-3.5" />
                                    {updateDownloaded.sha256Verified
                                      ? "SHA-256 校验通过"
                                      : "下载完成"}
                                  </span>
                                  <span className="text-slate-200">
                                    {updateDownloaded.fileName}
                                  </span>
                                </div>
                                <span className="text-slate-400">
                                  {formatBytesMb(updateDownloaded.sizeBytes)}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  disabled={updateInstalling}
                                  onClick={() => void handleInstallUpdate()}
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-60"
                                >
                                  {updateInstalling ? (
                                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Download className="h-3.5 w-3.5" />
                                  )}
                                  {updateInstalling ? "正在启动安装程序..." : "立即安装并重启"}
                                </button>
                                <button
                                  type="button"
                                  disabled={updateInstalling}
                                  onClick={() => void handleDownloadUpdate()}
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  重新下载
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleOpenExternal(
                                      updateResult.downloadUrl,
                                      "Release 说明",
                                    )
                                  }
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  查看 Release 说明
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              {updateResult.installerName && !updateDownloadError && (
                                <span
                                  className="min-w-0 truncate text-xs text-slate-500"
                                  title={updateResult.installerName}
                                >
                                  {updateResult.installerName} · 自动校验 SHA-256
                                </span>
                              )}
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleDownloadUpdate()}
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                  {updateDownloadError ? "重试下载" : "立即下载更新"}
                                </button>
                                {updateDownloadError && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleOpenExternal(
                                        updateResult.installerUrl!,
                                        "安装包下载链接",
                                      )
                                    }
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    改用浏览器下载
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleOpenExternal(
                                      updateResult.downloadUrl,
                                      "Release 说明",
                                    )
                                  }
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 hover:bg-elevated"
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  查看 Release 说明
                                </button>
                              </div>
                            </div>
                          )
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                void handleOpenExternal(updateResult.downloadUrl, "最新版本下载页")
                              }
                              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                              前往下载最新版本
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

              {updateResult && !updateResult.hasUpdate && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-xs">
                  <div className="flex items-center gap-2 font-medium text-emerald-400">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>{updateResult.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void handleOpenExternal(updateResult.downloadUrl, "GitHub Releases")
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-elevated"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    查看 GitHub Releases
                  </button>
                </div>
              )}
            </div>
          )}

          {/* 7. 关于我们（OxiHelm 开源工程宣言） */}
          {shouldShow("about") && (
            <div className="space-y-5 rounded-2xl border border-slate-800 bg-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-gradient-to-br from-[#0F2329] via-[#111C27] to-[#0E1520] p-6 text-white">
                <div className="flex items-center gap-4">
                  <OxiHelmLogo className="h-14 w-14 shrink-0" />
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-bold tracking-tight text-white">OxiHelm（锈舵）</h2>
                      <span className="rounded-full bg-white/12 px-2.5 py-0.5 font-mono text-xs text-white/85">
                        v{normalizedAppVersion}
                      </span>
                    </div>
                    <div className="text-sm text-white/75">
                      开源、本地优先、零知识加密的 Rust 开发 · 运维 · 测试精工工作台
                    </div>
                  </div>
                </div>
                <span className="rounded-lg border border-white/15 bg-white/8 px-3 py-1.5 font-mono text-xs text-white/85">
                  Apache-2.0
                </span>
              </div>

              <p className="text-sm leading-relaxed text-slate-400">
                以单一原生客户端集成 MySQL / PostgreSQL / SQLite / Redis、SSH / SFTP / Docker / 网站部署 / SSL / 监控 / 内网穿透、
                MITM 抓包 / API 调试 / 并发压测 / 自动化套件、本地软件中心、离线工具箱与 BYOK AI 安全风控，无连接数限制、无需云端订阅。
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-4 text-xs">
                  <div className="text-sm font-bold text-slate-100">开源与隐私边界</div>
                  <ul className="list-disc space-y-1 pl-4 text-slate-400">
                    <li>开源协议：Apache-2.0（完全本地优先，零遥测）</li>
                    <li>向大模型提问时仅传递连接元信息，绝不上传密码或私钥</li>
                    <li>所有非只读建议强制经 Rust AST 与规则引擎复核确认</li>
                  </ul>
                </div>
                <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-4 text-xs">
                  <div className="text-sm font-bold text-slate-100">本地数据目录与便携模式</div>
                  <div className="break-all rounded-lg border border-slate-800 bg-canvas/70 p-2.5 font-mono text-[11px] text-slate-300">
                    {vault.dataDir}
                  </div>
                  <p className="text-slate-400">
                    在程序同级目录新建 <code className="font-mono">oxihelm-data</code> 即可启用便携模式，数据随身携带。
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {["Rust Workspace", "Tauri 2", "React 19", "SQLite", "零知识加密", "本地离线优先"].map(
                  (tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 rounded-full border border-slate-800 bg-panel px-3 py-1 text-xs font-medium text-slate-400"
                    >
                      <ShieldCheck className="h-3 w-3 text-accent" />
                      {tag}
                    </span>
                  ),
                )}
              </div>
            </div>
          )}

          {isSearching &&
            !SECTION_ITEMS.some((s) => shouldShow(s.id)) && (
              <div className="rounded-2xl border border-dashed border-slate-800 bg-surface py-12 text-center text-xs text-slate-500">
                未找到匹配「{searchQuery}」的设置项
              </div>
            )}
        </div>
      </div>

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.request}
          assessment={pendingRisk.assessment}
          onCancel={() => setPendingRisk(null)}
          onConfirm={(phrase) => void handleConfirmImport(phrase)}
        />
      )}
    </div>
  );
}
