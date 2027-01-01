import { Copy, Pencil, Trash2 } from "lucide-react";
import { REDIS_TYPE_BADGE } from "./helpers";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import {
  isRedisJsonKeyType,
  isRedisStreamKeyType,
  parseStreamEntries,
} from "./redisAdmin";
import type { RedisKeyDetail } from "../../types/oxihelm";
import type { RedisValueViewMode } from "./types";
import type { Dispatch, SetStateAction } from "react";

/** Redis 键详情视图：类型/格式徽标、视图切换、复制/编辑/删除、TTL 直接修改、Stream/JSON 展示。 */
export interface RedisKeyDetailViewProps {
  detail: RedisKeyDetail;
  viewMode: RedisValueViewMode;
  setViewMode: Dispatch<SetStateAction<RedisValueViewMode>>;
  readOnly: boolean;
  onCopyText: (text: string, label: string) => Promise<void>;
  onEdit: () => void;
  onDelete: () => void;
  ttlEditing: boolean;
  ttlInput: string;
  onTtlInputChange: (value: string) => void;
  ttlPermanent: boolean;
  onTtlPermanentChange: (value: boolean) => void;
  ttlBusy: boolean;
  ttlError: string | null;
  onStartTtlEdit: () => void;
  onCancelTtlEdit: () => void;
  onSubmitTtlEdit: () => void;
}

const JSON_BADGE_CLS = "bg-sky-500/15 text-sky-400 border border-sky-500/30";
const STREAM_BADGE_CLS = "bg-teal-500/15 text-teal-300 border border-teal-500/30";

export function RedisKeyDetailView({
  detail,
  viewMode,
  setViewMode,
  readOnly,
  onCopyText,
  onEdit,
  onDelete,
  ttlEditing,
  ttlInput,
  onTtlInputChange,
  ttlPermanent,
  onTtlPermanentChange,
  ttlBusy,
  ttlError,
  onStartTtlEdit,
  onCancelTtlEdit,
  onSubmitTtlEdit,
}: RedisKeyDetailViewProps) {
  const hasDecoded = detail.decodedValue !== undefined && detail.decodedValue !== null;
  const hasHex = Boolean(detail.hexDump);
  const effectiveMode: "decoded" | "text" | "hex" =
    viewMode === "decoded" && hasDecoded
      ? "decoded"
      : viewMode === "hex" && hasHex
        ? "hex"
        : "text";

  const baseFormatBadge =
    detail.valueFormat === "java_serialized"
      ? {
          label: "Java 序列化",
          cls: "bg-purple-500/15 text-purple-300 border border-purple-500/30",
        }
      : detail.valueFormat === "json"
        ? { label: "JSON", cls: JSON_BADGE_CLS }
        : detail.valueFormat === "binary"
          ? {
              label: "二进制",
              cls: "bg-amber-500/15 text-amber-400 border border-amber-500/30",
            }
          : null;
  const formatBadge =
    baseFormatBadge ??
    (isRedisStreamKeyType(detail.keyType)
      ? { label: "Stream", cls: STREAM_BADGE_CLS }
      : isRedisJsonKeyType(detail.keyType)
        ? { label: "JSON", cls: JSON_BADGE_CLS }
        : null);

  const renderDisplayText = (): string => {
    if (effectiveMode === "hex" && detail.hexDump) return detail.hexDump;
    if (effectiveMode === "decoded" && hasDecoded) {
      return typeof detail.decodedValue === "string"
        ? detail.decodedValue
        : JSON.stringify(detail.decodedValue, null, 2);
    }
    return typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2);
  };
  const displayText = renderDisplayText();

  const streamRows =
    isRedisStreamKeyType(detail.keyType) && effectiveMode === "text"
      ? parseStreamEntries(detail.value)
      : [];
  const editableType = ["string", "hash", "list", "set", "zset"].includes(
    detail.keyType.toLowerCase(),
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-surface px-3.5 py-2.5 text-xs">
        <span className="font-mono font-semibold text-slate-100">{detail.key}</span>
        <span
          className={`rounded px-1.5 py-0.5 font-mono text-2xs font-semibold uppercase ${
            REDIS_TYPE_BADGE[detail.keyType] ?? "bg-elevated text-slate-400"
          }`}
        >
          {detail.keyType}
        </span>
        {formatBadge && (
          <span className={`rounded px-1.5 py-0.5 text-2xs font-semibold ${formatBadge.cls}`}>
            {formatBadge.label}
          </span>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {(hasDecoded || hasHex) && (
            <div
              role="group"
              aria-label="Redis 键值视图切换"
              className="inline-flex rounded-lg border border-slate-800 bg-elevated/70 p-0.5 text-2xs"
            >
              {hasDecoded && (
                <button
                  type="button"
                  onClick={() => setViewMode("decoded")}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "decoded" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
                >
                  {detail.valueFormat === "json" ? "JSON 格式化" : "自动解码"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewMode("text")}
                className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "text" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
              >
                原始文本
              </button>
              {hasHex && (
                <button
                  type="button"
                  onClick={() => setViewMode("hex")}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "hex" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
                >
                  Hex
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => void onCopyText(displayText, "键值内容")}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100"
          >
            <Copy className="h-3 w-3" />
            <span>复制</span>
          </button>
          {editableType && (
            <button
              type="button"
              disabled={readOnly}
              title={readOnly ? READ_ONLY_TOOLTIP : undefined}
              onClick={onEdit}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100"
            >
              <Pencil className="h-3 w-3" />
              <span>编辑</span>
            </button>
          )}
          <button
            type="button"
            disabled={readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onClick={onDelete}
            className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-2xs text-red-400 hover:bg-red-500/20"
          >
            <Trash2 className="h-3 w-3" />
            <span>删除</span>
          </button>
          {ttlEditing ? (
            <div className="flex items-center gap-1.5" role="group" aria-label="修改 TTL">
              <input
                aria-label="TTL 秒数"
                type="number"
                min={1}
                disabled={ttlPermanent || ttlBusy}
                value={ttlInput}
                onChange={(e) => onTtlInputChange(e.target.value)}
                placeholder="秒数"
                className="w-20 rounded border border-slate-700 bg-panel px-1.5 py-0.5 font-mono text-2xs text-slate-100 outline-none focus:border-accent disabled:opacity-40"
              />
              <label className="inline-flex items-center gap-1 text-2xs text-slate-300">
                <input
                  type="checkbox"
                  aria-label="永久（不过期）"
                  checked={ttlPermanent}
                  disabled={ttlBusy}
                  onChange={(e) => onTtlPermanentChange(e.target.checked)}
                />
                <span>永久</span>
              </label>
              <button
                type="button"
                disabled={ttlBusy}
                onClick={onSubmitTtlEdit}
                className="rounded-md border border-accent/50 bg-accent-soft px-2 py-0.5 text-2xs font-medium text-accent hover:brightness-95 disabled:opacity-50"
              >
                {ttlBusy ? "保存中..." : "保存"}
              </button>
              <button
                type="button"
                disabled={ttlBusy}
                onClick={onCancelTtlEdit}
                className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
              >
                取消
              </button>
            </div>
          ) : (
            <>
              <span className="font-mono text-2xs text-slate-500">
                TTL：{detail.ttlSecs === -1 ? "永不过期" : `${detail.ttlSecs} s`}
              </span>
              <button
                type="button"
                disabled={readOnly}
                title={
                  readOnly ? READ_ONLY_TOOLTIP : "直接修改键的过期时间（EXPIRE / PERSIST）"
                }
                onClick={onStartTtlEdit}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                改 TTL
              </button>
            </>
          )}
        </div>
      </div>
      {ttlError && (
        <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-2xs text-red-300">
          {ttlError}
        </div>
      )}
      {streamRows.length > 0 ? (
        <div className="max-h-[420px] overflow-auto rounded-xl border border-slate-800 bg-panel">
          <table className="w-full text-left font-mono text-xs">
            <thead className="sticky top-0 bg-elevated/90 text-2xs text-slate-300">
              <tr>
                <th className="px-3 py-1.5">Entry ID</th>
                <th className="px-3 py-1.5">Fields</th>
              </tr>
            </thead>
            <tbody>
              {streamRows.map((row) => (
                <tr key={row.id} className="border-t border-slate-800/70 align-top">
                  <td className="whitespace-nowrap px-3 py-1.5 text-sky-300">{row.id}</td>
                  <td className="px-3 py-1.5 text-slate-200">
                    {row.fields.map(([field, value]) => (
                      <div key={field} className="break-all">
                        <span className="text-slate-400">{field}:</span> {value}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="overflow-auto rounded-xl border border-slate-800 bg-panel p-4 font-mono text-xs leading-relaxed text-slate-100">
          {displayText}
        </pre>
      )}
    </div>
  );
}
