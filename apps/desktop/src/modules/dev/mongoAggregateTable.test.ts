import { describe, expect, it } from "vitest";
import { buildMongoAggregateTable, buildMongoCreateIndexRiskSql } from "./mongoAggregateTable";

describe("Mongo 聚合结果表格模型", () => {
  it("取顶层键并集，_id 优先，缺失键与 null 标记为 NULL，嵌套值 JSON 序列化", () => {
    const model = buildMongoAggregateTable([
      { total: 42, _id: "cn", meta: { a: 1 } },
      { _id: "us", total: null, tags: ["x", "y"] },
    ]);
    expect(model.columns).toEqual(["_id", "total", "meta", "tags"]);
    expect(model.rows[0]).toEqual([
      { text: "cn", isNull: false },
      { text: "42", isNull: false },
      { text: '{"a":1}', isNull: false },
      { text: "NULL", isNull: true },
    ]);
    expect(model.rows[1]).toEqual([
      { text: "us", isNull: false },
      { text: "NULL", isNull: true },
      { text: "NULL", isNull: true },
      { text: '["x","y"]', isNull: false },
    ]);
  });

  it("纯标量结果退化为单列 value；对象与标量混排追加标量列", () => {
    const scalars = buildMongoAggregateTable([1, "two", null]);
    expect(scalars.columns).toEqual(["value"]);
    expect(scalars.rows).toEqual([
      [{ text: "1", isNull: false }],
      [{ text: "two", isNull: false }],
      [{ text: "NULL", isNull: true }],
    ]);

    const mixed = buildMongoAggregateTable([{ a: 1 }, "raw", { a: 2 }]);
    expect(mixed.columns).toEqual(["a", "(标量值)"]);
    expect(mixed.rows[0][1]).toEqual({ text: "NULL", isNull: true });
    expect(mixed.rows[1][0]).toEqual({ text: "NULL", isNull: true });
    expect(mixed.rows[1][1]).toEqual({ text: "raw", isNull: false });
  });

  it("空结果与字段名恰好为 value 的对象不冲突", () => {
    expect(buildMongoAggregateTable([])).toEqual({ columns: ["value"], rows: [] });
    const model = buildMongoAggregateTable([{ value: 7, _id: 1 }]);
    expect(model.columns).toEqual(["_id", "value"]);
    expect(model.rows[0]).toEqual([
      { text: "1", isNull: false },
      { text: "7", isNull: false },
    ]);
  });
});

describe("Mongo 创建索引风控伪 SQL（与后端口径一致）", () => {
  it("覆盖全部复合键方向、UNIQUE 与索引名", () => {
    const built = buildMongoCreateIndexRiskSql(
      '{"email":1,"createdAt":-1,"loc":"2dsphere","bio":"text","plain":"hashed"}',
      true,
      "idx_compound",
      "shop.orders",
    );
    expect(built).toEqual({
      ok: true,
      sql: "CREATE UNIQUE INDEX idx_compound ON shop.orders (email ASC, createdAt DESC, loc 2dsphere, bio text, plain hashed)",
      fieldCount: 5,
    });
    const nonUnique = buildMongoCreateIndexRiskSql('{"email":1}', false, "  ", "shop.orders");
    expect(nonUnique).toMatchObject({
      ok: true,
      sql: "CREATE INDEX mongo_idx ON shop.orders (email ASC)",
    });
  });

  it("拒绝非法 JSON、空对象、$ 开头的字段与无效方向", () => {
    expect(buildMongoCreateIndexRiskSql("{bad", false, "", "shop.orders")).toEqual({
      ok: false,
      error: "索引键不是合法 JSON",
    });
    expect(buildMongoCreateIndexRiskSql("{}", false, "", "shop.orders")).toMatchObject({ ok: false });
    expect(buildMongoCreateIndexRiskSql('{"$expr":1}', false, "", "shop.orders")).toMatchObject({
      ok: false,
    });
    expect(buildMongoCreateIndexRiskSql('{"email":2}', false, "", "shop.orders")).toEqual({
      ok: false,
      error: "字段 `email` 的索引类型无效：仅支持 1 / -1 / text / 2d / 2dsphere / hashed",
    });
    expect(buildMongoCreateIndexRiskSql('{"email":"near"}', false, "", "shop.orders")).toMatchObject({
      ok: false,
    });
    expect(buildMongoCreateIndexRiskSql('{"email":true}', false, "", "shop.orders")).toMatchObject({
      ok: false,
    });
  });
});
