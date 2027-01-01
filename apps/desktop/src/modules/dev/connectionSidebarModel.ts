/** 连接侧栏纯函数模型：拼音首字母搜索、置顶、嵌套分组与本地偏好持久化（无 React 依赖，便于单测）。 */

import type { ConnectionSummary } from "../../types/oxihelm";

export const SIDEBAR_PREFS_STORAGE_KEY = "oxihelm.dbSidebarPrefs";
export const MAX_GROUP_NAME_LEN = 40;
export const MAX_GROUP_DEPTH = 5;

export interface ConnectionGroup {
  id: string;
  name: string;
  parentId: string | null;
}

export interface ConnectionSidebarPrefs {
  /** 置顶连接 ID（按置顶顺序排列）。 */
  pinnedIds: string[];
  /** 全部分组（支持 parentId 嵌套）。 */
  groups: ConnectionGroup[];
  /** 连接 ID -> 所属分组 ID。 */
  groupByConn: Record<string, string>;
  /** 已折叠的分组 ID。 */
  collapsedGroupIds: string[];
}

export const DEFAULT_SIDEBAR_PREFS: ConnectionSidebarPrefs = {
  pinnedIds: [],
  groups: [],
  groupByConn: {},
  collapsedGroupIds: [],
};

/** 校验并清洗未知来源的偏好对象（坏字段回退默认值，丢弃悬空引用与分组环）。 */
export function sanitizeSidebarPrefs(raw: unknown): ConnectionSidebarPrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SIDEBAR_PREFS };
  const obj = raw as Record<string, unknown>;
  const pinnedIds = Array.isArray(obj.pinnedIds)
    ? Array.from(new Set(obj.pinnedIds.filter((v): v is string => typeof v === "string" && v.length > 0)))
    : [];
  const groupsRaw = Array.isArray(obj.groups) ? obj.groups : [];
  const seen = new Set<string>();
  const groups: ConnectionGroup[] = [];
  for (const item of groupsRaw) {
    if (!item || typeof item !== "object") continue;
    const g = item as Record<string, unknown>;
    if (typeof g.id !== "string" || !g.id || seen.has(g.id)) continue;
    if (typeof g.name !== "string" || !g.name.trim()) continue;
    seen.add(g.id);
    groups.push({
      id: g.id,
      name: g.name.trim().slice(0, MAX_GROUP_NAME_LEN),
      parentId: typeof g.parentId === "string" && g.parentId ? g.parentId : null,
    });
  }
  // 丢弃指向不存在分组的 parentId，并打破环（环上节点提升为根）
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const g of groups) {
    if (g.parentId && !byId.has(g.parentId)) g.parentId = null;
  }
  for (const g of groups) {
    let cursor: ConnectionGroup | undefined = g;
    const visited = new Set<string>();
    while (cursor) {
      if (visited.has(cursor.id)) {
        g.parentId = null;
        break;
      }
      visited.add(cursor.id);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }
  const groupByConn: Record<string, string> = {};
  if (obj.groupByConn && typeof obj.groupByConn === "object") {
    for (const [connId, groupId] of Object.entries(obj.groupByConn as Record<string, unknown>)) {
      if (typeof groupId === "string" && byId.has(groupId)) groupByConn[connId] = groupId;
    }
  }
  const collapsedGroupIds = Array.isArray(obj.collapsedGroupIds)
    ? Array.from(new Set(obj.collapsedGroupIds.filter((v): v is string => typeof v === "string" && byId.has(v))))
    : [];
  return { pinnedIds, groups, groupByConn, collapsedGroupIds };
}

/** 从 localStorage（或给定 Storage）读取侧栏偏好；不可用或损坏时回退默认值。 */
export function loadSidebarPrefs(storage?: Storage): ConnectionSidebarPrefs {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    const text = store?.getItem(SIDEBAR_PREFS_STORAGE_KEY);
    if (!text) return { ...DEFAULT_SIDEBAR_PREFS };
    return sanitizeSidebarPrefs(JSON.parse(text));
  } catch {
    return { ...DEFAULT_SIDEBAR_PREFS };
  }
}

/** 写入侧栏偏好（存储不可用时静默忽略，不影响交互）。 */
export function saveSidebarPrefs(prefs: ConnectionSidebarPrefs, storage?: Storage): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    store?.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式/配额不足时忽略持久化失败
  }
}

let collatorCache: Intl.Collator | null | undefined;

function pinyinCollator(): Intl.Collator | null {
  if (collatorCache !== undefined) return collatorCache;
  try {
    const probe = new Intl.Collator("zh-Hans-CN", { usage: "sort" });
    collatorCache = probe.compare("阿", "匝") < 0 ? probe : null;
  } catch {
    collatorCache = null;
  }
  return collatorCache;
}

/** 拼音首字母边界字（按字典序覆盖 23 个声母起始）。 */
const PINYIN_INITIAL_BOUNDS: ReadonlyArray<readonly [string, string]> = [
  ["a", "阿"],
  ["b", "八"],
  ["c", "擦"],
  ["d", "搭"],
  ["e", "蛾"],
  ["f", "发"],
  ["g", "噶"],
  ["h", "哈"],
  ["j", "击"],
  ["k", "喀"],
  ["l", "垃"],
  ["m", "妈"],
  ["n", "拿"],
  ["o", "哦"],
  ["p", "趴"],
  ["q", "期"],
  ["r", "然"],
  ["s", "撒"],
  ["t", "塌"],
  ["w", "挖"],
  ["x", "昔"],
  ["y", "压"],
  ["z", "匝"],
];

/** 计算文本的拼音首字母串：ASCII 字母数字保留小写，汉字经 ICU 拼音排序边界判定首字母。 */
export function pinyinInitials(text: string): string {
  const collator = pinyinCollator();
  if (!collator) return "";
  let out = "";
  for (const ch of text) {
    if (/[A-Za-z0-9]/.test(ch)) {
      out += ch.toLowerCase();
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x2e80) continue;
    for (let i = PINYIN_INITIAL_BOUNDS.length - 1; i >= 0; i -= 1) {
      const [letter, boundary] = PINYIN_INITIAL_BOUNDS[i];
      if (collator.compare(ch, boundary) >= 0) {
        out += letter;
        break;
      }
    }
  }
  return out;
}

/** 连接基础字段搜索（名称 / 主机 / 类型 / 拼音首字母），`q` 需为小写去空白。 */
export function matchesConnectionBasic(
  conn: Pick<ConnectionSummary, "name" | "host" | "kind">,
  q: string,
): boolean {
  const query = q.trim().toLowerCase();
  if (!query) return true;
  if (
    conn.name.toLowerCase().includes(query) ||
    conn.host.toLowerCase().includes(query) ||
    conn.kind.toLowerCase().includes(query)
  ) {
    return true;
  }
  // 仅当查询为纯 ASCII 字母数字时尝试拼音首字母匹配（避免中文子串误命中）
  if (/^[a-z0-9]+$/.test(query)) {
    const initials = pinyinInitials(conn.name);
    if (initials && initials.includes(query)) return true;
  }
  return false;
}

export interface SidebarGroupNode {
  group: ConnectionGroup;
  depth: number;
  children: SidebarGroupNode[];
  connections: ConnectionSummary[];
}

export interface SidebarTree {
  pinned: ConnectionSummary[];
  groups: SidebarGroupNode[];
  ungrouped: ConnectionSummary[];
}

/** 依据连接列表与偏好构建侧栏树：置顶区、嵌套分组树、未分组连接。 */
export function buildSidebarTree(
  connections: ConnectionSummary[],
  prefs: ConnectionSidebarPrefs,
  extraConnections: ConnectionSummary[] = [],
): SidebarTree {
  const allById = new Map<string, ConnectionSummary>();
  for (const c of [...connections, ...extraConnections]) allById.set(c.id, c);
  const pinnedSet = new Set(prefs.pinnedIds);
  const pinned: ConnectionSummary[] = [];
  for (const id of prefs.pinnedIds) {
    const conn = allById.get(id);
    if (conn) pinned.push(conn);
  }
  const rest = connections.filter((c) => !pinnedSet.has(c.id));
  const validGroupIds = new Set(prefs.groups.map((g) => g.id));
  const nodeById = new Map<string, SidebarGroupNode>();
  for (const g of prefs.groups) {
    nodeById.set(g.id, { group: g, depth: 0, children: [], connections: [] });
  }
  const roots: SidebarGroupNode[] = [];
  for (const g of prefs.groups) {
    const node = nodeById.get(g.id);
    if (!node) continue;
    const parent = g.parentId ? nodeById.get(g.parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const assignDepth = (nodes: SidebarGroupNode[], depth: number) => {
    for (const node of nodes) {
      node.depth = depth;
      assignDepth(node.children, depth + 1);
    }
  };
  assignDepth(roots, 0);
  const ungrouped: ConnectionSummary[] = [];
  for (const conn of rest) {
    const gid = prefs.groupByConn[conn.id];
    const node = gid && validGroupIds.has(gid) ? nodeById.get(gid) : undefined;
    if (node) node.connections.push(conn);
    else ungrouped.push(conn);
  }
  return { pinned, groups: roots, ungrouped };
}

/** 搜索过滤下裁剪没有任何（匹配）连接的分组子树，避免展示计数为 0 的空分组。 */
export function pruneEmptyGroups(nodes: SidebarGroupNode[]): SidebarGroupNode[] {
  const out: SidebarGroupNode[] = [];
  for (const node of nodes) {
    const children = pruneEmptyGroups(node.children);
    if (node.connections.length > 0 || children.length > 0) {
      out.push({ ...node, children });
    }
  }
  return out;
}

/** 扁平化分组选项（用于「移动到分组」下拉与分组深度限制判断）。 */
export function flattenGroups(prefs: ConnectionSidebarPrefs): Array<ConnectionGroup & { depth: number }> {
  const children = new Map<string | null, ConnectionGroup[]>();
  for (const g of prefs.groups) {
    const key = g.parentId ?? null;
    const list = children.get(key) ?? [];
    list.push(g);
    children.set(key, list);
  }
  const out: Array<ConnectionGroup & { depth: number }> = [];
  const walk = (parentId: string | null, depth: number, seen: Set<string>) => {
    for (const g of children.get(parentId) ?? []) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      out.push({ ...g, depth });
      walk(g.id, depth + 1, seen);
    }
  };
  walk(null, 0, new Set());
  // 环上节点兜底（sanitize 已清理，此处保底不丢分组）
  for (const g of prefs.groups) {
    if (!out.some((o) => o.id === g.id)) out.push({ ...g, depth: 0 });
  }
  return out;
}

function groupDepth(prefs: ConnectionSidebarPrefs, groupId: string | null): number {
  let depth = 0;
  let cursor = groupId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = prefs.groups.find((g) => g.id === cursor);
    if (!node) break;
    depth += 1;
    cursor = node.parentId;
  }
  return depth;
}

/** 新增分组（支持指定父分组形成嵌套，限制名称非空与最大深度）；非法输入返回 null。 */
export function withNewGroup(
  prefs: ConnectionSidebarPrefs,
  name: string,
  parentId: string | null = null,
  id?: string,
): { prefs: ConnectionSidebarPrefs; group: ConnectionGroup } | null {
  const trimmed = name.trim().slice(0, MAX_GROUP_NAME_LEN);
  if (!trimmed) return null;
  if (parentId && !prefs.groups.some((g) => g.id === parentId)) return null;
  if (parentId && groupDepth(prefs, parentId) >= MAX_GROUP_DEPTH) return null;
  let nextId = id?.trim();
  if (!nextId) {
    let seq = prefs.groups.length + 1;
    while (prefs.groups.some((g) => g.id === `grp_${seq}`)) seq += 1;
    nextId = `grp_${seq}`;
  }
  if (prefs.groups.some((g) => g.id === nextId)) return null;
  const group: ConnectionGroup = { id: nextId, name: trimmed, parentId };
  return {
    group,
    prefs: { ...prefs, groups: [...prefs.groups, group] },
  };
}

/** 删除分组：子分组提升到被删分组的父级，归属该分组的连接回退为未分组。 */
export function withoutGroup(prefs: ConnectionSidebarPrefs, groupId: string): ConnectionSidebarPrefs {
  const target = prefs.groups.find((g) => g.id === groupId);
  if (!target) return prefs;
  const groups = prefs.groups
    .filter((g) => g.id !== groupId)
    .map((g) => (g.parentId === groupId ? { ...g, parentId: target.parentId } : g));
  const groupByConn: Record<string, string> = {};
  for (const [connId, gid] of Object.entries(prefs.groupByConn)) {
    if (gid !== groupId) groupByConn[connId] = gid;
  }
  return {
    ...prefs,
    groups,
    groupByConn,
    collapsedGroupIds: prefs.collapsedGroupIds.filter((id) => id !== groupId),
  };
}

/** 切换连接置顶状态（新置顶放在列表最前）。 */
export function togglePinnedConn(prefs: ConnectionSidebarPrefs, connId: string): ConnectionSidebarPrefs {
  if (prefs.pinnedIds.includes(connId)) {
    return { ...prefs, pinnedIds: prefs.pinnedIds.filter((id) => id !== connId) };
  }
  return { ...prefs, pinnedIds: [connId, ...prefs.pinnedIds] };
}

/** 将连接移动到指定分组（`null` 表示移出分组/未分组）；分组不存在时忽略。 */
export function assignConnectionGroup(
  prefs: ConnectionSidebarPrefs,
  connId: string,
  groupId: string | null,
): ConnectionSidebarPrefs {
  if (groupId !== null && !prefs.groups.some((g) => g.id === groupId)) return prefs;
  const groupByConn = { ...prefs.groupByConn };
  if (groupId === null) delete groupByConn[connId];
  else groupByConn[connId] = groupId;
  return { ...prefs, groupByConn };
}

/** 切换分组折叠状态。 */
export function toggleCollapsedGroup(prefs: ConnectionSidebarPrefs, groupId: string): ConnectionSidebarPrefs {
  const collapsed = prefs.collapsedGroupIds.includes(groupId)
    ? prefs.collapsedGroupIds.filter((id) => id !== groupId)
    : [...prefs.collapsedGroupIds, groupId];
  return { ...prefs, collapsedGroupIds: collapsed };
}
