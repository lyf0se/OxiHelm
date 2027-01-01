import { describe, expect, it } from "vitest";
import {
  buildBatchDeleteRiskCommand,
  describeSlowlogCommand,
  formatSlowlogDuration,
  formatSlowlogTimestamp,
  initialTtlDraft,
  isRedisJsonKeyType,
  isRedisStreamKeyType,
  mergeRedisKeyPages,
  normalizeSlowlogEntries,
  parseStreamEntries,
  parseTtlInput,
} from "./redisAdmin";

describe("redisAdmin 纯函数", () => {
  it("分页合并按 key 去重并保持先后顺序", () => {
    const merged = mergeRedisKeyPages(
      [
        { key: "a", keyType: "string", ttlSecs: -1 },
        { key: "b", keyType: "hash", ttlSecs: 30 },
      ],
      [
        { key: "b", keyType: "hash", ttlSecs: 30 },
        { key: "c", keyType: "zset", ttlSecs: -1 },
      ],
    );
    expect(merged.map((e) => e.key)).toEqual(["a", "b", "c"]);
    expect(merged[1].keyType).toBe("hash");
  });

  it("批量删除风控伪命令清理空白并限制预览 20 个键", () => {
    expect(buildBatchDeleteRiskCommand([" k1 ", "", "k2"])).toBe("DEL k1 k2");
    const many = Array.from({ length: 25 }, (_, i) => `key:${i}`);
    const command = buildBatchDeleteRiskCommand(many);
    expect(command.startsWith("DEL key:0 key:1")).toBe(true);
    expect(command).not.toContain("key:20");
  });

  it("TTL 输入解析：正整数秒 / 永久 / 非法值", () => {
    expect(parseTtlInput("120", false)).toEqual({ ok: true, expireSecs: 120 });
    expect(parseTtlInput("  60 ", false)).toEqual({ ok: true, expireSecs: 60 });
    expect(parseTtlInput("", true)).toEqual({ ok: true, expireSecs: null });
    expect(parseTtlInput("120", true)).toEqual({ ok: true, expireSecs: null });
    expect(parseTtlInput("", false)).toMatchObject({ ok: false });
    expect(parseTtlInput("0", false)).toMatchObject({ ok: false });
    expect(parseTtlInput("-5", false)).toMatchObject({ ok: false });
    expect(parseTtlInput("1.5", false)).toMatchObject({ ok: false });
    expect(parseTtlInput("abc", false)).toMatchObject({ ok: false });
  });

  it("TTL 编辑器初始草稿由当前键 TTL 推导", () => {
    expect(initialTtlDraft({ ttlSecs: 60 })).toEqual({ input: "60", permanent: false });
    expect(initialTtlDraft({ ttlSecs: -1 })).toEqual({ input: "", permanent: true });
    expect(initialTtlDraft({ ttlSecs: -2 })).toEqual({ input: "", permanent: false });
  });

  it("慢日志时间戳 / 耗时 / 命令摘要与规范化", () => {
    expect(formatSlowlogTimestamp(0)).toBe("-");
    expect(formatSlowlogTimestamp(1_700_000_000)).toBe("2023-11-14 22:13:20");
    expect(formatSlowlogDuration(500)).toBe("500 μs");
    expect(formatSlowlogDuration(2500)).toBe("2.50 ms");
    expect(formatSlowlogDuration(-1)).toBe("-");
    expect(describeSlowlogCommand(["GET", "bigkey"])).toBe("GET bigkey");
    const longArg = "x".repeat(200);
    expect(describeSlowlogCommand([longArg]).length).toBeLessThanOrEqual(161);
    const entries = normalizeSlowlogEntries([
      {
        id: 3,
        timestamp: 1700000000,
        durationMicros: 1500,
        command: ["SET", "k", "v"],
        clientAddr: "127.0.0.1:6379",
        clientName: "app",
      },
      { id: "4", command: "not-array" },
      null,
      "junk",
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ id: 3, durationMicros: 1500, clientAddr: "127.0.0.1:6379" });
    expect(entries[0].command).toEqual(["SET", "k", "v"]);
    expect(entries[1]).toMatchObject({ id: 4, command: [], clientAddr: "" });
    expect(normalizeSlowlogEntries({ not: "array" })).toEqual([]);
  });

  it("stream / ReJSON 详情识别与条目解析", () => {
    expect(isRedisJsonKeyType("ReJSON-RL")).toBe(true);
    expect(isRedisJsonKeyType("json")).toBe(true);
    expect(isRedisJsonKeyType("string")).toBe(false);
    expect(isRedisStreamKeyType("stream")).toBe(true);
    expect(isRedisStreamKeyType("STREAM")).toBe(true);
    const rows = parseStreamEntries([
      { id: "1-0", fields: { name: "alice", count: 3 } },
      { id: "2-0", fields: {} },
      { fields: { name: "no-id" } },
      "junk",
    ]);
    expect(rows).toEqual([
      { id: "1-0", fields: [["name", "alice"], ["count", "3"]] },
      { id: "2-0", fields: [] },
    ]);
    expect(parseStreamEntries({ id: "1-0" })).toEqual([]);
    // 新后端契约：fields 为有序 [name, value] 对数组，保留重复字段名与二进制占位值
    const pairRows = parseStreamEntries([
      {
        id: "3-0",
        fields: [
          ["tag", "first"],
          ["tag", "second"],
          ["blob", "<binary 3 bytes: 00ff10>"],
        ],
      },
    ]);
    expect(pairRows).toEqual([
      {
        id: "3-0",
        fields: [
          ["tag", "first"],
          ["tag", "second"],
          ["blob", "<binary 3 bytes: 00ff10>"],
        ],
      },
    ]);
  });
});
