import { useEffect, useState } from "react";
import { Bot, CheckCircle2, KeyRound, Save, ShieldCheck } from "lucide-react";
import { oxiBridge } from "../lib/bridge";
import type { AiConfigView, AiProviderKind, VaultStatus } from "../types/oxihelm";

interface SettingsWorkbenchProps {
  vault: VaultStatus;
  onNotify: (msg: string) => void;
  onAiConfigUpdated?: (cfg: AiConfigView) => void;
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
 * 系统设置工作台：BYOK AI 服务商配置（AES-256-GCM 加密存储）与本地零知识存储说明。
 */
export function SettingsWorkbench({
  vault,
  onNotify,
  onAiConfigUpdated,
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

  useEffect(() => {
    void oxiBridge.aiGetConfig().then((cfg) => {
      setProvider(cfg.provider);
      setBaseUrl(cfg.baseUrl);
      setModel(cfg.model);
      setTemperature(cfg.temperature);
      setHasKey(cfg.hasApiKey);
      setMaskedKey(cfg.apiKeyMasked ?? null);
    });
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

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <div className="rounded-2xl border border-slate-800 bg-[#161920] p-6">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#E06C3A]/15 text-[#E06C3A]">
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
                  ? "border-[#E06C3A] bg-[#E06C3A]/15 text-[#E06C3A]"
                  : "border-slate-700 bg-[#0F1115] text-slate-300 hover:border-slate-600"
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
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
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
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 flex items-center justify-between text-xs text-slate-400">
                <span className="flex items-center gap-1">
                  <KeyRound className="h-3.5 w-3.5 text-[#E06C3A]" />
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
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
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
                className="w-full rounded-lg border border-slate-700 bg-[#0F1115] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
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
              className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-4 py-2 text-xs font-medium text-white hover:bg-[#ea7d4f] disabled:opacity-50"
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

      <div className="rounded-2xl border border-slate-800 bg-[#161920] p-6 text-xs leading-relaxed text-slate-400">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-100">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          本地零知识存储与安全边界
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F1115] p-3 font-mono text-slate-300">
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
    </div>
  );
}
