import { useEffect, useState } from "react";
import { Braces, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { ModalBackdrop } from "./ModalBackdrop";
import type { RedisKeyDetail } from "../types/oxihelm";

export type EditableRedisKeyType = "string" | "hash" | "list" | "set" | "zset";

export interface RedisKeyEditorSubmitPayload {
  key: string;
  keyType: EditableRedisKeyType;
  value: unknown;
  ttlSecs: number | null;
  preserveTtl: boolean;
}

interface RedisKeyEditorModalProps {
  mode: "create" | "edit";
  dbIndex: number;
  initialDetail?: RedisKeyDetail | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: RedisKeyEditorSubmitPayload) => void;
}

interface HashRow {
  field: string;
  value: string;
}

interface ZSetRow {
  member: string;
  score: string;
}

const KEY_TYPES: { id: EditableRedisKeyType; label: string }[] = [
  { id: "string", label: "STRING" },
  { id: "hash", label: "HASH" },
  { id: "list", label: "LIST" },
  { id: "set", label: "SET" },
  { id: "zset", label: "ZSET" },
];

function parseInitialString(detail?: RedisKeyDetail | null): string {
  if (!detail) return "";
  if (typeof detail.value === "string") return detail.value;
  if (detail.value === null || detail.value === undefined) return "";
  try {
    return JSON.stringify(detail.value, null, 2);
  } catch {
    return String(detail.value);
  }
}

function parseInitialHash(detail?: RedisKeyDetail | null): HashRow[] {
  if (!detail || !detail.value || typeof detail.value !== "object" || Array.isArray(detail.value)) {
    return [{ field: "", value: "" }];
  }
  const entries = Object.entries(detail.value as Record<string, unknown>);
  if (entries.length === 0) return [{ field: "", value: "" }];
  return entries.map(([field, val]) => ({
    field,
    value: typeof val === "string" ? val : JSON.stringify(val ?? ""),
  }));
}

function parseInitialArray(detail?: RedisKeyDetail | null): string[] {
  if (!detail || !Array.isArray(detail.value) || detail.value.length === 0) {
    return [""];
  }
  return detail.value.map((item) =>
    typeof item === "string" ? item : JSON.stringify(item ?? ""),
  );
}

function parseInitialZSet(detail?: RedisKeyDetail | null): ZSetRow[] {
  if (!detail || !Array.isArray(detail.value) || detail.value.length === 0) {
    return [{ member: "", score: "0" }];
  }
  const rows: ZSetRow[] = [];
  for (const item of detail.value) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      rows.push({
        member: String(obj.member ?? ""),
        score: String(obj.score ?? "0"),
      });
    }
  }
  return rows.length > 0 ? rows : [{ member: "", score: "0" }];
}

/**
 * Redis 键值图形化新增 / 编辑弹窗：
 * - 支持 String / Hash / List / Set / ZSet 五大常用数据结构；
 * - 编辑模式默认勾选「保留原 TTL」，亦可随时改为指定秒数或永不过期（PERSIST）。
 */
export function RedisKeyEditorModal({
  mode,
  dbIndex,
  initialDetail,
  submitting,
  error,
  onClose,
  onSubmit,
}: RedisKeyEditorModalProps) {
  const initType: EditableRedisKeyType =
    mode === "edit" &&
    initialDetail &&
    KEY_TYPES.some((t) => t.id === initialDetail.keyType.toLowerCase())
      ? (initialDetail.keyType.toLowerCase() as EditableRedisKeyType)
      : "string";

  const [keyName, setKeyName] = useState(mode === "edit" ? (initialDetail?.key ?? "") : "");
  const [keyType, setKeyType] = useState<EditableRedisKeyType>(initType);
  const [ttlMode, setTtlMode] = useState<"keep" | "persist" | "custom">(
    mode === "edit" ? "keep" : "persist",
  );
  const [customTtl, setCustomTtl] = useState(
    initialDetail && initialDetail.ttlSecs > 0 ? String(initialDetail.ttlSecs) : "3600",
  );

  const [stringVal, setStringVal] = useState(() => parseInitialString(initialDetail));
  const [hashRows, setHashRows] = useState<HashRow[]>(() => parseInitialHash(initialDetail));
  const [listItems, setListItems] = useState<string[]>(() => parseInitialArray(initialDetail));
  const [zsetRows, setZsetRows] = useState<ZSetRow[]>(() => parseInitialZSet(initialDetail));
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setLocalError(null);
  }, [keyType, keyName, ttlMode]);

  const handleFormatStringJson = () => {
    try {
      const parsed = JSON.parse(stringVal);
      setStringVal(JSON.stringify(parsed, null, 2));
      setLocalError(null);
    } catch (e) {
      setLocalError(`当前内容不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleSave = () => {
    const cleanKey = keyName.trim();
    if (!cleanKey) {
      setLocalError("键名不能为空");
      return;
    }

    let ttlSecs: number | null = null;
    let preserveTtl = false;
    if (ttlMode === "keep") {
      ttlSecs = null;
      preserveTtl = true;
    } else if (ttlMode === "persist") {
      ttlSecs = -1;
      preserveTtl = false;
    } else {
      const parsedTtl = Number(customTtl.trim());
      if (!Number.isInteger(parsedTtl) || parsedTtl <= 0) {
        setLocalError("TTL 必须为大于 0 的整数秒");
        return;
      }
      ttlSecs = parsedTtl;
      preserveTtl = false;
    }

    let payloadValue: unknown;
    if (keyType === "string") {
      payloadValue = stringVal;
    } else if (keyType === "hash") {
      const obj: Record<string, string> = {};
      for (const row of hashRows) {
        const f = row.field.trim();
        if (f) obj[f] = row.value;
      }
      if (Object.keys(obj).length === 0) {
        setLocalError("Hash 至少需要填写一个有效字段");
        return;
      }
      payloadValue = obj;
    } else if (keyType === "list" || keyType === "set") {
      const cleaned = listItems.filter((s) => s.length > 0);
      if (cleaned.length === 0) {
        setLocalError(`${keyType.toUpperCase()} 至少需要填写一个非空成员`);
        return;
      }
      payloadValue = cleaned;
    } else {
      const rows: { member: string; score: number }[] = [];
      for (const row of zsetRows) {
        const m = row.member.trim();
        if (!m) continue;
        const sc = Number(row.score.trim());
        if (!Number.isFinite(sc)) {
          setLocalError(`成员 "${m}" 的分值（score）不是有效数字`);
          return;
        }
        rows.push({ member: m, score: sc });
      }
      if (rows.length === 0) {
        setLocalError("ZSet 至少需要填写一个有效成员");
        return;
      }
      payloadValue = rows;
    }

    setLocalError(null);
    onSubmit({
      key: cleanKey,
      keyType,
      value: payloadValue,
      ttlSecs,
      preserveTtl,
    });
  };

  const displayError = localError || error;

  return (
    <ModalBackdrop
      onClose={() => !submitting && onClose()}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "create" ? "新增 Redis 键" : "编辑 Redis 键"}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[84vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent">
              {mode === "create" ? <Plus className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
            </span>
            <div>
              <h3 className="text-sm font-bold text-slate-100">
                {mode === "create" ? "新增 Redis 键" : "编辑 Redis 键"}
              </h3>
              <p className="font-mono text-[11px] text-slate-500">目标逻辑库：db{dbIndex}</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭 Redis 键编辑弹窗"
            disabled={submitting}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* 键名与类型 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block font-medium text-slate-300">键名（Key）</label>
              <input
                type="text"
                aria-label="Redis 键名"
                disabled={mode === "edit"}
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="例如：sys_config:site_title"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent disabled:opacity-65"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-300">类型</label>
              <select
                aria-label="Redis 键类型"
                disabled={mode === "edit"}
                value={keyType}
                onChange={(e) => setKeyType(e.target.value as EditableRedisKeyType)}
                className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent disabled:opacity-65"
              >
                {KEY_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* TTL 策略 */}
          <div className="rounded-xl border border-slate-800 bg-panel/70 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-slate-300">过期时间（TTL）</span>
              {mode === "edit" && initialDetail && (
                <span className="font-mono text-[11px] text-slate-500">
                  当前：{initialDetail.ttlSecs < 0 ? "永不过期" : `${initialDetail.ttlSecs} 秒`}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {mode === "edit" && (
                <button
                  type="button"
                  onClick={() => setTtlMode("keep")}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                    ttlMode === "keep"
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-slate-700 bg-surface text-slate-400 hover:text-slate-100"
                  }`}
                >
                  保留原 TTL
                </button>
              )}
              <button
                type="button"
                onClick={() => setTtlMode("persist")}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  ttlMode === "persist"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-slate-700 bg-surface text-slate-400 hover:text-slate-100"
                }`}
              >
                永不过期
              </button>
              <button
                type="button"
                onClick={() => setTtlMode("custom")}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  ttlMode === "custom"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-slate-700 bg-surface text-slate-400 hover:text-slate-100"
                }`}
              >
                指定秒数
              </button>
              {ttlMode === "custom" && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    aria-label="TTL 秒数"
                    value={customTtl}
                    onChange={(e) => setCustomTtl(e.target.value)}
                    className="w-24 rounded-lg border border-slate-700 bg-surface px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <span className="text-slate-500">秒</span>
                </div>
              )}
            </div>
          </div>

          {/* 按类型的键值编辑区域 */}
          {keyType === "string" && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="font-medium text-slate-300">值内容（String）</label>
                <button
                  type="button"
                  onClick={handleFormatStringJson}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-[11px] text-slate-300 hover:bg-elevated"
                >
                  <Braces className="h-3 w-3" />
                  <span>格式化 JSON</span>
                </button>
              </div>
              <textarea
                rows={7}
                aria-label="Redis String 值"
                value={stringVal}
                onChange={(e) => setStringVal(e.target.value)}
                placeholder="输入字符串或 JSON 内容..."
                className="w-full resize-y rounded-xl border border-slate-700 bg-panel p-3 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-accent"
              />
            </div>
          )}

          {keyType === "hash" && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-slate-300">Hash 字段列表</span>
                <button
                  type="button"
                  onClick={() => setHashRows((prev) => [...prev, { field: "", value: "" }])}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] text-slate-300 hover:bg-elevated"
                >
                  <Plus className="h-3 w-3" />
                  <span>添加字段</span>
                </button>
              </div>
              {hashRows.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.field}
                    onChange={(e) =>
                      setHashRows((prev) =>
                        prev.map((r, i) => (i === idx ? { ...r, field: e.target.value } : r)),
                      )
                    }
                    placeholder="Field"
                    className="w-40 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      setHashRows((prev) =>
                        prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                      )
                    }
                    placeholder="Value"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    aria-label="删除字段"
                    onClick={() =>
                      setHashRows((prev) =>
                        prev.length <= 1 ? [{ field: "", value: "" }] : prev.filter((_, i) => i !== idx),
                      )
                    }
                    className="rounded p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {(keyType === "list" || keyType === "set") && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-slate-300">
                  {keyType === "list" ? "List 元素列表" : "Set 成员列表"}
                </span>
                <button
                  type="button"
                  onClick={() => setListItems((prev) => [...prev, ""])}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] text-slate-300 hover:bg-elevated"
                >
                  <Plus className="h-3 w-3" />
                  <span>添加项</span>
                </button>
              </div>
              {listItems.map((item, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <span className="w-6 text-center font-mono text-[10px] text-slate-500">
                    {idx}
                  </span>
                  <input
                    type="text"
                    value={item}
                    onChange={(e) =>
                      setListItems((prev) =>
                        prev.map((v, i) => (i === idx ? e.target.value : v)),
                      )
                    }
                    placeholder="成员值"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    aria-label="删除项"
                    onClick={() =>
                      setListItems((prev) =>
                        prev.length <= 1 ? [""] : prev.filter((_, i) => i !== idx),
                      )
                    }
                    className="rounded p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {keyType === "zset" && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-slate-300">ZSet 成员与分值</span>
                <button
                  type="button"
                  onClick={() => setZsetRows((prev) => [...prev, { member: "", score: "0" }])}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] text-slate-300 hover:bg-elevated"
                >
                  <Plus className="h-3 w-3" />
                  <span>添加成员</span>
                </button>
              </div>
              {zsetRows.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.member}
                    onChange={(e) =>
                      setZsetRows((prev) =>
                        prev.map((r, i) => (i === idx ? { ...r, member: e.target.value } : r)),
                      )
                    }
                    placeholder="Member"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <input
                    type="number"
                    step="any"
                    value={row.score}
                    onChange={(e) =>
                      setZsetRows((prev) =>
                        prev.map((r, i) => (i === idx ? { ...r, score: e.target.value } : r)),
                      )
                    }
                    placeholder="Score"
                    className="w-28 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    aria-label="删除成员"
                    onClick={() =>
                      setZsetRows((prev) =>
                        prev.length <= 1 ? [{ member: "", score: "0" }] : prev.filter((_, i) => i !== idx),
                      )
                    }
                    className="rounded p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {displayError && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {displayError}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-slate-800 bg-elevated/30 px-5 py-3">
          <span className="text-[11px] text-slate-500">写入操作将经 Rust 服务端安全风控复核</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              {submitting && <RefreshCw className="h-3.5 w-3.5 animate-spin" />}
              <span>{mode === "create" ? "确认新增" : "保存修改"}</span>
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
