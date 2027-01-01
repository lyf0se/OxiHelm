import { useEffect, useState } from "react";
import type { DesktopSettings } from "../../types/oxihelm";

/** 读写超时上限（秒）：24 小时，与后端 `MAX_TIMEOUT_MS` 对齐。 */
export const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
/** 只读查询默认超时（秒）：60 秒后向服务端发送取消请求。 */
export const DEFAULT_READ_TIMEOUT_MS = 60_000;
/** 写操作默认超时（毫秒）：0 表示不设限。 */
export const DEFAULT_WRITE_TIMEOUT_MS = 0;

/** 将毫秒转换为输入框展示的秒文本（0 表示不设限）。 */
export function formatTimeoutSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
}

/** 解析并校验秒输入：非法/越界返回错误文案，合法返回毫秒。 */
export function parseTimeoutSeconds(
  raw: string,
  label: string,
): { ok: true; ms: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, error: `${label}不能为空（0 表示不设限）` };
  }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: `${label}必须为非负数字（秒）` };
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds > MAX_TIMEOUT_SECONDS) {
    return { ok: false, error: `${label}不能超过 ${MAX_TIMEOUT_SECONDS} 秒（24 小时）` };
  }
  const ms = Math.round(seconds * 1000);
  if (seconds > 0 && ms === 0) {
    return { ok: false, error: `${label}不能小于 0.001 秒（1 毫秒）` };
  }
  return { ok: true, ms };
}

export interface QueryTimeoutSectionProps {
  settings: DesktopSettings;
  saving: boolean;
  /** 保存失败时由父组件透传的错误文案（如磁盘写入失败）。 */
  error?: string | null;
  onSave: (patch: Partial<DesktopSettings>, successMsg: string) => Promise<void> | void;
}

/**
 * 设置 -> 数据库：语句超时策略（只读取消 / 写操作停止等待 / DDL 不限时），持久化到桌面设置并即时应用到内核。
 */
export function QueryTimeoutSection({ settings, saving, error: saveError, onSave }: QueryTimeoutSectionProps) {
  const savedReadMs = settings.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const savedWriteMs = settings.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const [readDraft, setReadDraft] = useState(() => formatTimeoutSeconds(savedReadMs));
  const [writeDraft, setWriteDraft] = useState(() => formatTimeoutSeconds(savedWriteMs));
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setReadDraft(formatTimeoutSeconds(savedReadMs));
    setWriteDraft(formatTimeoutSeconds(savedWriteMs));
  }, [savedReadMs, savedWriteMs]);

  const dirty =
    readDraft !== formatTimeoutSeconds(savedReadMs) ||
    writeDraft !== formatTimeoutSeconds(savedWriteMs);

  const handleSave = () => {
    const read = parseTimeoutSeconds(readDraft, "只读查询超时");
    if (!read.ok) {
      setValidationError(read.error);
      return;
    }
    const write = parseTimeoutSeconds(writeDraft, "写操作超时");
    if (!write.ok) {
      setValidationError(write.error);
      return;
    }
    setValidationError(null);
    void onSave(
      { readTimeoutMs: read.ms, writeTimeoutMs: write.ms },
      "查询超时策略已保存并生效",
    );
  };

  const inputClass =
    "w-28 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-right font-mono text-sm tabular-nums text-slate-100 outline-none focus:border-accent disabled:opacity-50";

  return (
    <div className="space-y-2.5">
      <div className="text-sm font-bold text-slate-100">语句超时</div>
      <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <div>
            <div className="text-sm font-semibold text-slate-100">只读查询超时（秒）</div>
            <p className="mt-0.5 text-ui-sm text-slate-400">
              默认 60 秒；超时后向服务端发送取消请求并停止等待，0 表示不设限。
            </p>
          </div>
          <input
            aria-label="只读查询超时（秒）"
            type="text"
            inputMode="decimal"
            value={readDraft}
            disabled={saving}
            onChange={(e) => setReadDraft(e.target.value)}
            className={inputClass}
          />
        </div>
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <div>
            <div className="text-sm font-semibold text-slate-100">写操作超时（秒）</div>
            <p className="mt-0.5 text-ui-sm text-slate-400">
              默认 0（不设限）；设限后超时仅停止等待、不取消服务端执行，目标库可能继续完成，请核对最终状态。DDL 始终不限时。
            </p>
          </div>
          <input
            aria-label="写操作超时（秒）"
            type="text"
            inputMode="decimal"
            value={writeDraft}
            disabled={saving}
            onChange={(e) => setWriteDraft(e.target.value)}
            className={inputClass}
          />
        </div>
      </div>
      {(validationError ?? saveError) && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-400"
        >
          {validationError ?? saveError}
        </div>
      )}
      <div className="flex items-center justify-between gap-3 px-1">
        <p className="text-xs leading-relaxed text-slate-500">
          此处设置仅作用于桌面端并保存到本地桌面设置；oxh 与 oxihelm-mcp 不读取该文件，请分别通过 --read-timeout-ms / --write-timeout-ms 或环境变量 OXIHELM_READ_TIMEOUT_MS / OXIHELM_WRITE_TIMEOUT_MS 配置同一策略。
        </p>
        <button
          type="button"
          disabled={saving || !dirty}
          onClick={handleSave}
          className="shrink-0 rounded-lg border border-slate-700 bg-elevated/60 px-3.5 py-1.5 text-sm font-medium text-slate-100 transition hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-45"
        >
          {saving ? "保存中..." : "保存超时设置"}
        </button>
      </div>
    </div>
  );
}
