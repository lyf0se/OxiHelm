/** 对象树偏好（按连接持久化）：搜索过滤规则、隐藏系统库开关与固定对象列表。 */

const PREFS_STORAGE_KEY = "oxihelm.schemaTreePrefs.v1";
export const SCHEMA_PREFS_CHANGE_EVENT = "oxihelm:schema-tree-prefs-changed";

export interface SchemaTreePrefs {
  hideSystemDbs: boolean;
  /** 包含规则（逗号/分号/换行分隔，支持 `*` 与 `?` 通配；留空表示不限制）。 */
  includePatterns: string;
  excludePatterns: string;
  /** 固定对象键：数据库 `db`、表 `db.table`、对象 `db.obj:TYPE:name`。 */
  pinned: string[];
}

export const DEFAULT_SCHEMA_TREE_PREFS: SchemaTreePrefs = {
  hideSystemDbs: false,
  includePatterns: "",
  excludePatterns: "",
  pinned: [],
};

type PrefsStore = Record<string, Partial<SchemaTreePrefs>>;

function readStore(): PrefsStore {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as PrefsStore)
      : {};
  } catch {
    return {};
  }
}

function writeStore(store: PrefsStore): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 本地存储不可用（隐私模式/配额）时仅保留内存态行为，不阻断对象树渲染
  }
  window.dispatchEvent(new Event(SCHEMA_PREFS_CHANGE_EVENT));
}

function normalize(raw: Partial<SchemaTreePrefs> | undefined): SchemaTreePrefs {
  return {
    hideSystemDbs: Boolean(raw?.hideSystemDbs),
    includePatterns: typeof raw?.includePatterns === "string" ? raw.includePatterns : "",
    excludePatterns: typeof raw?.excludePatterns === "string" ? raw.excludePatterns : "",
    pinned: Array.isArray(raw?.pinned)
      ? raw.pinned.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export function loadSchemaTreePrefs(connId: string): SchemaTreePrefs {
  return normalize(readStore()[connId]);
}

export function saveSchemaTreePrefs(
  connId: string,
  patch: Partial<SchemaTreePrefs>,
): SchemaTreePrefs {
  const next = { ...loadSchemaTreePrefs(connId), ...patch };
  const store = readStore();
  store[connId] = next;
  writeStore(store);
  return next;
}

export function subscribeSchemaTreePrefs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PREFS_STORAGE_KEY) listener();
  };
  window.addEventListener(SCHEMA_PREFS_CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SCHEMA_PREFS_CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function splitPatterns(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** 判断表/视图名是否满足包含/排除通配规则；排除优先于包含。 */
export function matchesTableNameFilters(
  name: string,
  includeText: string,
  excludeText: string,
): boolean {
  const includes = splitPatterns(includeText);
  const excludes = splitPatterns(excludeText);
  if (excludes.some((pattern) => globToRegExp(pattern).test(name))) return false;
  if (includes.length === 0) return true;
  return includes.some((pattern) => globToRegExp(pattern).test(name));
}

/** 树内节点搜索匹配（忽略大小写与首尾空白，空查询视为全部匹配）。 */
export function matchesTreeQuery(candidates: Array<string | null | undefined>, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return candidates.some(
    (candidate) => typeof candidate === "string" && candidate.toLowerCase().includes(needle),
  );
}

export function databasePinKey(database: string): string {
  return database;
}

export function tablePinKey(database: string, table: string): string {
  return `${database}.${table}`;
}

export function objectPinKey(database: string, objectType: string, name: string): string {
  return `${database}.obj:${objectType.toUpperCase()}:${name}`;
}

export function togglePinnedKey(pinned: string[], key: string): string[] {
  return pinned.includes(key) ? pinned.filter((item) => item !== key) : [...pinned, key];
}

/** 切换固定状态并持久化，派发变更事件让对象树立即重渲染。 */
export function toggleSchemaPin(connId: string, key: string): SchemaTreePrefs {
  const current = loadSchemaTreePrefs(connId);
  return saveSchemaTreePrefs(connId, { pinned: togglePinnedKey(current.pinned, key) });
}
