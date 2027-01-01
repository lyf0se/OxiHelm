import type { RedisKeyDetail, RedisKeyEntry } from "../../types/oxihelm";
import type { RedisSlowlogEntry } from "../../types/redisAdmin";

/** Redis 光标分页单页请求键数（与后端 `MAX_SCAN_LIMIT` 对齐）。 */
export const REDIS_CURSOR_PAGE_SIZE = 200;
/** 风控伪命令中最多展示的键数量（与后端预览口径一致）。 */
export const MAX_RISK_PREVIEW_KEYS = 20;

/** 合并分页扫描结果：按 key 去重并保持已有顺序，新键追加在后。 */
export function mergeRedisKeyPages(
  existing: RedisKeyEntry[],
  incoming: RedisKeyEntry[],
): RedisKeyEntry[] {
  const seen = new Set(existing.map((entry) => entry.key));
  const merged = [...existing];
  for (const entry of incoming) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    merged.push(entry);
  }
  return merged;
}

/** 构造批量删除键的风控伪命令（`DEL k1 k2 ...`，最多预览 20 个键）。 */
export function buildBatchDeleteRiskCommand(keys: string[]): string {
  const cleaned = keys.map((key) => key.trim()).filter((key) => key.length > 0);
  return `DEL ${cleaned.slice(0, MAX_RISK_PREVIEW_KEYS).join(" ")}`;
}

/** 解析 TTL 编辑输入：永久 → `null`（PERSIST）；否则必须为正整数秒。 */
export function parseTtlInput(
  input: string,
  permanent: boolean,
): { ok: true; expireSecs: number | null } | { ok: false; error: string } {
  if (permanent) return { ok: true, expireSecs: null };
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: "请输入正整数秒，或勾选「永久」" };
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: "TTL 必须为正整数秒（或勾选永久）" };
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    return { ok: false, error: "TTL 必须为正整数秒（或勾选永久）" };
  }
  return { ok: true, expireSecs: seconds };
}

/** 打开 TTL 编辑器时的初始草稿（从当前键详情推导）。 */
export function initialTtlDraft(detail: Pick<RedisKeyDetail, "ttlSecs">): {
  input: string;
  permanent: boolean;
} {
  if (detail.ttlSecs === -1) return { input: "", permanent: true };
  if (detail.ttlSecs > 0) return { input: String(detail.ttlSecs), permanent: false };
  return { input: "", permanent: false };
}

/** 格式化慢日志时间戳（Unix 秒 → 可读 UTC 时间）。 */
export function formatSlowlogTimestamp(timestampSecs: number): string {
  if (!Number.isFinite(timestampSecs) || timestampSecs <= 0) return "-";
  const date = new Date(timestampSecs * 1000);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** 格式化慢日志耗时（微秒 → μs / ms）。 */
export function formatSlowlogDuration(micros: number): string {
  if (!Number.isFinite(micros) || micros < 0) return "-";
  if (micros < 1000) return `${Math.round(micros)} μs`;
  return `${(micros / 1000).toFixed(2)} ms`;
}

/** 生成慢日志命令摘要（过长参数截断，避免撑破表格）。 */
export function describeSlowlogCommand(args: string[], maxLen = 160): string {
  const text = args
    .map((arg) => (arg.length > 80 ? `${arg.slice(0, 80)}…` : arg))
    .join(" ");
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

/** 将后端 `redis_slowlog` 返回的 JSON 数组规范化为强类型条目（忽略畸形项）。 */
export function normalizeSlowlogEntries(raw: unknown): RedisSlowlogEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: RedisSlowlogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const toNumber = (value: unknown): number => {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    entries.push({
      id: toNumber(obj.id),
      timestamp: toNumber(obj.timestamp),
      durationMicros: toNumber(obj.durationMicros),
      command: Array.isArray(obj.command) ? obj.command.map((arg) => String(arg)) : [],
      clientAddr: typeof obj.clientAddr === "string" ? obj.clientAddr : "",
      clientName: typeof obj.clientName === "string" ? obj.clientName : "",
    });
  }
  return entries;
}

/** 判断是否为 RedisJSON 模块类型。 */
export function isRedisJsonKeyType(keyType: string): boolean {
  return ["rejson-rl", "rejson", "json"].includes(keyType.trim().toLowerCase());
}

/** 判断是否为 Redis Stream 类型。 */
export function isRedisStreamKeyType(keyType: string): boolean {
  return keyType.trim().toLowerCase() === "stream";
}

export interface RedisStreamEntryRow {
  id: string;
  fields: Array<[string, string]>;
}

function streamFieldValueText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

/**
 * 解析 stream 详情值 `[{ id, fields }]` 为可渲染行（畸形项忽略）。
 *
 * `fields` 同时兼容两种形态：
 * - 新契约：有序 `[name, value]` 对数组（保留重复字段名的全部条目，后端二进制值转为 `<binary N bytes: hex>`）；
 * - 旧契约：`{ name: value }` 对象（历史数据/测试夹具）。
 */
export function parseStreamEntries(value: unknown): RedisStreamEntryRow[] {
  if (!Array.isArray(value)) return [];
  const rows: RedisStreamEntryRow[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : String(obj.id ?? "");
    let fields: Array<[string, string]> = [];
    if (Array.isArray(obj.fields)) {
      fields = obj.fields
        .filter((pair): pair is unknown[] => Array.isArray(pair) && pair.length >= 2)
        .map((pair) => [String(pair[0] ?? ""), streamFieldValueText(pair[1])]);
    } else if (obj.fields && typeof obj.fields === "object") {
      fields = Object.entries(obj.fields as Record<string, unknown>).map(([k, v]) => [
        k,
        streamFieldValueText(v),
      ]);
    }
    if (id) rows.push({ id, fields });
  }
  return rows;
}
