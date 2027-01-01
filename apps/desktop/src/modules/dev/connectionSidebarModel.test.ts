import { describe, expect, it } from "vitest";
import {
  assignConnectionGroup,
  buildSidebarTree,
  DEFAULT_SIDEBAR_PREFS,
  flattenGroups,
  loadSidebarPrefs,
  matchesConnectionBasic,
  MAX_GROUP_DEPTH,
  pinyinInitials,
  pruneEmptyGroups,
  sanitizeSidebarPrefs,
  saveSidebarPrefs,
  SIDEBAR_PREFS_STORAGE_KEY,
  toggleCollapsedGroup,
  togglePinnedConn,
  withNewGroup,
  withoutGroup,
} from "./connectionSidebarModel";
import type { ConnectionSummary } from "../../types/oxihelm";

function conn(id: string, name: string, host = "127.0.0.1"): ConnectionSummary {
  return {
    id,
    name,
    kind: "mysql",
    env: "dev",
    host,
    port: 3306,
    hasSecret: true,
    createdAt: "2026-12-30T00:00:00Z",
    updatedAt: "2026-12-30T00:00:00Z",
  };
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe("拼音首字母搜索", () => {
  it("提取中文首字母并保留 ASCII 字母数字", () => {
    expect(pinyinInitials("生产分析库")).toBe("scfxk");
    expect(pinyinInitials("开发库")).toBe("kfk");
    expect(pinyinInitials("订单MySQL")).toBe("ddmysql");
  });

  it("连接基础搜索同时匹配名称/主机/类型与拼音首字母", () => {
    const c = conn("c1", "生产分析库", "10.0.0.8");
    expect(matchesConnectionBasic(c, "")).toBe(true);
    expect(matchesConnectionBasic(c, "生产")).toBe(true);
    expect(matchesConnectionBasic(c, "scfx")).toBe(true);
    expect(matchesConnectionBasic(c, "10.0.0")).toBe(true);
    expect(matchesConnectionBasic(c, "mysql")).toBe(true);
    expect(matchesConnectionBasic(c, "zzzz")).toBe(false);
    // 非 ASCII 查询不做拼音首字母扩展
    expect(matchesConnectionBasic(c, "分析")).toBe(true);
    expect(matchesConnectionBasic(c, "fxk")).toBe(true);
  });
});

describe("置顶与嵌套分组模型", () => {
  it("新增嵌套分组、分配连接、置顶与折叠/删除", () => {
    const c1 = conn("c1", "开发库");
    const c2 = conn("c2", "测试库");
    const c3 = conn("c3", "生产库");
    const created = withNewGroup(DEFAULT_SIDEBAR_PREFS, " 研发组 ", null, "g1");
    expect(created?.group).toEqual({ id: "g1", name: "研发组", parentId: null });
    let prefs = created?.prefs ?? DEFAULT_SIDEBAR_PREFS;
    const child = withNewGroup(prefs, "订单子组", "g1", "g2");
    expect(child?.group.parentId).toBe("g1");
    prefs = child?.prefs ?? prefs;
    expect(withNewGroup(prefs, "   ", null)).toBeNull();
    expect(withNewGroup(prefs, "x", "missing")).toBeNull();
    expect(withNewGroup(prefs, "x", null, "g1")).toBeNull();

    prefs = assignConnectionGroup(prefs, "c1", "g2");
    prefs = assignConnectionGroup(prefs, "c2", "missing");
    prefs = togglePinnedConn(prefs, "c3");
    prefs = toggleCollapsedGroup(prefs, "g1");
    const tree = buildSidebarTree([c1, c2, c3], prefs);
    expect(tree.pinned.map((c) => c.id)).toEqual(["c3"]);
    expect(tree.ungrouped.map((c) => c.id)).toEqual(["c2"]);
    expect(tree.groups).toHaveLength(1);
    expect(tree.groups[0].children[0].group.id).toBe("g2");
    expect(tree.groups[0].children[0].depth).toBe(1);
    expect(tree.groups[0].children[0].connections.map((c) => c.id)).toEqual(["c1"]);
    expect(flattenGroups(prefs).map((g) => `${g.depth}:${g.name}`)).toEqual(["0:研发组", "1:订单子组"]);

    // 取消置顶
    const unpinned = togglePinnedConn(prefs, "c3");
    expect(unpinned.pinnedIds).toEqual([]);

    // 删除父分组：子分组提升为根、归属连接回退未分组、折叠记录清理
    const removed = withoutGroup(prefs, "g1");
    expect(removed.groups.map((g) => [g.id, g.parentId])).toEqual([["g2", null]]);
    expect(removed.groupByConn.c1).toBe("g2");
    expect(removed.collapsedGroupIds).toEqual([]);
    const removed2 = withoutGroup(removed, "g2");
    expect(removed2.groupByConn.c1).toBeUndefined();
  });

  it("清洗损坏偏好：丢弃悬空引用与分组环", () => {
    const washed = sanitizeSidebarPrefs({
      pinnedIds: ["c1", "c1", 42],
      groups: [
        { id: "a", name: "A", parentId: "b" },
        { id: "b", name: "B", parentId: "a" },
        { id: "c", name: "C", parentId: "missing" },
        { id: "", name: "bad" },
      ],
      groupByConn: { c1: "a", c2: "nope" },
      collapsedGroupIds: ["a", "zzz"],
    });
    expect(washed.pinnedIds).toEqual(["c1"]);
    expect(washed.groups.map((g) => g.id).sort()).toEqual(["a", "b", "c"]);
    expect(washed.groups.some((g) => g.id === "c" && g.parentId === null)).toBe(true);
    expect(washed.groupByConn).toEqual({ c1: "a" });
    expect(washed.collapsedGroupIds).toEqual(["a"]);
    expect(sanitizeSidebarPrefs("broken")).toEqual(DEFAULT_SIDEBAR_PREFS);
  });

  it("偏好写入与读取可往返，损坏内容回退默认值", () => {
    const storage = new MemoryStorage();
    const created = withNewGroup(DEFAULT_SIDEBAR_PREFS, "研发组", null, "g1");
    const prefs = togglePinnedConn(created?.prefs ?? DEFAULT_SIDEBAR_PREFS, "c1");
    saveSidebarPrefs(prefs, storage);
    expect(storage.getItem(SIDEBAR_PREFS_STORAGE_KEY)).toContain("研发组");
    expect(loadSidebarPrefs(storage)).toEqual(prefs);
    storage.setItem(SIDEBAR_PREFS_STORAGE_KEY, "{not-json");
    expect(loadSidebarPrefs(storage)).toEqual(DEFAULT_SIDEBAR_PREFS);
  });
});

describe("搜索裁剪与嵌套深度上限", () => {
  it("pruneEmptyGroups 仅保留含匹配连接或子分组的分组子树", () => {
    const c1 = conn("c1", "开发库");
    let prefs = withNewGroup(DEFAULT_SIDEBAR_PREFS, "研发组", null, "g1")!.prefs;
    prefs = withNewGroup(prefs, "子组", "g1", "g2")!.prefs;
    prefs = withNewGroup(prefs, "空组", null, "g3")!.prefs;
    prefs = assignConnectionGroup(prefs, "c1", "g2");
    const tree = buildSidebarTree([c1], prefs);
    const pruned = pruneEmptyGroups(tree.groups);
    expect(pruned.map((g) => g.group.id)).toEqual(["g1"]);
    expect(pruned[0].children.map((g) => g.group.id)).toEqual(["g2"]);
    expect(pruned[0].children[0].connections.map((c) => c.id)).toEqual(["c1"]);
  });

  it("嵌套分组深度不超过 MAX_GROUP_DEPTH", () => {
    let prefs = DEFAULT_SIDEBAR_PREFS;
    let parent: string | null = null;
    for (let depth = 1; depth <= MAX_GROUP_DEPTH; depth += 1) {
      const created = withNewGroup(prefs, `L${depth}`, parent, `g${depth}`);
      expect(created, `第 ${depth} 层应可创建`).not.toBeNull();
      prefs = created!.prefs;
      parent = created!.group.id;
    }
    expect(withNewGroup(prefs, "超限子组", parent)).toBeNull();
  });
});
