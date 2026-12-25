import type { RedisKeyEntry } from "../types/oxihelm";

/** Redis 冒号命名空间分组树节点（目录或叶键）。 */
export type RedisTreeNode =
  | {
      kind: "folder";
      id: string;
      label: string;
      keyCount: number;
      children: RedisTreeNode[];
    }
  | {
      kind: "key";
      id: string;
      label: string;
      entry: RedisKeyEntry;
    };

interface MutableFolder {
  id: string;
  label: string;
  folders: Map<string, MutableFolder>;
  keys: { label: string; entry: RedisKeyEntry }[];
}

function createFolder(id: string, label: string): MutableFolder {
  return { id, label, folders: new Map(), keys: [] };
}

function finalizeFolder(folder: MutableFolder): RedisTreeNode[] {
  const folderNodes: RedisTreeNode[] = Array.from(folder.folders.values())
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((child) => {
      const children = finalizeFolder(child);
      const keyCount = children.reduce(
        (acc, item) => acc + (item.kind === "folder" ? item.keyCount : 1),
        0,
      );
      return {
        kind: "folder" as const,
        id: child.id,
        label: child.label,
        keyCount,
        children,
      };
    });

  const keyNodes: RedisTreeNode[] = folder.keys
    .slice()
    .sort((a, b) => a.entry.key.localeCompare(b.entry.key))
    .map((item) => ({
      kind: "key" as const,
      id: `key::${item.entry.key}`,
      label: item.label,
      entry: item.entry,
    }));

  return [...folderNodes, ...keyNodes];
}

/**
 * 将 Redis 扁平键列表按分隔符（默认 `:`）构建为层级命名空间树：
 * - 例如 `sys_dict:abc_level`、`sys_dict:device_class` 归入 `sys_dict` 目录；
 * - 无分隔符的键（如 `SHOP_STATUS`）直接作为根级叶子节点展示在文件夹之后。
 */
export function buildRedisKeyTree(entries: RedisKeyEntry[], delimiter = ":"): RedisTreeNode[] {
  const root = createFolder("", "");

  for (const entry of entries) {
    const parts = entry.key.split(delimiter);
    if (parts.length <= 1 || parts.some((p) => p.length === 0)) {
      root.keys.push({ label: entry.key, entry });
      continue;
    }

    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const nextId = cur.id ? `${cur.id}${delimiter}${seg}` : seg;
      let child = cur.folders.get(seg);
      if (!child) {
        child = createFolder(nextId, seg);
        cur.folders.set(seg, child);
      }
      cur = child;
    }
    cur.keys.push({ label: parts[parts.length - 1], entry });
  }

  return finalizeFolder(root);
}

/** 收集树中所有目录节点 ID（用于一键全部展开）。 */
export function collectRedisFolderIds(nodes: RedisTreeNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: RedisTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "folder") {
        ids.push(node.id);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return ids;
}
