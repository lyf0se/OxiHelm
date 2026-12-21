import { useEffect, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Copy,
  Download,
  History,
  KeyRound,
  Lock,
  Palette,
  RefreshCw,
  Save,
  ShieldCheck,
  Terminal,
  Upload,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import { APP_THEMES, type ThemeId } from "../lib/theme";
import type {
  AiConfigView,
  AiProviderKind,
  AuditLogEntry,
  McpClientConfigInfo,
  RiskAssessInput,
  RiskAssessment,
  VaultImportMode,
  VaultStatus,
} from "../types/oxihelm";

interface SettingsWorkbenchProps {
  vault: VaultStatus;
  onNotify: (msg: string) => void;
  onAiConfigUpdated?: (cfg: AiConfigView) => void;
  onVaultRestored?: () => void;
  autoLockMinutes?: number;
  onChangeAutoLockMinutes?: (minutes: number) => void;
  themeId?: ThemeId;
  onChangeTheme?: (id: ThemeId) => void;
}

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
    label: "自定义兼容接口",
    baseUrl: "",
    model: "",
    needsKey: true,
  },
];

/**
 * 系统设置工作台：BYOK AI 服务商配置、E2EE `.oxhvault` 备份恢复与内置 MCP Server 接入配置。
 */
export function SettingsWorkbench({
  vault,
  onNotify,
  onAiConfigUpdated,
  onVaultRestored,
  autoLockMinutes = 15,
  onChangeAutoLockMinutes,
  themeId = "clean-light",
  onChangeTheme,
}: SettingsWorkbenchProps) {
  const [provider, setProvider] = useState<AiProviderKind>("deepseek");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com/v1");
  const [model, setModel] = useState("deepseek-chat");
  const [temperature, setTemperature] = useState(0.2);
  const [apiKeyInput, setApiKeyInput] = useState("");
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
      // 兼容 jsdom 测试环境：仅在支持 createObjectURL 时触发浏览器文件下载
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

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      {/* 界面外观与多主题配色切换 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/15 text-accent">
            <Palette className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              界面外观与主题配色
            </h2>
            <p className="text-xs text-slate-400">
              默认启用高对比「清爽浅色」主题，切换时同步更新 xterm.js 终端与原生窗口标题栏配色
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {APP_THEMES.map((t) => {
            const active = t.id === themeId;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeTheme?.(t.id)}
                className={`flex flex-col gap-2 rounded-xl border p-3.5 text-left transition ${
                  active
                    ? "border-accent bg-accent/10"
                    : "border-slate-800 bg-canvas hover:border-slate-700"
                }`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                    <span>{t.name}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-normal text-slate-400">
                      {t.mode === "light" ? "浅色" : "深色"}
                    </span>
                  </span>
                  {active ? (
                    <span className="text-[11px] font-medium text-accent">当前使用</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {t.previewColors.map((hex, i) => (
                    <span
                      key={i}
                      className="h-5 flex-1 rounded-md border border-slate-500/30"
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">{t.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      <div className="rounded-2xl border border-slate-800 bg-surface p-6">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/15 text-accent">
            <Bot className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              BYOK AI 助手配置（自带 Key · 零中转隐私）
            </h2>
            <p className="text-xs text-slate-400">
              直连你配置的 OpenAI 兼容接口或本地 Ollama；API Key 经 AES-256-GCM 加密保存在本机
            </p>
          </div>
        </div>

        <div className="mb-4 flex flex-wrap gap-2">
          {PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.kind}
              type="button"
              onClick={() => handleSelectPreset(preset.kind)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                provider === preset.kind
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-slate-700 bg-canvas text-slate-300 hover:border-slate-600"
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-slate-400">接口 Base URL *</label>
              <input
                type="text"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.deepseek.com/v1"
                className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">模型名称 *</label>
              <input
                type="text"
                required
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="deepseek-chat"
                className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 flex items-center justify-between text-xs text-slate-400">
                <span className="flex items-center gap-1">
                  <KeyRound className="h-3.5 w-3.5 text-accent" />
                  API Key（{provider === "ollama" ? "本地模型可留空" : "加密存储"}）
                </span>
                {hasKey && maskedKey && (
                  <span className="font-mono text-[10px] text-emerald-400">
                    已加密保存：{maskedKey}
                  </span>
                )}
              </label>
              <input
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  provider === "ollama"
                    ? "本地 Ollama 无需填写"
                    : hasKey
                      ? "留空则保留当前已加密 Key 不变"
                      : "粘贴你的 API Key，绝不以明文落盘"
                }
                className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                温度 Temperature ({temperature})
              </label>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}
          {statusMsg && (
            <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              {statusMsg}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="submit"
              disabled={saving}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? "加密保存中..." : "保存配置"}
            </button>
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTest()}
              className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              {testing ? "测试连接中..." : "测试已保存配置"}
            </button>
          </div>
        </form>
      </div>

      {/* E2EE 加密保险库备份与恢复（.oxhvault） */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-6 space-y-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              E2EE 加密保险库备份与恢复（.oxhvault）
            </h2>
            <p className="text-xs text-slate-400">
              使用独立口令经 Argon2id + AES-256-GCM 端到端加密导出连接、HTTP 集合、AI 配置与 2FA 密钥；恢复时自动用本机主密钥重新加密
            </p>
          </div>
        </div>

        {/* 导出区 */}
        <div className="rounded-xl border border-slate-800 bg-canvas p-4 space-y-3">
          <div className="text-xs font-medium text-slate-200">导出加密备份文件</div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="password"
              value={exportPassword}
              onChange={(e) => setExportPassword(e.target.value)}
              placeholder="设置独立备份加密口令（至少 8 位）"
              className="flex-1 rounded-lg border border-slate-700 bg-surface px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-emerald-500"
            />
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExportVault()}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {exporting ? "加密打包中..." : "导出加密备份"}
            </button>
          </div>
        </div>

        {/* 导入恢复区 */}
        <div className="rounded-xl border border-slate-800 bg-canvas p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-200">从 .oxhvault 文件恢复</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setImportMode("merge")}
                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                  importMode === "merge"
                    ? "border-amber-500/60 bg-amber-500/15 text-amber-300"
                    : "border-slate-700 text-slate-400 hover:border-slate-600"
                }`}
              >
                合并导入 (Merge)
              </button>
              <button
                type="button"
                onClick={() => setImportMode("replace")}
                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                  importMode === "replace"
                    ? "border-red-500/60 bg-red-500/15 text-red-300"
                    : "border-slate-700 text-slate-400 hover:border-slate-600"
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
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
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
            className="w-full rounded-lg border border-slate-700 bg-surface px-3 py-2 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
          />

          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="password"
              value={importPassword}
              onChange={(e) => setImportPassword(e.target.value)}
              placeholder="输入备份解密口令"
              className="flex-1 rounded-lg border border-slate-700 bg-surface px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={importing}
              onClick={() => void handleRequestImport()}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium text-white disabled:opacity-50 ${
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
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {backupError}
          </div>
        )}
        {backupNotice && (
          <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{backupNotice}</span>
          </div>
        )}
      </div>

      {/* 内置本地 MCP Server 接入配置 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <Terminal className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-100">
                内置本地 MCP Server（对接 Claude / Cursor / Antigravity）
              </h2>
              <p className="text-xs text-slate-400">
                通过 stdio 协议直连本机内核，默认运行于只读安全模式（除非显式附加 <code className="font-mono text-slate-300">--allow-write</code>）
              </p>
            </div>
          </div>
          {mcpInfo && (
            <button
              type="button"
              onClick={() => void handleCopyMcpConfig()}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 MCP 配置
            </button>
          )}
        </div>

        {mcpInfo ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <span className="rounded border border-slate-700 bg-canvas px-2 py-0.5 font-mono text-slate-200">
                二进制：{mcpInfo.binaryName}
              </span>
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                {mcpInfo.defaultReadOnly ? "默认只读安全模式" : "读写模式"}
              </span>
              <span>已注册 {mcpInfo.tools.length} 个工具 · 3 个只读资源</span>
            </div>

            <pre className="overflow-auto rounded-xl border border-slate-800 bg-code p-3.5 font-mono text-[11px] leading-relaxed text-slate-200">
              {mcpInfo.configJson}
            </pre>

            <div className="flex flex-wrap gap-1.5">
              {mcpInfo.tools.map((tool) => (
                <span
                  key={tool.name}
                  title={tool.description}
                  className={`rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                    tool.readOnly
                      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300"
                      : "border-amber-500/25 bg-amber-500/10 text-amber-300"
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

      {/* 主密码管理与闲置自动锁定 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
              <Lock className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-100">
                主密码管理与闲置自动锁定
              </h2>
              <p className="text-xs text-slate-400">
                修改主密码时在 SQLite 事务内原子重加密全部凭证与密钥；无操作超时自动擦除内存密钥
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-300">
            <span>闲置自动锁定</span>
            <select
              aria-label="闲置自动锁定"
              value={autoLockMinutes}
              onChange={(e) => onChangeAutoLockMinutes?.(Number(e.target.value))}
              className="rounded-lg border border-slate-700 bg-canvas px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-amber-500"
            >
              <option value={0}>关闭自动锁定</option>
              <option value={5}>5 分钟</option>
              <option value={15}>15 分钟</option>
              <option value={30}>30 分钟</option>
            </select>
          </div>
        </div>

        <form onSubmit={(e) => void handleChangeMasterPassword(e)} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <input
            type="password"
            required
            value={oldPwd}
            onChange={(e) => setOldPwd(e.target.value)}
            placeholder="输入当前主密码"
            className="rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
          />
          <input
            type="password"
            required
            value={newPwd}
            onChange={(e) => setNewPwd(e.target.value)}
            placeholder="输入新主密码（至少 6 位）"
            className="rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
          />
          <input
            type="password"
            required
            value={confirmNewPwd}
            onChange={(e) => setConfirmNewPwd(e.target.value)}
            placeholder="再次输入新主密码"
            className="rounded-lg border border-slate-700 bg-canvas px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
          />
          <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
            <button
              type="submit"
              disabled={changingPwd}
              className="flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {changingPwd ? "事务重加密中..." : "修改主密码"}
            </button>
            {pwdError && <span className="text-xs text-red-300">{pwdError}</span>}
            {pwdNotice && <span className="text-xs text-emerald-300">{pwdNotice}</span>}
          </div>
        </form>
      </div>

      {/* 本地安全审计日志 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-purple-500/15 text-purple-300">
              <History className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-100">本地安全审计日志</h2>
              <p className="text-xs text-slate-400">
                自动记录最近 500 条 L1/L2 放行与拦截事件（已脱敏 Bearer/Token/Password，仅解锁态可见）
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={loadingAudit}
            onClick={() => void loadAuditLogs()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingAudit ? "animate-spin" : ""}`} />
            刷新审计日志
          </button>
        </div>

        {auditLogs.length === 0 ? (
          <div className="rounded-lg border border-slate-800 bg-canvas px-4 py-6 text-center text-xs text-slate-500">
            暂无 L1/L2 风控审计记录
          </div>
        ) : (
          <div className="max-h-72 overflow-auto rounded-xl border border-slate-800">
            <table className="w-full text-left text-[11px]">
              <thead className="sticky top-0 bg-canvas text-slate-400">
                <tr>
                  <th className="px-3 py-2 font-medium">时间</th>
                  <th className="px-3 py-2 font-medium">等级 / 结果</th>
                  <th className="px-3 py-2 font-medium">领域 / 目标</th>
                  <th className="px-3 py-2 font-medium">脱敏摘要</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-slate-300">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-800/40">
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-400">
                      {new Date(log.timestamp).toLocaleString()}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <span
                        className={`mr-1.5 rounded border px-1.5 py-0.5 text-[10px] ${
                          log.riskLevel === "l2_destructive"
                            ? "border-red-500/40 bg-red-500/15 text-red-300"
                            : "border-amber-500/40 bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {log.riskLevel === "l2_destructive" ? "L2 高危" : "L1 变更"}
                      </span>
                      <span
                        className={log.allowed ? "text-emerald-400" : "text-red-400"}
                      >
                        {log.allowed ? "放行" : "拦截"}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono">
                      <span className="uppercase text-slate-400">{log.domain}</span> · {log.target}
                    </td>
                    <td className="px-3 py-2 font-mono text-slate-200" title={log.message}>
                      {log.commandPreview}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-slate-800 bg-surface p-6 text-xs leading-relaxed text-slate-400">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-100">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          本地零知识存储与安全边界
        </div>
        <div className="rounded-lg border border-slate-800 bg-canvas p-3 font-mono text-slate-300">
          {vault.dataDir}
        </div>
        <ul className="mt-3 list-disc space-y-1 pl-4 text-slate-400">
          <li>向大模型发起对话时，仅附带连接名称、类型、地址与环境级别，绝不上传密码、SSH 私钥或 Token。</li>
          <li>AI 给出的所有 SQL / Shell / Redis 建议均须经过 Rust 本地风控评级与二次确认弹窗后才能执行。</li>
          <li>
            在程序同级目录新建 <code className="font-mono text-slate-200">oxihelm-data</code>{" "}
            文件夹即可启用便携模式，数据随身携带。
          </li>
        </ul>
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
