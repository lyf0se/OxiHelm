import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRelevantSchemaPrompt, extractAtTableMentions } from "./aiSchemaContext";
import { createImeGate } from "./ime";
import {
  appendSqlHistory,
  clearSqlHistory,
  deleteSqlHistoryItem,
  loadSqlHistory,
} from "./sqlHistory";
import { buildRedisKeyTree, collectRedisFolderIds } from "../modules/redisTree";
import type { DbSchemaTree, DbTableStructure, RedisKeyEntry } from "../types/oxihelm";

describe("第一批核心工具单测（IME / SQL历史 / AI Schema 注入 / Redis 分组树）", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("IME 180ms 闸门能拦截组合态及刚结束时的回车误触发并在窗口后放行", () => {
    vi.useFakeTimers();
    const gate = createImeGate(180);
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter" });

    expect(gate.isComposingOrRecent(plainEnter)).toBe(false);
    gate.onCompositionStart();
    expect(gate.isComposingOrRecent(plainEnter)).toBe(true);
    gate.onCompositionEnd();
    // 组合刚结束仍在 180ms 保护期内
    vi.advanceTimersByTime(100);
    expect(gate.isComposingOrRecent(plainEnter)).toBe(true);
    // 超过 180ms 后放行正常回车
    vi.advanceTimersByTime(120);
    expect(gate.isComposingOrRecent(plainEnter)).toBe(false);
  });

  it("SQL 查询历史按连接隔离、自动合并连续相同 SQL 并支持删除与清空", () => {
    appendSqlHistory({
      connectionId: "c1",
      database: "app",
      sql: "SELECT * FROM users;",
      elapsedMs: 12,
      rowCount: 10,
      affectedRows: 0,
      ok: true,
    });
    // 连续相同库 + 相同 SQL 应更新而不重复堆叠
    appendSqlHistory({
      connectionId: "c1",
      database: "app",
      sql: "SELECT * FROM users;",
      elapsedMs: 5,
      rowCount: 11,
      affectedRows: 0,
      ok: true,
    });
    appendSqlHistory({
      connectionId: "c2",
      database: "other",
      sql: "SELECT 1;",
      elapsedMs: 2,
      rowCount: 1,
      affectedRows: 0,
      ok: true,
    });

    const c1List = loadSqlHistory("c1");
    expect(c1List).toHaveLength(1);
    expect(c1List[0].elapsedMs).toBe(5);
    expect(loadSqlHistory("c2")).toHaveLength(1);

    deleteSqlHistoryItem("c1", c1List[0].id);
    expect(loadSqlHistory("c1")).toHaveLength(0);
    expect(loadSqlHistory("c2")).toHaveLength(1);

    clearSqlHistory("c2");
    expect(loadSqlHistory("c2")).toHaveLength(0);
  });

  it("AI Schema 上下文能优先召回 @表名 与中文业务注释命中表并附带列详情", () => {
    expect(extractAtTableMentions("查一下 @orders 和 @app.users 的近 7 天统计")).toEqual([
      "orders",
      "app.users",
    ]);

    const tree: DbSchemaTree = {
      databases: [
        {
          name: "information_schema",
          tables: [{ name: "tables", tableType: "VIEW", rowEstimate: 0, comment: null }],
        },
        {
          name: "shop",
          tables: [
            { name: "audit_logs", tableType: "TABLE", rowEstimate: 100, comment: "系统审计日志" },
            { name: "orders", tableType: "TABLE", rowEstimate: 500, comment: "交易订单主表" },
            { name: "users", tableType: "TABLE", rowEstimate: 200, comment: "注册用户表" },
          ],
        },
      ],
    };

    const structs: Record<string, DbTableStructure> = {
      "shop::orders": {
        database: "shop",
        table: "orders",
        columns: [
          {
            name: "id",
            dataType: "bigint",
            nullable: false,
            isPrimaryKey: true,
            defaultValue: null,
            extra: null,
            comment: "订单主键",
          },
          {
            name: "total_amount",
            dataType: "decimal(10,2)",
            nullable: false,
            isPrimaryKey: false,
            defaultValue: null,
            extra: null,
            comment: "实付金额",
          },
        ],
        ddl: null,
      },
    };

    const { contextText, matchedTables } = buildRelevantSchemaPrompt({
      prompt: "帮我统计 @orders 每天交易订单的实付金额",
      connectionName: "本地测试库",
      dialect: "postgres",
      preferredDb: "shop",
      schemaTree: tree,
      structuresByKey: structs,
    });

    expect(matchedTables[0]).toBe("shop.orders");
    expect(matchedTables).not.toContain("information_schema.tables");
    expect(contextText).toContain("total_amount:decimal(10,2) NOT NULL /*实付金额*/");
  });

  it("Redis 冒号分组树能按前缀层级聚合键并统计目录键数", () => {
    const entries: RedisKeyEntry[] = [
      { key: "sys_dict:abc_level", keyType: "string", ttlSecs: -1 },
      { key: "sys_dict:device_class", keyType: "string", ttlSecs: -1 },
      { key: "sys_config:auth:timeout", keyType: "string", ttlSecs: 300 },
      { key: "SHOP_STATUS", keyType: "string", ttlSecs: -1 },
    ];

    const tree = buildRedisKeyTree(entries);
    expect(tree.map((n) => (n.kind === "folder" ? `${n.label}(${n.keyCount})` : n.label))).toEqual([
      "sys_config(1)",
      "sys_dict(2)",
      "SHOP_STATUS",
    ]);
    expect(collectRedisFolderIds(tree)).toEqual([
      "sys_config",
      "sys_config:auth",
      "sys_dict",
    ]);
  });
});
